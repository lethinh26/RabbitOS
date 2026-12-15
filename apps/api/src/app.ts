import Fastify,{type FastifyInstance,type FastifyRequest} from 'fastify';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import {randomUUID} from 'node:crypto';
import {z,ZodError} from 'zod';
import {AppError,ok,snowflakeSchema,uuidSchema,idempotencyKeySchema,paginationSchema,revisionSchema,decimalSchema,guildSettingsSchema,type Actor,type Permission} from '@rabbit/contracts';
import type {Database} from '@rabbit/database';
import {trustedProxyIpSchema} from '@rabbit/config';
import {CommunityService,type EvidenceRef} from '@rabbit/community';
import {authorizeGuild,PgConfirmationStore,previewAction,confirmAction,type GuildMembership} from '@rabbit/security';
import {renderRankCard} from '@rabbit/renderer';
import {registerAuth,requireActor,requireGuild,type AuthDeps} from './auth/index.js';
import {GuildService,type SetupVerifier} from './services/guild.js';
import {CommunityReads} from './services/community-reads.js';
import {registerEngagement} from './engagement-routes.js';
import {EvidenceAssets,type EvidenceKey} from './services/evidence-assets.js';
import {registerEvidence} from './evidence-routes.js';
import {PermissionGrants,permissionUpdateSchema} from './services/permission-grants.js';
import {registerPrivacy} from './privacy-routes.js';

const prefix='/api/v1';
const guildPath=prefix+'/guilds/:guildId';
const reason=z.string().trim().min(1).max(2000);
const evidence=z.object({channelId:snowflakeSchema,messageId:snowflakeSchema,revision:revisionSchema}).strict();
const reportBody=z.object({targetId:snowflakeSchema,reason,anonymous:z.boolean().optional(),evidenceRefs:z.array(evidence).min(1).max(10)}).strict();
const reviewBody=z.object({expectedVersion:revisionSchema,ruleId:z.string().min(1).max(128).optional(),reason}).strict();
const settingsBody=z.object({expectedVersion:revisionSchema,settings:guildSettingsSchema}).strict();
const guildParam=z.object({guildId:snowflakeSchema}).passthrough();
function guildId(r:FastifyRequest){return guildParam.parse(r.params).guildId;}
function resourceId(r:FastifyRequest){return z.object({id:uuidSchema}).passthrough().parse(r.params).id;}
function idem(r:FastifyRequest){return idempotencyKeySchema.parse(r.headers['idempotency-key']);}
function kind(m:GuildMembership):Actor['kind']{return m.owner?'owner':m.permissions.includes('guild.configure')?'admin':m.permissions.includes('reports.review')||m.permissions.includes('warnings.write')?'staff':'member';}
export interface ApiDeps{
  db:Database; auth:AuthDeps; ready?:()=>Promise<boolean>; releaseVersion?:string;
  verifyEvidence?:(actor:Actor,targetId:string,refs:EvidenceRef[])=>Promise<void>;
  checkHierarchy?:(actor:Actor,targetId:string)=>Promise<boolean>;
  verifyChannel?:(actor:Actor,channelId:string)=>Promise<void>;
  checkAssignableRole?:(guildId:string,actorId:string,roleId:string)=>Promise<boolean>;
  resolveRule?:(actor:Actor,ruleId:string)=>Promise<number>;
  setupVerifier?:SetupVerifier;
  evidenceKey?:EvidenceKey;
  assetMaxBytes?:number;
  sseIntervalMs?:number;
  trustedProxyIp?:string;
  /** Dedicated local browser fixture only. Not a runtime/environment override. */
  testFixtureRateBudget?:true;
  registerExtra?:(app:FastifyInstance, context:{actor:(r:FastifyRequest,p?:Permission)=>Promise<Actor>,authorize:(actor:Actor,p:Permission,target?:string)=>Promise<void>})=>Promise<void>;
}
export async function createApi(deps:ApiDeps):Promise<FastifyInstance>{
  if(deps.testFixtureRateBudget){
    const origin=new URL(deps.auth.origin);
    if(process.env.APP_ENV!=='test'||process.env.NODE_ENV==='production'||deps.auth.secureCookies!==false||origin.protocol!=='http:'||!['127.0.0.1','localhost','[::1]'].includes(origin.hostname))throw new Error('Expanded rate budget requires isolated test fixture');
  }
  const proxy=deps.trustedProxyIp===undefined?undefined:trustedProxyIpSchema.parse(deps.trustedProxyIp);
  const app=Fastify({logger:false,genReqId:()=>randomUUID(),bodyLimit:64*1024,requestTimeout:30000,
    trustProxy:proxy===undefined?false:(address:string,hop:number)=>hop===0&&(address===proxy||address==='::ffff:'+proxy)});
  await app.register(helmet,{contentSecurityPolicy:false});
  await app.register(rateLimit,{global:true,max:deps.testFixtureRateBudget?1200:120,timeWindow:'1 minute',skipOnError:false});
  await app.register(swagger,{openapi:{info:{title:'Rabbit AI',version:'1.0.0'}}});
  app.setErrorHandler((error,request,reply)=>{
    if(error instanceof AppError){if(error.retryAfter!==undefined)reply.header('retry-after',String(error.retryAfter));return reply.code(error.statusCode).send({error:{code:error.code,message:error.message},requestId:request.id});}
    if(error instanceof ZodError)return reply.code(400).send({error:{code:'VALIDATION',message:'Invalid request'},requestId:request.id});
    const status=typeof error==='object'&&error!==null&&'statusCode' in error&&typeof error.statusCode==='number'?error.statusCode:500;
    if(status===429)return reply.code(429).send({error:{code:'RATE_LIMITED',message:'Too many requests'},requestId:request.id});
    if(status>=400&&status<500)return reply.code(status).send({error:{code:'VALIDATION',message:'Invalid request'},requestId:request.id});
    const sqlCode=typeof error==='object'&&error!==null&&'code' in error?String(error.code):'';
    if(sqlCode==='23505')return reply.code(409).send({error:{code:'CONFLICT',message:'Conflicting resource'},requestId:request.id});
    if(sqlCode==='23503')return reply.code(404).send({error:{code:'NOT_FOUND',message:'Resource unavailable'},requestId:request.id});
    return reply.code(503).send({error:{code:'UNAVAILABLE',message:'Service unavailable'},requestId:request.id});
  });
  app.setNotFoundHandler((request,reply)=>reply.code(404).send({error:{code:'NOT_FOUND',message:'Resource not found'},requestId:request.id}));
  app.addHook('onSend',async(request,reply,payload)=>{if(request.url.startsWith(prefix+'/'))reply.header('cache-control','no-store');return payload;});
  app.get(prefix+'/health/live',async()=>({status:'live',version:deps.releaseVersion??'local'}));
  app.get(prefix+'/health/ready',async(_r,reply)=>{try{await deps.db.query('SELECT 1');if(deps.ready&&!await deps.ready())return reply.code(503).send({status:'unavailable'});return {status:'ready'};}catch{return reply.code(503).send({status:'unavailable'});}});
  await registerAuth(app,deps.auth);
  const authorize=async(a:Actor,p:Permission,target?:string)=>{
    await authorizeGuild(deps.auth.roles,{userId:a.id},a.guildId,p);
    if(target&&target!==a.id&&(['warnings.write','jail.write','reports.review','levels.adjust','economy.adjust'] as Permission[]).includes(p)){
      if(!deps.checkHierarchy||!await deps.checkHierarchy(a,target))throw new AppError('FORBIDDEN','Current role hierarchy does not permit this action');
    }
  };
  const actor=async(r:FastifyRequest,p:Permission='guild.read'):Promise<Actor>=>{const m=await requireGuild(r,guildId(r),p);await deps.db.upsertGuild({id:m.guildId,name:m.name});await deps.db.upsertMember({guildId:m.guildId,userId:m.userId,roleIds:[...m.roleIds],status:'active'});return {id:m.userId,guildId:m.guildId,kind:kind(m)};};
  const community=new CommunityService(deps.db,authorize,deps.verifyEvidence,deps.resolveRule,undefined,deps.verifyChannel);
  const guild=new GuildService(deps.db,authorize,deps.setupVerifier);
  const reads=new CommunityReads(deps.db,authorize,deps.verifyChannel,deps.verifyEvidence);
  const grants=new PermissionGrants(deps.db,deps.auth.roles,deps.checkAssignableRole);
  app.get(guildPath+'/setup',async r=>ok(await guild.setup(await actor(r,'guild.configure')),r.id));
  app.get(guildPath+'/settings',async r=>ok(await guild.settings(await actor(r,'guild.configure')),r.id));
  app.patch(guildPath+'/settings',async r=>{idem(r);const body=settingsBody.parse(r.body);return ok(await guild.updateSettings(await actor(r,'guild.configure'),body.expectedVersion,body.settings),r.id);});
  app.get(guildPath+'/permissions',async r=>ok(await grants.list(await actor(r,'guild.permissions')),r.id));
  app.patch(guildPath+'/permissions',async r=>ok(await grants.replace(await actor(r,'guild.permissions'),permissionUpdateSchema.parse(r.body),idem(r)),r.id));
  app.get(guildPath+'/overview',async r=>{const a=await actor(r);const m=await requireGuild(r,guildId(r));return ok(await guild.overview(a,m.permissions),r.id);});
  app.get(guildPath+'/members',async r=>{const q=paginationSchema.parse(r.query);const c=q.cursor?snowflakeSchema.parse(q.cursor):undefined;const data=await guild.members(await actor(r,'members.read'),q.limit,c);return ok(data.items,r.id,data.nextCursor);});
  app.get(guildPath+'/levels/me',async r=>ok(await community.getLevel(await actor(r,'levels.read')),r.id));
  app.post(guildPath+'/levels/adjust',async r=>{const b=z.object({targetId:snowflakeSchema,amount:decimalSchema,reason}).strict().parse(r.body);return ok(await community.adjustLevel(await actor(r,'levels.adjust'),{...b,idempotencyKey:idem(r)}),r.id);});
  app.get(guildPath+'/rank-card/me',async(r,reply)=>{const a=await actor(r,'levels.read');const l=await community.getLevel(a);const q=z.object({theme:z.enum(['rose','blue','purple','dark']).optional()}).strict().parse(r.query);const settings=await community.getRankCardSettings(a);const name=(await deps.db.query<{display_name:string|null}>('SELECT display_name FROM guild_members WHERE guild_id=$1 AND user_id=$2',[a.guildId,a.id])).rows[0]?.display_name??a.id;const png=await renderRankCard({displayName:name,level:l.level,xp:l.xp,threshold:l.threshold,theme:q.theme??settings.theme});return reply.type('image/png').send(png);});
  app.get(guildPath+'/rank-card/settings',async r=>ok(await community.getRankCardSettings(await actor(r,'levels.read')),r.id));
  app.patch(guildPath+'/rank-card/settings',async r=>{const b=z.object({theme:z.enum(['rose','blue','purple','dark']),pingLevelUp:z.boolean(),expectedVersion:revisionSchema}).strict().parse(r.body);return ok(await community.updateRankCardSettings(await actor(r,'levels.read'),{...b,idempotencyKey:idem(r)}),r.id);});
  app.get(guildPath+'/leaderboard',async r=>{const q=paginationSchema.parse(r.query);return ok(await community.leaderboard(await actor(r,'levels.read'),q.limit,q.cursor),r.id);});
  app.get(guildPath+'/leaderboard/period',async r=>{const q=paginationSchema.extend({period:z.enum(['weekly','monthly','season']),seasonId:uuidSchema.optional()}).strict().parse(r.query);return ok(await community.periodLeaderboard(await actor(r,'levels.read'),q),r.id);});
  app.get(guildPath+'/seasons',async r=>{const q=paginationSchema.parse(r.query);return ok(await community.listSeasons(await actor(r,'levels.read'),q.limit,q.cursor),r.id);});
  app.post(guildPath+'/seasons',async r=>{const b=z.object({name:z.string().min(1).max(100),startsAt:z.iso.datetime({offset:true}),endsAt:z.iso.datetime({offset:true})}).strict().parse(r.body);return ok(await community.createSeason(await actor(r,'levels.configure'),{...b,idempotencyKey:idem(r)}),r.id);});
  app.get(guildPath+'/levels/config',async r=>ok((await guild.settings(await actor(r,'guild.configure'))).leveling,r.id));
  app.get(guildPath+'/economy/me',async r=>ok(await community.getBalance(await actor(r,'economy.read')),r.id));
  app.get(guildPath+'/economy/transactions',async r=>{const q=paginationSchema.parse(r.query);const data=await reads.transactions(await actor(r,'economy.read'),q.limit,q.cursor);return ok(data.items,r.id,data.nextCursor);});
  app.get(guildPath+'/economy/shop',async r=>ok(await reads.shop(await actor(r,'economy.read'),paginationSchema.parse(r.query).limit),r.id));
  app.get(guildPath+'/economy/inventory',async r=>ok(await reads.inventory(await actor(r,'economy.read'),paginationSchema.parse(r.query).limit),r.id));
  app.post(guildPath+'/economy/daily',async r=>ok(await community.claimDaily(await actor(r,'economy.read'),{idempotencyKey:idem(r)}),r.id));
  app.post(guildPath+'/economy/purchase',async r=>{const b=z.object({itemId:uuidSchema}).strict().parse(r.body);return ok(await community.purchase(await actor(r,'economy.read'),{...b,idempotencyKey:idem(r)}),r.id);});
  app.post(guildPath+'/economy/adjust',async r=>{const b=z.object({targetId:snowflakeSchema,delta:decimalSchema,reason}).strict().parse(r.body);return ok(await community.adjustCoin(await actor(r,'economy.adjust'),{...b,idempotencyKey:idem(r)}),r.id);});
  app.get(guildPath+'/reports',async r=>{const q=paginationSchema.parse(r.query);const data=await community.listReports(await actor(r),q.limit,q.cursor);return ok(data.items,r.id,data.nextCursor);});
  app.post(guildPath+'/reports',async r=>ok(await community.createReport(await actor(r,'reports.create'),{...reportBody.parse(r.body),idempotencyKey:idem(r)}),r.id));
  app.get(guildPath+'/reports/:id',async r=>ok(await community.getReport(await actor(r),resourceId(r)),r.id));
  for(const action of ['assign','investigate','accept','reject'] as const)app.post(guildPath+'/reports/:id/'+action,async r=>ok(await community.reviewReport(await actor(r,'reports.review'),{reportId:resourceId(r),action,...reviewBody.parse(r.body),idempotencyKey:idem(r)}),r.id));
  app.post(guildPath+'/reports/:id/withdraw',async r=>{const body=z.object({expectedVersion:revisionSchema}).strict().parse(r.body);return ok(await community.withdrawReport(await actor(r,'reports.create'),{reportId:resourceId(r),...body,idempotencyKey:idem(r)}),r.id);});
  app.get(guildPath+'/moderation/cases',async r=>ok(await reads.cases(await actor(r,'reports.read'),paginationSchema.parse(r.query).limit),r.id));
  app.post(guildPath+'/moderation/cases/:id/review',async r=>{const b=reviewBody.extend({verdict:z.enum(['confirm','dismiss']),confirmWarning:z.boolean()}).strict().parse(r.body);return ok(await community.reviewCase(await actor(r,'reports.review'),{caseId:resourceId(r),...b,idempotencyKey:idem(r)}),r.id);});
  app.get(guildPath+'/warnings/me',async r=>{const a=await actor(r);return ok(await reads.warnings(a,a.id,false,25),r.id);});
  app.get(guildPath+'/warnings',async r=>{const q=z.object({userId:snowflakeSchema,limit:z.coerce.number().int().min(1).max(100).default(25)}).strict().parse(r.query);return ok(await reads.warnings(await actor(r,'warnings.read'),q.userId,true,q.limit),r.id);});
  app.post(guildPath+'/warnings',async r=>{const body=z.object({targetId:snowflakeSchema,ruleId:z.string().min(1).max(128),reason,evidenceRefs:z.array(evidence).min(1).max(10)}).strict().parse(r.body);return ok(await community.warn(await actor(r,'warnings.write'),{...body,idempotencyKey:idem(r)}),r.id);});
  app.post(guildPath+'/warnings/:id/revoke',async r=>{const body=z.object({reason}).strict().parse(r.body);return ok(await community.revokeWarning(await actor(r,'warnings.write'),{warningId:resourceId(r),...body,idempotencyKey:idem(r)}),r.id);});
  app.get(guildPath+'/jail',async r=>ok(await reads.jails(await actor(r,'jail.write'),paginationSchema.parse(r.query).limit),r.id));
  const confirmation=new PgConfirmationStore(deps.db);
  const jailBody=z.object({targetId:snowflakeSchema,durationMinutes:z.number().int().positive().refine(n=>[5,15,30,60,120,300,720,1440,2880,10080].includes(n)),reason}).strict();
  const jailVersion=async(guild:string,target:string)=>(await deps.db.query<{version:number}>("SELECT version FROM jail_records WHERE guild_id=$1 AND user_id=$2 AND status<>'released'",[guild,target])).rows[0]?.version??0;
  const settingsVersion=async(guild:string)=>{const s=await deps.db.getGuildSettings(guild);if(!s)throw new AppError('NOT_FOUND','Guild unavailable');return s.version;};
  app.post(guildPath+'/jail/preview',async r=>{idem(r);const a=await actor(r,'jail.write');const b=jailBody.parse(r.body);if(a.id===b.targetId)throw new AppError('FORBIDDEN','Self jail forbidden');const expectedSettingsVersion=await settingsVersion(a.guildId),expectedJailVersion=await jailVersion(a.guildId,b.targetId);const p=await previewAction({store:confirmation,plan:{guildId:a.guildId,actorId:a.id,actionType:'jail.request',expectedVersion:expectedSettingsVersion,payload:{...b,expectedJailVersion}},actor:{userId:a.id},roles:deps.auth.roles,permission:'jail.write',now:new Date(),revalidate:async()=>authorize(a,'jail.write',b.targetId)});return ok({nonce:p.nonce,expectedSettingsVersion,expectedJailVersion},r.id);});
  app.post(guildPath+'/jail',async r=>{const a=await actor(r,'jail.write');const {nonce,expectedSettingsVersion,expectedJailVersion,...b}=jailBody.extend({nonce:z.string().length(43),expectedSettingsVersion:revisionSchema,expectedJailVersion:revisionSchema}).strict().parse(r.body);if(a.id===b.targetId)throw new AppError('FORBIDDEN','Self jail forbidden');await confirmAction({store:confirmation,plan:{guildId:a.guildId,actorId:a.id,actionType:'jail.request',expectedVersion:expectedSettingsVersion,payload:{...b,expectedJailVersion}},actor:{userId:a.id},roles:deps.auth.roles,permission:'jail.write',nonce,now:new Date(),currentVersion:()=>settingsVersion(a.guildId),revalidate:async()=>{await authorize(a,'jail.write',b.targetId);if(await jailVersion(a.guildId,b.targetId)!==expectedJailVersion)throw new AppError('CONFLICT','Jail state changed');}});return ok(await community.requestJail(a,{...b,confirmed:true,expectedSettingsVersion,expectedJailVersion,idempotencyKey:idem(r)}),r.id);});
  app.post(guildPath+'/jail/:id/release',async r=>{const body=z.object({reason}).strict().parse(r.body);return ok(await community.releaseJail(await actor(r,'jail.write'),{jailId:resourceId(r),...body,idempotencyKey:idem(r)}),r.id);});
  app.get(guildPath+'/appeals',async r=>{const m=await requireGuild(r,guildId(r));return ok(await reads.appeals({id:m.userId,guildId:m.guildId,kind:kind(m)},m.permissions.includes('appeals.review'),paginationSchema.parse(r.query).limit),r.id);});
  app.post(guildPath+'/appeals',async r=>{const body=z.object({reportId:uuidSchema,reason}).strict().parse(r.body);return ok(await community.createAppeal(await actor(r),{...body,idempotencyKey:idem(r)}),r.id);});
  app.post(guildPath+'/appeals/:id/resolve',async r=>{const body=z.object({outcome:z.enum(['upheld','overturned']),reason}).strict().parse(r.body);return ok(await community.resolveAppeal(await actor(r,'appeals.review'),{appealId:resourceId(r),...body,idempotencyKey:idem(r)}),r.id);});
  app.get(guildPath+'/audit',async r=>{const q=paginationSchema.parse(r.query);const data=await reads.audit(await actor(r,'audit.read'),q.limit,q.cursor);return ok(data.items,r.id,data.nextCursor);});
  const streams=new Map<string,number>();const closers=new Set<()=>void>();let streamCount=0;
  app.addHook('preClose',async()=>{for(const close of closers)close();});
  app.get(guildPath+'/events/stream',async(r,reply)=>{
    const m=await requireGuild(r,guildId(r));const key=m.guildId+':'+m.userId;
    if(streamCount>=50||(streams.get(key)??0)>=3)throw new AppError('RATE_LIMITED','Too many event streams',30);
    streamCount++;streams.set(key,(streams.get(key)??0)+1);
    reply.hijack();reply.raw.writeHead(200,{'content-type':'text/event-stream; charset=utf-8','cache-control':'no-store','connection':'keep-alive','x-accel-buffering':'no'});
    let closed=false;let busy=false;let last:string|undefined;
    const close=()=>{if(closed)return;closed=true;clearInterval(timer);closers.delete(close);streamCount--;const n=(streams.get(key)??1)-1;if(n<=0)streams.delete(key);else streams.set(key,n);if(!reply.raw.writableEnded)reply.raw.end();};
    const tick=async()=>{if(closed||busy)return;busy=true;try{
      await requireActor(r);const current=await requireGuild(r,m.guildId);
      const deleted=await deps.db.query("SELECT 1 FROM deletion_ledger WHERE guild_id=$1 AND (scope_kind='guild' OR (scope_kind='member' AND user_id=$2)) LIMIT 1",[m.guildId,m.userId]);
      if(deleted.rowCount){close();return;}
      const row=(await deps.db.query<{event_id:string}>('SELECT event_id FROM outbox_events WHERE guild_id=$1 ORDER BY occurred_at DESC,event_id DESC LIMIT 1',[m.guildId])).rows[0];
      const version=JSON.stringify([row?.event_id??null,[...current.permissions].sort(),current.owner]);
      if(closed)return;
      const frame=last!==version?'event: invalidate\ndata: {"type":"refresh","version":1}\n\n':': heartbeat\n\n';
      last=version;if(!reply.raw.write(frame))close();
    }catch{close();}finally{busy=false;}};
    const timer=setInterval(()=>{void tick();},deps.sseIntervalMs??15000);timer.unref();closers.add(close);r.raw.on('aborted',close);reply.raw.on('close',close);void tick();
  });
  registerEngagement(app,community,actor);
  registerPrivacy(app,deps.db);
  await registerEvidence(app,new EvidenceAssets(deps.db,authorize,deps.verifyEvidence,deps.evidenceKey),actor,deps.assetMaxBytes);
  if(deps.registerExtra)await deps.registerExtra(app,{actor,authorize});
  return app;
}
