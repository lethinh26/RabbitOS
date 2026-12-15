import {createHmac, randomUUID, timingSafeEqual} from 'node:crypto';
import {AppError, permissionSchema, revisionSchema, snowflakeSchema} from '@rabbit/contracts';
import {z} from 'zod';

const requestChannel = 'rabbit:roles:v1:requests';
const replyPrefix = 'rabbit:roles:v1:reply:';
const membershipSchema = z.object({
  guildId: snowflakeSchema, userId: snowflakeSchema, name: z.string().max(100),
  permissions: z.array(permissionSchema).max(100), owner: z.boolean(),
  roleIds: z.array(snowflakeSchema).max(250),
}).strict();
export type GuildMembership = z.infer<typeof membershipSchema>;
const evidenceSchema = z.object({guildId:snowflakeSchema,userId:snowflakeSchema,
  channelId:snowflakeSchema,messageId:snowflakeSchema,revision:revisionSchema,targetUserId:snowflakeSchema}).strict();
export type EvidenceCheck = z.infer<typeof evidenceSchema>;
const hierarchySchema = z.object({guildId:snowflakeSchema,userId:snowflakeSchema,targetId:snowflakeSchema}).strict();
const channelSchema = z.object({guildId:snowflakeSchema,userId:snowflakeSchema,channelId:snowflakeSchema}).strict();
const assignableRoleSchema = z.object({guildId:snowflakeSchema,actorId:snowflakeSchema,roleId:snowflakeSchema}).strict();
export type HierarchyCheck = z.infer<typeof hierarchySchema>;
const requestSchema = z.object({
  id:z.uuid(), reply:z.uuid(), expiresAt:z.number().int(),
  query:z.discriminatedUnion('op',[
    z.object({op:z.literal('membership'),guildId:snowflakeSchema,userId:snowflakeSchema}).strict(),
    z.object({op:z.literal('list'),userId:snowflakeSchema}).strict(),
    z.object({op:z.literal('evidence'),input:evidenceSchema}).strict(),
    z.object({op:z.literal('hierarchy'),input:hierarchySchema}).strict(),
    z.object({op:z.literal('channel'),input:channelSchema}).strict(),
    z.object({op:z.literal('assignableRole'),input:assignableRoleSchema}).strict(),
  ]),
}).strict();
type Query = z.infer<typeof requestSchema>['query'];
const responseSchema = z.object({id:z.uuid(),reply:z.uuid(),ok:z.boolean(),value:z.unknown()}).strict();
export interface BrokerProvider {
  getMembership(guildId:string,userId:string):Promise<GuildMembership|null>;
  listGuilds(userId:string):Promise<GuildMembership[]>;
  checkEvidence(input:EvidenceCheck):Promise<boolean>;
  checkHierarchy(input:HierarchyCheck):Promise<boolean>;
  checkChannel?(guildId:string,userId:string,channelId:string):Promise<boolean>;
  checkAssignableRole?(guildId:string,actorId:string,roleId:string):Promise<boolean>;
}
// Minimal port works with ioredis, and tests never need a real Discord token.
export interface BrokerRedis {
  duplicate():BrokerRedis;
  subscribe(channel:string):Promise<unknown>;
  publish(channel:string,message:string):Promise<unknown>;
  on(event:'message',listener:(channel:string,message:string)=>void):unknown;
  off(event:'message',listener:(channel:string,message:string)=>void):unknown;
  disconnect():void;
  set(key:string,value:string,expiry:'PX',ttl:number,condition:'NX'):Promise<string|null>;
}
export function sealBrokerMessage(secret:string,direction:'request'|'response',data:unknown):string {
  if (Buffer.byteLength(secret)<32) throw new Error('Role broker secret is invalid');
  const body=JSON.stringify(data);
  const mac=createHmac('sha256',secret).update(direction+'\0'+body).digest('base64url');
  return JSON.stringify({body,mac});
}
export function openBrokerMessage(secret:string,direction:'request'|'response',wire:string):unknown {
  if (wire.length>64_000||Buffer.byteLength(secret)<32) return null;
  try {
    const parsed=z.object({body:z.string(),mac:z.string().regex(/^[A-Za-z0-9_-]{43}$/)}).strict().parse(JSON.parse(wire));
    const actual=Buffer.from(parsed.mac);
    const expected=Buffer.from(createHmac('sha256',secret).update(direction+'\0'+parsed.body).digest('base64url'));
    if(actual.length!==expected.length||!timingSafeEqual(actual,expected))return null;
    return JSON.parse(parsed.body);
  } catch { return null; }
}
function unavailable():AppError {return new AppError('UNAVAILABLE','Current Discord permissions unavailable');}
export function createRoleBrokerClient(redis:BrokerRedis,secret:string,timeoutMs=2500) {
  if(Buffer.byteLength(secret)<32||!Number.isInteger(timeoutMs)||timeoutMs<50||timeoutMs>5000)throw new Error('Invalid role broker config');
  const reply=randomUUID(), channel=replyPrefix+reply, subscriber=redis.duplicate();
  const pending=new Map<string,{resolve:(value:unknown)=>void,reject:(error:Error)=>void,timer:ReturnType<typeof setTimeout>}>();
  let closed=false;
  const ready=subscriber.subscribe(channel).catch(()=>{throw unavailable();});
  void ready.catch(()=>undefined);
  function receive(incoming:string,wire:string) {
    if(incoming!==channel)return;
    const result=responseSchema.safeParse(openBrokerMessage(secret,'response',wire));
    if(!result.success||result.data.reply!==reply)return;
    const entry=pending.get(result.data.id);
    if(!entry)return;
    pending.delete(result.data.id);clearTimeout(entry.timer);
    if(result.data.ok)entry.resolve(result.data.value);else entry.reject(unavailable());
  }
  subscriber.on('message',receive);
  async function ask(query:Query):Promise<unknown> {
    if(closed||pending.size>=64)throw unavailable();
    const id=randomUUID(),expiresAt=Date.now()+timeoutMs;
    const request=requestSchema.parse({id,reply,expiresAt,query});
    return new Promise((resolve,reject)=>{
      const fail=()=>{const entry=pending.get(id);if(entry){pending.delete(id);clearTimeout(entry.timer);entry.reject(unavailable());}};
      const timer=setTimeout(fail,timeoutMs); timer.unref?.();
      pending.set(id,{resolve,reject,timer});
      void ready.then(async()=>{
        if(!pending.has(id))return;
        await redis.publish(requestChannel,sealBrokerMessage(secret,'request',request));
      }).catch(fail);
    });
  }
  return {
    async getMembership(guildId:string,userId:string):Promise<GuildMembership|null> {
      const value=membershipSchema.nullable().parse(await ask({op:'membership',guildId,userId}));
      if(value&&(value.guildId!==guildId||value.userId!==userId))throw unavailable();
      return value;
    },
    async listGuilds(userId:string):Promise<GuildMembership[]> {
      const values=z.array(membershipSchema).max(100).parse(await ask({op:'list',userId}));
      if(values.some(value=>value.userId!==userId))throw unavailable();
      return values;
    },
    async checkEvidence(input:EvidenceCheck):Promise<boolean> {return z.boolean().parse(await ask({op:'evidence',input}));},
    async checkHierarchy(input:HierarchyCheck):Promise<boolean> {return z.boolean().parse(await ask({op:'hierarchy',input}));},
    async checkChannel(guildId:string,userId:string,channelId:string):Promise<boolean> {return z.boolean().parse(await ask({op:'channel',input:{guildId,userId,channelId}}));},
    async checkAssignableRole(guildId:string,actorId:string,roleId:string):Promise<boolean> {return z.boolean().parse(await ask({op:'assignableRole',input:{guildId,actorId,roleId}}));},
    close(){
      closed=true;subscriber.off('message',receive);subscriber.disconnect();
      for(const entry of pending.values()){clearTimeout(entry.timer);entry.reject(unavailable());}
      pending.clear();
    },
  };
}
export function createRoleBrokerServer(redis:BrokerRedis,secret:string,provider:BrokerProvider) {
  if(Buffer.byteLength(secret)<32)throw new Error('Invalid role broker secret');
  const subscriber=redis.duplicate();
  let closed=false,active=0;
  async function receive(channel:string,wire:string) {
    if(channel!==requestChannel||closed||active>=8)return;
    const parsed=requestSchema.safeParse(openBrokerMessage(secret,'request',wire));
    if(!parsed.success)return;
    const req=parsed.data, ttl=req.expiresAt-Date.now();
    if(ttl<=0||ttl>5000)return;
    active++;
    try {
      // Reject replays, including across restarts of the bot process.
      if(await redis.set('rabbit:roles:v1:seen:'+req.id,'1','PX',Math.max(1,ttl),'NX')!=='OK')return;
      let ok=true,value:unknown=null;
      try {
        switch(req.query.op){
          case 'membership':value=membershipSchema.nullable().parse(await provider.getMembership(req.query.guildId,req.query.userId));break;
          case 'list':value=z.array(membershipSchema).max(100).parse(await provider.listGuilds(req.query.userId));break;
          case 'evidence':value=z.boolean().parse(await provider.checkEvidence(req.query.input));break;
          case 'hierarchy':value=z.boolean().parse(await provider.checkHierarchy(req.query.input));break;
          case 'channel':value=z.boolean().parse(await provider.checkChannel?.(req.query.input.guildId,req.query.input.userId,req.query.input.channelId)??false);break;
          case 'assignableRole':value=z.boolean().parse(await provider.checkAssignableRole?.(req.query.input.guildId,req.query.input.actorId,req.query.input.roleId)??false);break;
        }
      }catch{ok=false;value=null;}
      if(!closed&&Date.now()<req.expiresAt)await redis.publish(replyPrefix+req.reply,sealBrokerMessage(secret,'response',{id:req.id,reply:req.reply,ok,value}));
    }catch{/* Fail closed; caller times out. */}finally{active--;}
  }
  const listener=(channel:string,wire:string)=>{void receive(channel,wire);};
  subscriber.on('message',listener);
  const ready=subscriber.subscribe(requestChannel);
  return {ready,close(){closed=true;subscriber.off('message',listener);subscriber.disconnect();}};
}
