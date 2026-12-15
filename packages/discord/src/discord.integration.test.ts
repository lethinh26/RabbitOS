import {randomUUID} from 'node:crypto';
import {Pool} from 'pg';
import Redis from 'ioredis';
import {afterAll,beforeAll,describe,it,expect,vi} from 'vitest';
import {Database,migrate} from '@rabbit/database';
import {developmentGuildSettings,type EventEnvelope} from '@rabbit/contracts';
import {PgOutbox,insertOutbox,dispatchOutbox} from '@rabbit/events';
import {QueueAdmission,RabbitQueue,startQueueConsumer,stableJobId,type QueueJob} from '@rabbit/queue';
import {PgActionStore,DesiredRoleExecutor,EngagementActionExecutor,createRoleBrokerClient,createRoleBrokerServer,createAiBridgeClient,createAiBridgeServer,type DiscordAiTask,type RoleExecutorPort,type DiscordRoleProvider} from './index.js';
import {ChannelType,type ChatInputCommandInteraction} from 'discord.js';
import {CommunityService} from '@rabbit/community';
import {PgDeletionLedger,PrivacyDeletionService,BullMqPrivacyPurge,type DeletionScope} from '@rabbit/security';
import {AiGateway,type ProviderConfig,type ProviderRegistry} from '@rabbit/ai-core';
import {PgStructuredJobStore,StructuredJobService,CachedModerationService,PgAnalysisCache} from '@rabbit/intelligence';
import {DiscordReportTasks} from '../../../apps/bot/src/report-tasks.js';
import {WorkerReportPort} from '../../../apps/worker/src/reports.js';
const url=process.env.TEST_DATABASE_URL,redisUrl=process.env.TEST_REDIS_URL;
const schema='rabbit_discord_test_'+randomUUID().replace(/-/g,''),namespace='rabbit:test:discord:'+randomUUID();
const G='100000000000000051',H='100000000000000052',U='200000000000000051',V='200000000000000052',C='300000000000000051',M='400000000000000051';
const ordinary='500000000000000051',jail='500000000000000052',rank='500000000000000053',other='500000000000000054';
const fixtureEvent=():EventEnvelope=>({guildId:G,eventId:randomUUID(),type:'level.increased',schemaVersion:1,entityId:U,actor:{kind:'system',id:U},correlationId:randomUUID(),occurredAt:new Date().toISOString(),payload:{level:5}});
describe.skipIf(!url||!redisUrl)('Discord PG/Redis integration (dedicated local test services)',()=>{
  let admin:Pool,db:Database,redis:Redis,created=false;
  beforeAll(async()=>{
    const target=new URL(url!),r=new URL(redisUrl!);
    if(!['localhost','127.0.0.1','[::1]','postgres'].includes(target.hostname)||!/^\/[a-zA-Z0-9_]*test[a-zA-Z0-9_]*$/.test(target.pathname)||!['localhost','127.0.0.1','[::1]','redis'].includes(r.hostname))throw new Error('Dedicated test services required');
    admin=new Pool({connectionString:url,max:1});await admin.query('CREATE SCHEMA "'+schema+'"');created=true;
    db=new Database(new Pool({connectionString:url,max:8,options:'-c search_path='+schema+',public'}));
    await migrate(db);
    for(const guildId of [G,H]){await db.upsertGuild({id:guildId,name:'Fixture'});await db.upsertMember({guildId,userId:U});await db.upsertMember({guildId,userId:V});}
    const s=developmentGuildSettings();s.features.leveling=true;s.roles.member=ordinary;s.roles.jail=jail;s.roles.rankRewards=[{level:5,roleId:rank}];await db.updateGuildSettings(G,s.version,s);
    redis=new Redis(redisUrl!,{maxRetriesPerRequest:1,commandTimeout:5000});await redis.ping();
  });
  afterAll(async()=>{
    if(redis){const keys=await redis.keys(namespace+':*');if(keys.length)await redis.del(...keys);redis.disconnect();}
    if(db)await db.close();if(created)await admin.query('DROP SCHEMA "'+schema+'" CASCADE');if(admin)await admin.end();
  });
  it('leases outbox once, retries after expiry, fences stale completion and checks guild',async()=>{
    const event=fixtureEvent();await db.transaction(client=>insertOutbox(client,event));
    const store=new PgOutbox(db),claims=(await Promise.all([store.claim(1),store.claim(1)])).flat();
    expect(claims).toHaveLength(1);
    expect(await store.get(H,event.eventId)).toBeNull();
    await db.query("UPDATE outbox_events SET lease_until=now()-interval '1 second' WHERE guild_id=$1 AND event_id=$2",[G,event.eventId]);
    const second=(await store.claim(1))[0]!;
    expect(second.event.eventId).toBe(event.eventId);
    expect(second.leaseToken).not.toBe(claims[0]!.leaseToken);
    expect(await store.publish(claims[0]!)).toBe(false);
    expect(await store.publish(second)).toBe(true);
    expect(await store.get(G,event.eventId)).toEqual(event);
    const pending=fixtureEvent();await db.transaction(c=>insertOutbox(c,pending));
    const res=await dispatchOutbox(store,async()=>{throw new Error('Synthetic redis outage');},1);
    expect(res.failed).toBe(1);
    const state=(await db.query<{status:string}>('SELECT status FROM outbox_events WHERE guild_id=$1 AND event_id=$2',[G,pending.eventId])).rows[0];
    expect(state?.status).toBe('pending');
    expect(await store.claim(1)).toHaveLength(0);
  });
  it('enforces bounded Redis queue admission and real BullMQ reference delivery',async()=>{
    const cap=new QueueAdmission(redis,2,1,namespace+':admission');
    const job=(guildId:string):QueueJob=>({kind:'event.ref',schemaVersion:1,guildId,eventId:randomUUID(),deadline:new Date(Date.now()+20000).toISOString()});
    const a=job(G),b=job(G),c=job(H);
    expect(await cap.reserve(a)).toBe('new');expect(await cap.reserve(a)).toBe('existing');await expect(cap.reserve(b)).rejects.toThrow('capacity');
    expect(await cap.reserve(c)).toBe('new');await cap.release(a);await cap.release(c);
    const producer=new RabbitQueue(redisUrl!,cap,namespace+':queue');
    const seen:QueueJob[]=[];
    const worker=startQueueConsumer('scheduled-jobs',redisUrl!,cap,async j=>{seen.push(j);},()=>undefined,namespace+':queue');
    try{
      await worker.waitUntilReady();
      expect(await producer.enqueue(a)).toBe(stableJobId(a));
      await vi.waitFor(()=>expect(seen).toEqual([a]),{timeout:5000});
      await producer.enqueue(a);
      await new Promise(resolve=>setTimeout(resolve,100));
      expect(seen).toHaveLength(1);
    }finally{await worker.close();await producer.close();}
  });
  it('authenticates role broker requests and rejects wrong tenant and forged evidence',async()=>{
    const secret=namespace.repeat(2);
    const server=createRoleBrokerServer(redis,secret,{
      async getMembership(guildId,userId){return guildId===G&&userId===U?{guildId,userId,name:'Fixture',owner:false,roleIds:[],permissions:['guild.read']}:null;},
      async listGuilds(userId){return userId===U?[{guildId:G,userId,name:'Fixture',owner:false,roleIds:[],permissions:['guild.read']}]:[];},
      async checkEvidence(input){return input.guildId===G&&input.userId===U&&input.targetUserId===V&&input.revision===3;},async checkHierarchy(){return false;},async checkChannel(guildId,userId,channelId){return guildId===G&&userId===U&&channelId===C;}
      ,async checkAssignableRole(guildId,actorId,roleId){return guildId===G&&actorId===U&&roleId===ordinary;}
    });await server.ready;
    const client=createRoleBrokerClient(redis,secret,500),forged=createRoleBrokerClient(redis,secret+'wrong',200);
    try{
      expect((await client.getMembership(G,U))?.permissions).toEqual(['guild.read']);
      expect(await client.getMembership(H,U)).toBeNull();
      expect(await client.checkEvidence({guildId:G,userId:U,targetUserId:V,messageId:M,channelId:C,revision:3})).toBe(true);
      expect(await client.checkEvidence({guildId:G,userId:U,targetUserId:U,messageId:M,channelId:C,revision:3})).toBe(false);
      expect(await client.checkChannel(G,U,C)).toBe(true);expect(await client.checkChannel(H,U,C)).toBe(false);
      expect(await client.checkAssignableRole(G,U,ordinary)).toBe(true);
      expect(await client.checkAssignableRole(H,U,ordinary)).toBe(false);
      expect(await client.checkAssignableRole(G,U,jail)).toBe(false);
      await expect(forged.getMembership(G,U)).rejects.toMatchObject({code:'UNAVAILABLE'});
    }finally{client.close();forged.close();server.close();}
  });
  it('AI bridge returns only bound task context and publishes no persistent content',async()=>{
    const secret=namespace.repeat(2),task:DiscordAiTask={guildId:G,id:randomUUID(),kind:'chat',channelId:C,userId:U,revision:0,configVersion:1,deadlineAt:Date.now()+10000,urgent:false,refs:[{guildId:G,channelId:C,messageId:M,authorId:U,revision:0,scope:'public_chat',required:true}]};
    const matches=(b:Pick<DiscordAiTask,'id'|'guildId'|'revision'>)=>b.id===task.id&&b.guildId===G&&b.revision===0;
    let current=true;
    const server=createAiBridgeServer(redis,secret,{async describe(b){return matches(b)&&current?task:null;},async authorize(b){return matches(b)&&current;},async load(b){if(!matches(b)||!current)throw new Error('Denied');return [{messageId:M,revision:0,text:'Synthetic context'}];},async finish(b){if(!matches(b)||!current)return false;current=false;return true;}});
    await server.ready;const client=createAiBridgeClient(redis,secret,500);
    try{
      expect(await client.describe({id:task.id,guildId:H,revision:0})).toBeNull();
      expect(await client.load({id:task.id,guildId:G,revision:0})).toEqual([{messageId:M,revision:0,text:'Synthetic context'}]);
      expect(await client.finish({id:task.id,guildId:G,revision:0},null)).toBe(true);
      expect(await client.authorize({id:task.id,guildId:G,revision:0})).toBe(false);
      await expect(client.load({id:task.id,guildId:G,revision:0})).rejects.toMatchObject({code:'UNAVAILABLE'});
    }finally{client.close();server.close();}
  });
  it('reconciles jail desired state, records actual removed role and restores only it',async()=>{
    const record=randomUUID();
    await db.query("INSERT INTO jail_records(guild_id,id,user_id,reason,actor_id,release_due_at) VALUES($1,$2,$3,'fixture',$4,now()+interval '5 minutes')",[G,record,U,V]);
    const addAction=async(type:string,actor:unknown)=>{const a=randomUUID();await db.query('INSERT INTO action_executions(guild_id,action_id,idempotency_key,action_type,target,desired_state,actor) VALUES($1,$2::uuid,$2::text,$3,$4,$5,$6)',[G,a,type,U,{jailId:record},actor]);return a;};
    const current=new Set([ordinary,other]);const calls:string[]=[];
    const adapter:RoleExecutorPort={async snapshot(){return {state:{current:new Set(current),allowed:new Set([ordinary,jail,rank])}};},async change(_g,_u,r,op,guard){await guard();calls.push(op+':'+r);if(op==='add')current.add(r);else current.delete(r);return true;}};
    const executor=new DesiredRoleExecutor(new PgActionStore(db),adapter,{async getMembership(guildId,userId){return {guildId,userId,name:'Fixture',permissions:['jail.write'],owner:false,roleIds:[]};},async checkHierarchy(){return true;}});
    const a=await addAction('jail.apply',{kind:'staff',id:V});
    expect(await executor.processOne()).toBe(true);
    expect(current).toEqual(new Set([jail,other]));
    expect((await db.query<{status:string;changed_roles:string[]}>('SELECT status,changed_roles FROM jail_records WHERE guild_id=$1 AND id=$2',[G,record])).rows[0]).toEqual({status:'active',changed_roles:[ordinary]});
    expect((await db.query<{status:string}>('SELECT status FROM action_executions WHERE guild_id=$1 AND action_id=$2',[G,a])).rows[0]?.status).toBe('applied');
    await db.query("UPDATE jail_records SET status='release_requested' WHERE guild_id=$1 AND id=$2",[G,record]);
    const release=await addAction('jail.release',{kind:'system',id:U});
    expect(await executor.processOne()).toBe(true);
    expect(current).toEqual(new Set([ordinary,other]));
    expect(calls).toEqual(['add:'+jail,'remove:'+ordinary,'add:'+ordinary,'remove:'+jail]);
    expect((await db.query<{status:string}>('SELECT status FROM action_executions WHERE guild_id=$1 AND action_id=$2',[G,release])).rows[0]?.status).toBe('applied');
  });
  it('publishes an approved confession once via a synthetic Discord port; never resends an ambiguous prior write',async()=>{
    const s=await db.getGuildSettings(G);s!.privacy.noticeVersion='test-notice';await db.updateGuildSettings(G,s!.version,s!);
    await db.query("INSERT INTO engagement_settings(guild_id,module,enabled,channel_ids,config) VALUES($1,'confession',true,$2,$3)",[G,[C],{retentionDays:7}]);
    const send=vi.fn(async()=>({id:M}));
    const channel={type:ChannelType.GuildText,guildId:G,permissionsFor:()=>({has:()=>true}),send};
    const guild={id:G,channels:{fetch:async()=>channel},members:{fetchMe:async()=>({id:'900000000000000051'})}};
    const roles={
      guild:async(guildId:string)=>guildId===G?guild:null,
      getMembership:async(guildId:string,userId:string)=>guildId===G&&userId===V?{guildId,userId,permissions:['engagement.manage']}:null,
      checkChannel:async(guildId:string,userId:string,channelId:string)=>guildId===G&&userId===V&&channelId===C
    } as unknown as DiscordRoleProvider;
    const executor=new EngagementActionExecutor(new PgActionStore(db),roles);
    async function make(attempts=0){
      const id=randomUUID(),actionId=randomUUID();
      await db.query("INSERT INTO confessions(guild_id,id,author_user_id,channel_id,content,status,reviewer_id,expires_at) VALUES($1,$2,$3,$4,'Synthetic approved confession','approved',$5,now()+interval '1 hour')",[G,id,U,C,V]);
      await db.query("INSERT INTO action_executions(guild_id,action_id,idempotency_key,action_type,target,desired_state,actor,attempts,updated_at) VALUES($1,$2::uuid,$2::text,'confession.publish',$3,$4,$5,$6,now()-interval '10 seconds')",[G,actionId,C,{confessionId:id},{kind:'staff',id:V},attempts]);
      return {id,actionId};
    }
    const first=await make();
    expect(await executor.processOne({guildId:H,actionId:first.actionId})).toBe(false);
    expect(await executor.processOne({guildId:G,actionId:first.actionId})).toBe(true);
    expect(await executor.processOne({guildId:G,actionId:first.actionId})).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    expect((await db.query<{status:string}>('SELECT status FROM confessions WHERE guild_id=$1 AND id=$2',[G,first.id])).rows[0]?.status).toBe('published');
    const second=await make(1);
    expect(await executor.processOne({guildId:G,actionId:second.actionId})).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect((await db.query<{status:string}>('SELECT status FROM confessions WHERE guild_id=$1 AND id=$2',[G,second.id])).rows[0]?.status).toBe('failed_review');
  });
  it('schedules opted-in reminders and delivers only a current recipient once',async()=>{
    await db.query("INSERT INTO engagement_settings(guild_id,module,enabled,channel_ids,config) VALUES($1,'event',true,$2,$3)",[G,[C],{reminderMinutes:15}]);
    const community=new CommunityService(db,async()=>undefined,undefined,undefined,()=>new Date(),async()=>undefined);
    const user={guildId:G,id:U,kind:'member' as const},owner={guildId:G,id:V,kind:'owner' as const};
    const send=vi.fn(async()=>({id:M}));
    const guild={id:G};
    const roles={
      guild:async(guildId:string)=>guildId===G?guild:null,
      member:async(_guild:unknown,userId:string)=>userId===U?{send}:null,
      checkChannel:async(guildId:string,userId:string,channelId:string)=>guildId===G&&userId===U&&channelId===C,
    } as unknown as DiscordRoleProvider;
    const executor=new EngagementActionExecutor(new PgActionStore(db),roles);
    async function scheduled(idempotencyKey:string){
      const event=await community.createEvent(owner,{channelId:C,title:'Synthetic reminder',startsAt:new Date(Date.now()+120_000).toISOString(),capacity:10,idempotencyKey:idempotencyKey+':create'});
      await community.registerEvent(user,{eventId:event.id,reminder:true,idempotencyKey:idempotencyKey+':register'});
      expect(await community.reconcileDueEventReminders()).toBeGreaterThanOrEqual(1);
      const r=(await db.query<{action_id:string}>('SELECT action_id FROM event_reminders WHERE guild_id=$1 AND event_id=$2 AND user_id=$3',[G,event.id,U])).rows[0]!;
      return {eventId:event.id,actionId:r.action_id};
    }
    const first=await scheduled('reminder-test-a');
    expect(await executor.processOne({guildId:H,actionId:first.actionId})).toBe(false);
    expect(await executor.processOne({guildId:G,actionId:first.actionId})).toBe(true);
    expect(await executor.processOne({guildId:G,actionId:first.actionId})).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    expect((await db.query<{status:string}>('SELECT status FROM event_reminders WHERE guild_id=$1 AND event_id=$2 AND user_id=$3',[G,first.eventId,U])).rows[0]?.status).toBe('sent');
    const cancelled=await scheduled('reminder-test-b');
    await community.registerEvent(user,{eventId:cancelled.eventId,reminder:false,idempotencyKey:'reminder-test-b:cancel'});
    expect(await executor.processOne({guildId:G,actionId:cancelled.actionId})).toBe(false);
    const ambiguous=await scheduled('reminder-test-c');
    await db.query("UPDATE action_executions SET status='executing',attempts=1,lease_token=$3,lease_until=now()-interval '1 second' WHERE guild_id=$1 AND action_id=$2",[G,ambiguous.actionId,randomUUID()]);
    expect(await executor.processOne({guildId:G,actionId:ambiguous.actionId})).toBe(true);
    expect((await db.query<{status:string}>('SELECT status FROM event_reminders WHERE guild_id=$1 AND event_id=$2 AND user_id=$3',[G,ambiguous.eventId,U])).rows[0]?.status).toBe('failed');
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('purges only the exact retained ticket channel and reconciles a missing channel',async()=>{
    const channelId='300000000000000059',id=randomUUID(),a=randomUUID();
    await db.query("INSERT INTO tickets(guild_id,id,requester_user_id,source_channel_id,channel_id,subject,status,expires_at) VALUES($1,$2,$3,$4,$5,'[retention expired]','closed',now()-interval '1 day')",[G,id,U,C,channelId]);
    await db.query("INSERT INTO action_executions(guild_id,action_id,idempotency_key,action_type,target,desired_state,actor) VALUES($1,$2::uuid,$2::text,'ticket.purge',$3,$4,$5)",[G,a,U,{ticketId:id},{kind:'system',id:U}]);
    let current:unknown={guildId:G,type:ChannelType.GuildText,topic:'unrelated',delete:vi.fn(async()=>undefined)};
    const fetch=vi.fn(async()=>current);
    const roles={guild:async()=>({id:G,channels:{fetch},members:{fetchMe:async()=>({permissions:{has:()=>true}})}})} as unknown as DiscordRoleProvider;
    const executor=new EngagementActionExecutor(new PgActionStore(db),roles);
    expect(await executor.processOne({guildId:G,actionId:a})).toBe(true);
    expect((await db.query<{status:string}>('SELECT status FROM action_executions WHERE guild_id=$1 AND action_id=$2',[G,a])).rows[0]?.status).toBe('unknown');
    expect((await db.query<{retention_purged_at:Date|null}>('SELECT retention_purged_at FROM tickets WHERE guild_id=$1 AND id=$2',[G,id])).rows[0]?.retention_purged_at).toBeNull();
    // Simulate a separately reclaimed lease after an earlier exact external delete.
    current=null;
    await db.query("UPDATE action_executions SET status='executing',lease_until=now()-interval '1 second',lease_token=$3 WHERE guild_id=$1 AND action_id=$2",[G,a,randomUUID()]);
    expect(await executor.processOne({guildId:G,actionId:a})).toBe(true);
    expect((await db.query<{retention_purged_at:Date|null}>('SELECT retention_purged_at FROM tickets WHERE guild_id=$1 AND id=$2',[G,id])).rows[0]?.retention_purged_at).toBeInstanceOf(Date);
  });
  it('runs an authorized case advisory through the bot, queue, signed bridge and worker without durable text',async()=>{
    const settings=await db.getGuildSettings(G);settings!.features.reports=true;settings!.privacy.noticeVersion='test-notice';
    await db.updateGuildSettings(G,settings!.version,settings!);
    const caseId=randomUUID();
    await db.query("INSERT INTO moderation_cases(guild_id,id,target_user_id,origin,channel_id) VALUES($1,$2,$3,'report',$4)",[G,caseId,U,C]);
    await db.query("INSERT INTO report_evidence(guild_id,case_id,message_id,channel_id,expires_at) VALUES($1,$2,$3,$4,now()+interval '1 hour')",[G,caseId,M,C]);
    const source='Synthetic evidence text for this case only';
    const fetch=vi.fn(async()=>({guildId:G,channelId:C,id:M,author:{id:U,bot:false},editedTimestamp:null,webhookId:null,content:source}));
    const roles={guild:async()=>({channels:{fetch:async()=>({isTextBased:()=>true,messages:{fetch}})}}),
      getMembership:async(guildId:string,userId:string)=>guildId===G&&userId===V?{guildId,userId,roleIds:[],owner:false,permissions:['reports.review','evidence.read']}:null,
      checkChannel:async(guildId:string,userId:string,channelId:string)=>guildId===G&&userId===V&&channelId===C,
      checkEvidence:async(r:{guildId:string;userId:string;targetUserId:string;channelId:string;messageId:string;revision:number})=>r.guildId===G&&r.userId===V&&r.targetUserId===U&&r.channelId===C&&r.messageId===M&&r.revision===0
    } as unknown as DiscordRoleProvider;
    const prefix=namespace+':reports',cap=new QueueAdmission(redis,10,5,prefix+':admission'),queue=new RabbitQueue(redisUrl!,cap,prefix);
    const tasks=new DiscordReportTasks(db,roles,queue,true),secret=prefix.repeat(2);
    const server=createAiBridgeServer(redis,secret,{async describe(){return null;},async authorize(){return false;},async load(){throw new Error('Denied');},async finish(){return false;},
      authorizeReport:r=>tasks.authorizeReport(r),loadReport:r=>tasks.loadReport(r),deliverReport:(r,s)=>tasks.deliverReport(r,s)});
    await server.ready;const bridge=createAiBridgeClient(redis,secret,4000);
    let approved=false;
    const provider:ProviderConfig={guildId:G,id:'provider',model:'mock-model',tier:'ADVANCED',baseUrl:'https://example.invalid/v1',credential:'synthetic',enabled:true,approvalVersion:1,configVersion:1,priceVersion:1,approvedHost:'example.invalid',approvedScopes:['case_evidence','private_chat'],capabilities:{jsonSchema:true,jsonMode:true,tools:false,vision:false,embeddings:false},contextLimit:100000,outputLimit:2000,inputPriceMicroUsdPerMillion:0,outputPriceMicroUsdPerMillion:0,concurrency:1,rpm:60,tpm:100000};
    const registry:ProviderRegistry={async list(){return [approved?provider:{...provider,approvedScopes:['case_evidence']}];},async isCurrent(){return true;}};
    const send=vi.fn(async()=>({choices:[{finish_reason:'stop',message:{content:JSON.stringify({summary:'Synthetic advisory',ruleMatches:[],uncertainty:'Requires staff review',evidenceIds:[M],missingEvidenceIds:[],recommendation:'review'})}}],usage:{prompt_tokens:10,completion_tokens:10}}));
    const gateway=new AiGateway({registry,admission:{async reserve(){},async settle(){}},transport:{send}}),store=new PgStructuredJobStore(db);
    const service=new StructuredJobService(store,gateway,new WorkerReportPort(db,bridge,registry,1000000),new CachedModerationService(gateway,registry,new PgAnalysisCache(db)));
    const worker=startQueueConsumer('ai-analysis',redisUrl!,cap,async(job,context)=>{if(job.kind==='ai.analysis')await service.execute(job,context.signal);},()=>undefined,prefix);
    const editReply=vi.fn(async(_reply:unknown)=>undefined);
    const interaction={guildId:G,channelId:C,user:{id:V},options:{getString:()=>caseId},editReply} as unknown as ChatInputCommandInteraction;
    try{
      await worker.waitUntilReady();
      await tasks.submit(interaction);
      await vi.waitFor(async()=>expect((await db.query("SELECT 1 FROM ai_structured_jobs WHERE guild_id=$1 AND resource_id=$2 AND status='failed' AND outcome='DISABLED'",[G,caseId])).rowCount).toBe(1),{timeout:8000});
      expect(fetch).not.toHaveBeenCalled();expect(send).not.toHaveBeenCalled();expect(editReply).not.toHaveBeenCalled();
      approved=true;await tasks.submit(interaction);
      await vi.waitFor(async()=>expect((await db.query("SELECT 1 FROM ai_structured_jobs WHERE guild_id=$1 AND resource_id=$2 AND status='delivered'",[G,caseId])).rowCount).toBe(1),{timeout:10000});
      expect(fetch).toHaveBeenCalledTimes(1);expect(send).toHaveBeenCalledTimes(1);expect(editReply).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(editReply.mock.calls)).toContain('Synthetic advisory');
      expect(JSON.stringify((await db.query('SELECT * FROM ai_structured_jobs WHERE guild_id=$1 AND resource_id=$2',[G,caseId])).rows)).not.toContain(source);
    }finally{await worker.close();await queue.close();bridge.close();server.close();}
  });
  it('requires signed bot purge acknowledgement before completing relational deletion',async()=>{
    const userId='200000000000000059',scope:DeletionScope={kind:'member',guildId:H,userId},deletionId=randomUUID();
    await db.upsertMember({guildId:H,userId});
    const ledger=new PgDeletionLedger(db);await ledger.record({scope,deletionId,requestedAt:new Date()});
    const secret=namespace.repeat(2);let ack=false;
    const server=createAiBridgeServer(redis,secret,{
      async describe(){return null;},async authorize(){return false;},async load(){throw new Error('Denied');},async finish(){return false;},
      async purgeBot(s){if(!ack||JSON.stringify(s)!==JSON.stringify(scope)||!await ledger.isDeleted(s))throw new Error('Not drained');}
    });await server.ready;
    const bridge=createAiBridgeClient(redis,secret,500);
    const cap=new QueueAdmission(redis,10,5,namespace+':privacy-admission');
    const service=new PrivacyDeletionService(db,new BullMqPrivacyPurge({redisUrl:redisUrl!,admission:cap,prefix:namespace+':privacy-queue',purgeBot:s=>bridge.purgeBot(s)}));
    try{
      await expect(service.process(deletionId)).rejects.toBeDefined();
      expect((await db.query<{completed_at:Date|null}>('SELECT completed_at FROM deletion_ledger WHERE deletion_id=$1',[deletionId])).rows[0]?.completed_at).toBeNull();
      ack=true;
      await expect(bridge.purgeBot({kind:'guild',guildId:G})).rejects.toBeDefined();
      expect((await service.process(deletionId)).completedAt).toBeInstanceOf(Date);
      expect((await db.query('SELECT 1 FROM guild_members WHERE guild_id=$1 AND user_id=$2',[H,userId])).rowCount).toBe(0);
    }finally{bridge.close();server.close();}
  });
});
