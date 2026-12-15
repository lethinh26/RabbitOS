import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {snowflakeSchema,uuidSchema,revisionSchema,AppError} from '@rabbit/contracts';
import {sealBrokerMessage,openBrokerMessage,type BrokerRedis} from './broker.js';
import type {DeletionScope} from '@rabbit/security';

export const sourceRefSchema=z.object({guildId:snowflakeSchema,channelId:snowflakeSchema,messageId:snowflakeSchema,
  revision:revisionSchema,authorId:snowflakeSchema,scope:z.literal('public_chat'),required:z.literal(true)}).strict();
export type SourceRef=z.infer<typeof sourceRefSchema>;
export const taskSchema=z.object({guildId:snowflakeSchema,id:uuidSchema,kind:z.enum(['chat','moderation']),channelId:snowflakeSchema,
  userId:snowflakeSchema,revision:revisionSchema,configVersion:revisionSchema,deadlineAt:z.number().int(),urgent:z.boolean(),
  refs:z.array(sourceRefSchema).min(1).max(10)}).strict().superRefine((t,c)=>{
  if(t.refs.some(r=>r.guildId!==t.guildId||r.channelId!==t.channelId)||(t.kind==='chat'&&t.refs.some(r=>r.authorId!==t.userId)))c.addIssue({code:'custom',message:'Invalid source scope'});
});
export type DiscordAiTask=z.infer<typeof taskSchema>;
const binding={guildId:snowflakeSchema,id:uuidSchema,revision:revisionSchema};
const deletionScopeSchema=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('guild'),guildId:snowflakeSchema}).strict(),
  z.object({kind:z.literal('member'),guildId:snowflakeSchema,userId:snowflakeSchema}).strict()
]);
export const reportBridgeRefSchema=z.object({kind:z.literal('report'),guildId:snowflakeSchema,requestId:uuidSchema,actorId:snowflakeSchema,
  resourceId:uuidSchema,revision:revisionSchema,configVersion:z.number().int().positive(),policyVersion:revisionSchema,deadlineAt:z.number().int().positive()}).strict();
export type ReportBridgeRef=z.infer<typeof reportBridgeRefSchema>;
const reportSourceSchema=z.object({guildId:snowflakeSchema,channelId:snowflakeSchema,messageId:snowflakeSchema,authorId:snowflakeSchema,
  revision:revisionSchema,scope:z.literal('case_evidence'),linked:z.literal(true),required:z.literal(true)}).strict();
export const reportContextSchema=z.object({channelId:snowflakeSchema,targetId:snowflakeSchema,refs:z.array(reportSourceSchema).max(10),
  rows:z.array(z.object({messageId:snowflakeSchema,revision:revisionSchema,text:z.string().max(2000)}).strict()).max(10),
  missingIds:z.array(uuidSchema).max(25),claim:z.string().max(2000)}).strict().superRefine((v,c)=>{
  if(v.refs.length!==v.rows.length||new Set(v.refs.map(r=>r.messageId)).size!==v.refs.length||v.refs.some(r=>r.authorId!==v.targetId||!v.rows.some(row=>row.messageId===r.messageId&&row.revision===r.revision)))c.addIssue({code:'custom',message:'Invalid report context'});
});
export type ReportBridgeContext=z.infer<typeof reportContextSchema>;
export interface ReportBridgePort {
  authorizeReport(ref:ReportBridgeRef):Promise<boolean>;
  loadReport(ref:ReportBridgeRef):Promise<ReportBridgeContext>;
  deliverReport(ref:ReportBridgeRef,reply:string):Promise<boolean>;
}
const querySchema=z.discriminatedUnion('op',[
  z.object({...binding,op:z.literal('describe')}).strict(),
  z.object({...binding,op:z.literal('authorize')}).strict(),
  z.object({...binding,op:z.literal('load')}).strict(),
  z.object({...binding,op:z.literal('finish'),reply:z.string().min(1).max(2000).nullable()}).strict(),
  z.object({op:z.literal('purge'),scope:deletionScopeSchema}).strict(),
  z.object({op:z.literal('report.authorize'),ref:reportBridgeRefSchema}).strict(),
  z.object({op:z.literal('report.load'),ref:reportBridgeRefSchema}).strict(),
  z.object({op:z.literal('report.deliver'),ref:reportBridgeRefSchema,reply:z.string().min(1).max(1900)}).strict(),
]);
type Query=z.infer<typeof querySchema>;
const request=z.object({id:uuidSchema,reply:uuidSchema,expiresAt:z.number().int(),query:querySchema}).strict();
const response=z.object({id:uuidSchema,reply:uuidSchema,ok:z.boolean(),value:z.unknown()}).strict();
export const contextRowsSchema=z.array(z.object({messageId:snowflakeSchema,revision:revisionSchema,text:z.string().max(2000)}).strict()).min(1).max(10);
export type ContextRows=z.infer<typeof contextRowsSchema>;
export interface AiBridgeProvider extends Partial<ReportBridgePort> {
  describe(b:Pick<DiscordAiTask,'id'|'guildId'|'revision'>):Promise<DiscordAiTask|null>;
  authorize(b:Pick<DiscordAiTask,'id'|'guildId'|'revision'>):Promise<boolean>;
  load(b:Pick<DiscordAiTask,'id'|'guildId'|'revision'>):Promise<ContextRows>;
  finish(b:Pick<DiscordAiTask,'id'|'guildId'|'revision'>,reply:string|null):Promise<boolean>;
  purgeBot?(scope:DeletionScope):Promise<void>;
}
const topic='rabbit:ai:bridge:v1:req', replies='rabbit:ai:bridge:v1:resp:';
const key=(secret:string)=>'rabbit:ai:bridge:v1:'+secret;
const unavailable=()=>new AppError('UNAVAILABLE','Discord context unavailable');
export function createAiBridgeServer(redis:BrokerRedis,secret:string,port:AiBridgeProvider){
  if(Buffer.byteLength(secret)<32)throw new Error('Invalid bot-worker secret');
  const sub=redis.duplicate();let active=0,closed=false,purging=false;
  async function handle(channel:string,wire:string){
    if(closed||purging||channel!==topic||active>=8)return;
    const p=request.safeParse(openBrokerMessage(key(secret),'request',wire));if(!p.success)return;
    const {id,reply,expiresAt,query}=p.data;const ttl=expiresAt-Date.now();if(ttl<=0||ttl>5000)return;
    active++;
    try{
      if(await redis.set('rabbit:ai:bridge:v1:nonce:'+id,'1','PX',ttl,'NX')!=='OK')return;
      let value:unknown=null,ok=true;
      try{
        if(query.op==='purge'){
          // No success receipt without an explicit bot purge port and drained in-flight bridge operations.
          if(!port.purgeBot||active!==1)throw unavailable();
          purging=true;
          await port.purgeBot(query.scope);
          value={scope:query.scope,purged:true};
        }else if(query.op==='report.authorize'){
          value=await port.authorizeReport?.(query.ref)??false;
        }else if(query.op==='report.load'){
          if(!port.loadReport)throw unavailable();
          value=reportContextSchema.parse(await port.loadReport(query.ref));
        }else if(query.op==='report.deliver'){
          value=await port.deliverReport?.(query.ref,query.reply)??false;
        }else{
          const b={id:query.id,guildId:query.guildId,revision:query.revision};
          if(query.op==='describe')value=taskSchema.nullable().parse(await port.describe(b));
          else if(query.op==='authorize')value=await port.authorize(b);
          else if(query.op==='load')value=contextRowsSchema.parse(await port.load(b));
          else value=await port.finish(b,query.reply);
        }
      }catch{ok=false;value=null;}
      if(!closed&&Date.now()<expiresAt)await redis.publish(replies+reply,sealBrokerMessage(key(secret),'response',{id,reply,ok,value}));
    }catch{/* no content logging; fail closed */}finally{if(query.op==='purge')purging=false;active--;}
  }
  const listener=(channel:string,wire:string)=>{void handle(channel,wire);};sub.on('message',listener);
  return {ready:sub.subscribe(topic),close(){closed=true;sub.off('message',listener);sub.disconnect();}};
}
export function createAiBridgeClient(redis:BrokerRedis,secret:string,timeoutMs=4000):AiBridgeProvider&ReportBridgePort&{purgeBot(scope:DeletionScope):Promise<void>;ready:Promise<unknown>;close():void}{
  if(Buffer.byteLength(secret)<32||timeoutMs<100||timeoutMs>5000)throw new Error('Invalid bot-worker config');
  const reply=randomUUID(),channel=replies+reply,sub=redis.duplicate();let closed=false;
  const pending=new Map<string,{resolve:(v:unknown)=>void;reject:(e:Error)=>void;timer:ReturnType<typeof setTimeout>}>();
  const ready=sub.subscribe(channel);void ready.catch(()=>undefined);
  const listener=(incoming:string,wire:string)=>{
    if(incoming!==channel)return;const p=response.safeParse(openBrokerMessage(key(secret),'response',wire));
    if(!p.success||p.data.reply!==reply)return;const item=pending.get(p.data.id);if(!item)return;
    pending.delete(p.data.id);clearTimeout(item.timer);if(p.data.ok)item.resolve(p.data.value);else item.reject(unavailable());
  };sub.on('message',listener);
  async function ask(query:Query):Promise<unknown>{
    if(closed||pending.size>=32)throw unavailable();const id=randomUUID();
    const wire=sealBrokerMessage(key(secret),'request',request.parse({id,reply,expiresAt:Date.now()+timeoutMs,query}));
    return new Promise((resolve,reject)=>{
      const fail=()=>{const item=pending.get(id);if(item){pending.delete(id);clearTimeout(item.timer);item.reject(unavailable());}};
      const timer=setTimeout(fail,timeoutMs);timer.unref?.();pending.set(id,{resolve,reject,timer});
      void ready.then(async()=>{if(pending.has(id))await redis.publish(topic,wire);}).catch(fail);
    });
  }
  return {
    ready,
    async describe(b){const t=taskSchema.nullable().parse(await ask({op:'describe',...b}));if(t&&(t.id!==b.id||t.guildId!==b.guildId||t.revision!==b.revision))throw unavailable();return t;},
    async authorize(b){return z.boolean().parse(await ask({op:'authorize',...b}));},
    async load(b){return contextRowsSchema.parse(await ask({op:'load',...b}));},
    async finish(b,reply){return z.boolean().parse(await ask({op:'finish',...b,reply}));},
    async purgeBot(scope){
      const expected=deletionScopeSchema.parse(scope);
      const value=z.object({scope:deletionScopeSchema,purged:z.literal(true)}).strict().parse(await ask({op:'purge',scope:expected}));
      if(JSON.stringify(value.scope)!==JSON.stringify(expected))throw unavailable();
    },
    async authorizeReport(ref){return z.boolean().parse(await ask({op:'report.authorize',ref:reportBridgeRefSchema.parse(ref)}));},
    async loadReport(ref){const value=reportContextSchema.parse(await ask({op:'report.load',ref:reportBridgeRefSchema.parse(ref)}));if(value.refs.some(r=>r.guildId!==ref.guildId))throw unavailable();return value;},
    async deliverReport(ref,reply){return z.boolean().parse(await ask({op:'report.deliver',ref:reportBridgeRefSchema.parse(ref),reply}));},
    close(){closed=true;sub.off('message',listener);sub.disconnect();for(const p of pending.values()){clearTimeout(p.timer);p.reject(unavailable());}pending.clear();}
  };
}
