import {randomUUID} from 'node:crypto';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError,ok,uuidSchema,revisionSchema,idempotencyKeySchema,type Actor,type Permission} from '@rabbit/contracts';
import type {Database} from '@rabbit/database';
import {PgMemoryStore,PgKnowledgeStore,VersionedConfigStore,EvaluationStore,knowledgeDraftSchema,memoryKeySchema} from '@rabbit/intelligence';
import {ProviderAdminStore,type ProviderDraft,type ProviderModelDraft} from '@rabbit/ai-core';
type Context={actor:(r:FastifyRequest,p?:Permission)=>Promise<Actor>};
const base='/api/v1/guilds/:guildId';
const id=(r:FastifyRequest)=>z.object({id:uuidSchema}).passthrough().parse(r.params).id;
const version=(r:FastifyRequest)=>z.object({version:z.coerce.number().int().positive()}).passthrough().parse(r.params).version;
const current=z.number().int().positive().nullable();
const mutation=(r:FastifyRequest)=>idempotencyKeySchema.parse(r.headers['idempotency-key']);
export function aiRoutes(db:Database,options:{masterKey?:string;keyVersion?:number;ready?:()=>Promise<boolean>;aiEnabled?:boolean}={}){
 return async(app:FastifyInstance,ctx:Context)=>{
  const memory=new PgMemoryStore(db),knowledge=new PgKnowledgeStore(db),configs=new VersionedConfigStore(db),evals=new EvaluationStore(db);
  const raw=options.masterKey;
  const key=raw?Buffer.from(raw,/^[a-f0-9]{64}$/i.test(raw)?'hex':'base64'):undefined;
  const keyVersion=options.keyVersion??1;
  if(raw&&key?.length!==32)throw new Error('Invalid AI master key encoding');
  const provider=new ProviderAdminStore(db,new Map(key?[[keyVersion,key]]:[]),keyVersion);
  const requireKey=()=>{if(!key)throw new AppError('UNAVAILABLE','Provider encryption key not configured');};
  app.get(base+'/memory/me',async r=>{const a=await ctx.actor(r,'memory.self');return ok({consent:await memory.consent(a.guildId,a.id),preferences:await memory.list(a.guildId,a.id)},r.id);});
  app.patch(base+'/memory/me',async r=>{mutation(r);const a=await ctx.actor(r,'memory.self');const b=z.discriminatedUnion('action',[z.object({action:z.literal('consent'),noticeVersion:z.string().min(1).max(64),enabled:z.boolean()}).strict(),z.object({action:z.literal('propose'),key:memoryKeySchema,value:z.string().min(1).max(100)}).strict()]).parse(r.body);return ok(b.action==='consent'?await memory.setConsent(a.guildId,a.id,b.noticeVersion,b.enabled):await memory.propose(a.guildId,a.id,{key:b.key,value:b.value,sourceTurnId:randomUUID(),requiresConfirmation:true}),r.id);});
  app.post(base+'/memory/confirm',async r=>{mutation(r);const a=await ctx.actor(r,'memory.self');const b=z.object({token:z.string().length(43),visibility:z.enum(['self','guild']).default('self')}).strict().parse(r.body);return ok(await memory.confirm(a.guildId,a.id,b.token,b.visibility),r.id);});
  app.delete(base+'/memory/me',async r=>{mutation(r);const a=await ctx.actor(r,'memory.self');const q=z.object({key:memoryKeySchema.optional()}).strict().parse(r.query);await memory.delete(a.guildId,a.id,q.key);return ok({deleted:true},r.id);});
  app.get(base+'/knowledge/documents',async r=>ok(await knowledge.list((await ctx.actor(r,'knowledge.manage')).guildId),r.id));
  app.post(base+'/knowledge/documents',async r=>{mutation(r);const a=await ctx.actor(r,'knowledge.manage');return ok(await knowledge.createDraft(a.guildId,knowledgeDraftSchema.parse(r.body)),r.id);});
  app.patch(base+'/knowledge/documents/:id',async r=>{mutation(r);const a=await ctx.actor(r,'knowledge.manage');const b=z.object({expectedVersion:revisionSchema,draft:knowledgeDraftSchema}).strict().parse(r.body);return ok(await knowledge.saveDraft(a.guildId,id(r),b.expectedVersion,b.draft),r.id);});
  for(const action of ['publish','archive'] as const)app.post(base+'/knowledge/documents/:id/'+action,async r=>{mutation(r);const a=await ctx.actor(r,'knowledge.manage');const b=z.object({expectedVersion:revisionSchema,expectedDraftVersion:revisionSchema.optional()}).strict().parse(r.body);return ok(await (action==='publish'?knowledge.publish(a.guildId,id(r),b.expectedVersion,b.expectedDraftVersion):knowledge.archive(a.guildId,id(r),b.expectedVersion)),r.id);});
  for(const kind of ['rules','personality'] as const){
    const permission=kind==='rules'?'rules.manage':'personality.manage';
    app.get(base+'/'+kind+'/versions',async r=>ok(await configs.list((await ctx.actor(r,permission)).guildId,kind),r.id));
    app.post(base+'/'+kind+'/versions',async r=>{mutation(r);const a=await ctx.actor(r,permission);const b=z.object({expectedActiveVersion:current,data:z.unknown()}).strict().parse(r.body);return ok(await configs.createDraft(a.guildId,kind,a.id,b.data,b.expectedActiveVersion),r.id);});
    for(const action of ['publish','rollback'] as const)app.post(base+'/'+kind+'/versions/:version/'+action,async r=>{mutation(r);const a=await ctx.actor(r,permission);const b=z.object({expectedActiveVersion:current}).strict().parse(r.body);return ok(await configs[action](a.guildId,kind,version(r),b.expectedActiveVersion),r.id);});
  }
  app.get(base+'/personality/versions/:version/preview',async r=>ok(await configs.previewPersonality((await ctx.actor(r,'personality.manage')).guildId,version(r)),r.id));
  app.get(base+'/ai/providers',async r=>ok({configured:!!key,providers:await provider.list((await ctx.actor(r,'ai.manage')).guildId)},r.id));
  app.post(base+'/ai/providers',async r=>{mutation(r);const a=await ctx.actor(r,'ai.manage');requireKey();return ok({id:await provider.createDraft(a.guildId,r.body as ProviderDraft)},r.id);});
  app.post(base+'/ai/providers/:id/disable',async r=>{mutation(r);const a=await ctx.actor(r,'ai.manage');const b=z.object({expectedVersion:revisionSchema}).strict().parse(r.body);await provider.disable(a.guildId,id(r),b.expectedVersion);return ok({disabled:true},r.id);});
  app.post(base+'/ai/providers/:id/credential',async r=>{mutation(r);const a=await ctx.actor(r,'ai.manage');requireKey();const b=z.object({expectedVersion:revisionSchema,credential:z.string().min(1).max(8192)}).strict().parse(r.body);await provider.replaceCredential(a.guildId,id(r),b.expectedVersion,b.credential);return ok({disabled:true},r.id);});
  app.get(base+'/ai/models',async r=>{const a=await ctx.actor(r,'ai.manage');return ok((await db.query('SELECT id,provider_id,remote_model_id,tier,capabilities,context_limit,output_limit,enabled,version FROM ai_models WHERE guild_id=$1 ORDER BY id LIMIT 100',[a.guildId])).rows,r.id);});
  app.post(base+'/ai/providers/:id/models',async r=>{mutation(r);const a=await ctx.actor(r,'ai.manage');const b=z.object({enabled:z.literal(false).default(false)}).passthrough().parse(r.body);return ok({id:await provider.addModel(a.guildId,id(r),b as ProviderModelDraft)},r.id);});
  app.get(base+'/ai/routes',async r=>{const a=await ctx.actor(r,'ai.manage');return ok((await db.query('SELECT task_type,priority,model_id,config_version,enabled FROM ai_routes WHERE guild_id=$1 ORDER BY task_type,priority LIMIT 100',[a.guildId])).rows,r.id);});
  app.get(base+'/ai/usage',async r=>{const a=await ctx.actor(r,'ai.usage');return ok({enabled:options.aiEnabled===true,days:30,byTask:(await db.query('SELECT task,count(*)::int attempts,coalesce(sum(charged_micro_usd),0)::text cost_micro_usd,coalesce(sum(input_tokens),0)::text input_tokens,coalesce(sum(output_tokens),0)::text output_tokens FROM ai_admissions WHERE guild_id=$1 AND started_at>=now()-interval \'30 days\' GROUP BY task ORDER BY task',[a.guildId])).rows},r.id);});
  app.get(base+'/learning/evaluations',async r=>ok(await evals.list((await ctx.actor(r,'learning.manage')).guildId),r.id));
  app.post(base+'/learning/evaluations/:id/revoke',async r=>{mutation(r);const a=await ctx.actor(r,'learning.manage');if(a.kind!=='owner')throw new AppError('FORBIDDEN','Owner required');await evals.rollback(a.guildId,id(r));return ok({revoked:true},r.id);});
  app.get(base+'/system/status',async r=>{await ctx.actor(r,'system.read');await db.query('SELECT 1');return ok({database:'ready',redis:options.ready&&await options.ready()?'ready':'unavailable',ai:options.aiEnabled?'configured':'off'},r.id);});
 };
}
