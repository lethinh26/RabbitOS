import {createHash} from 'node:crypto';
import {AppError,idempotencyKeySchema,revisionSchema,snowflakeSchema} from '@rabbit/contracts';
import {authorizeGuild} from './permissions.js';
import type {RoleBroker,GuildMembership} from './permissions.js';
import type {Actor} from './session.js';
import {hashToken,opaqueToken,OPAQUE_TOKEN_PATTERN} from './session.js';

export type ActionJson = null | string | number | boolean | ActionJson[] | {[key:string]:ActionJson};
function canonical(value:unknown,depth=0):string {
  if(depth>16)throw new AppError('VALIDATION','Action plan too deeply nested');
  if(value===null||typeof value==='string'||typeof value==='boolean')return JSON.stringify(value);
  if(typeof value==='number'&&Number.isFinite(value))return JSON.stringify(value);
  if(Array.isArray(value)){
    const encoded:string[]=[];
    for(let i=0;i<value.length;i++){
      if(!Object.hasOwn(value,i))throw new AppError('VALIDATION','Action plan must be JSON');
      encoded.push(canonical(value[i],depth+1));
    }
    return '['+encoded.join(',')+']';
  }
  if(typeof value==='object'&&value!==null&&[Object.prototype,null].includes(Object.getPrototypeOf(value))){
    const entries=Object.entries(value).sort(([a],[b])=>a<b?-1:a>b?1:0);
    return '{'+entries.map(([key,v])=>JSON.stringify(key)+':'+canonical(v,depth+1)).join(',')+'}';
  }
  throw new AppError('VALIDATION','Action plan must be JSON');
}
export function actionFingerprint(value:unknown):string {
  const encoded=canonical(value);
  if(Buffer.byteLength(encoded)>65536)throw new AppError('VALIDATION','Action plan too large');
  return createHash('sha256').update(encoded).digest('hex');
}
function validateBinding(input:{guildId:string;actorId:string;actionType:string;expectedVersion?:number}):void {
  if(!snowflakeSchema.safeParse(input.guildId).success||!snowflakeSchema.safeParse(input.actorId).success||
      !/^[a-z][a-z0-9_.-]{2,80}$/.test(input.actionType)||
      (input.expectedVersion!==undefined&&!revisionSchema.safeParse(input.expectedVersion).success)){
    throw new AppError('VALIDATION','Invalid action binding');
  }
}
export interface ConfirmationRecord {
  nonceHash:string;guildId:string;actorId:string;actionType:string;planHash:string;
  expectedVersion:number;expiresAt:Date;
}
export interface ConfirmationStore {
  create(record:ConfirmationRecord):Promise<void>;
  // Atomically consume iff all fields match and expiry has not elapsed.
  consume(match:Omit<ConfirmationRecord,'expiresAt'>&{now:Date}):Promise<boolean>;
}
export interface ActionPlan {
  guildId:string;actorId:string;actionType:string;expectedVersion:number;
  payload:ActionJson;
}
export async function previewAction(input:{
  store:ConfirmationStore;plan:ActionPlan;actor:Pick<Actor,'userId'>;roles:RoleBroker;
  permission:string;now:Date;revalidate:(membership:GuildMembership)=>Promise<void>;
}):Promise<{nonce:string;planHash:string;expiresAt:Date}> {
  validateBinding(input.plan);
  if(input.plan.actorId!==input.actor.userId)throw new AppError('FORBIDDEN','Action actor does not match session');
  const membership=await authorizeGuild(input.roles,input.actor,input.plan.guildId,input.permission);
  await input.revalidate(membership);
  const planHash=actionFingerprint(input.plan);
  const nonce=opaqueToken(),expiresAt=new Date(input.now.getTime()+120000);
  await input.store.create({nonceHash:hashToken(nonce),guildId:input.plan.guildId,actorId:input.plan.actorId,
    actionType:input.plan.actionType,expectedVersion:input.plan.expectedVersion,planHash,expiresAt});
  return {nonce,planHash,expiresAt};
}
export async function confirmAction(input:{
  store:ConfirmationStore;plan:ActionPlan;actor:Pick<Actor,'userId'>;roles:RoleBroker;
  permission:string;nonce:string;now:Date;currentVersion:()=>Promise<number>;
  revalidate:(membership:GuildMembership)=>Promise<void>;
}):Promise<void> {
  validateBinding(input.plan);
  if(input.plan.actorId!==input.actor.userId||!OPAQUE_TOKEN_PATTERN.test(input.nonce))throw new AppError('FORBIDDEN','Invalid action confirmation');
  const membership=await authorizeGuild(input.roles,input.actor,input.plan.guildId,input.permission);
  await input.revalidate(membership);
  if(await input.currentVersion()!==input.plan.expectedVersion)throw new AppError('CONFLICT','Action state changed; preview again');
  const consumed=await input.store.consume({nonceHash:hashToken(input.nonce),guildId:input.plan.guildId,
    actorId:input.plan.actorId,actionType:input.plan.actionType,planHash:actionFingerprint(input.plan),
    expectedVersion:input.plan.expectedVersion,now:input.now});
  if(!consumed)throw new AppError('CONFLICT','Confirmation expired, changed or already used');
  // Domain mutation must still enforce expectedVersion inside its transaction.
}
export interface IdempotencyBinding {
  guildId:string;actorId:string;actionType:string;key:string;fingerprint:string;
}
export interface IdempotencyReceipt extends IdempotencyBinding {response:unknown}
export function idempotencyBinding(input:{guildId:string;actorId:string;actionType:string;key:unknown;payload:unknown}):IdempotencyBinding {
  validateBinding(input);
  const key=idempotencyKeySchema.safeParse(input.key);
  if(!key.success)throw new AppError('VALIDATION','Valid Idempotency-Key required');
  return {guildId:input.guildId,actorId:input.actorId,actionType:input.actionType,key:key.data,
    fingerprint:actionFingerprint(input.payload)};
}
export function replayReceipt(receipt:IdempotencyReceipt,binding:IdempotencyBinding):unknown {
  if(receipt.guildId!==binding.guildId||receipt.key!==binding.key||receipt.actorId!==binding.actorId||
      receipt.actionType!==binding.actionType||receipt.fingerprint!==binding.fingerprint){
    throw new AppError('CONFLICT','Idempotency key used for a different action');
  }
  return receipt.response;
}
// Implementations reserve a unique guild/actor/key and commit the domain mutation,
// receipt and outbox in the SAME durable transaction. Never call external
// services inside this transaction. Reauthorize before replaying a receipt.
// Business source keys additionally enforce cross-actor uniqueness.
export interface IdempotencyStore<TTransaction> {
  execute<T extends ActionJson>(binding:IdempotencyBinding,mutate:(transaction:TTransaction)=>Promise<T>):Promise<T>;
}
