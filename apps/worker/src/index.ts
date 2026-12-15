import Redis from 'ioredis';
import {UnrecoverableError} from 'bullmq';
import {loadConfig} from '@rabbit/config';
import {createLogger} from '@rabbit/logger';
import {Database,acquireDataFence} from '@rabbit/database';
import {CommunityService} from '@rabbit/community';
import {PgOutbox,dispatchOutbox} from '@rabbit/events';
import {RabbitQueue,QueueAdmission,startQueueConsumer,publishRuntimeHealth,readRuntimeHealth} from '@rabbit/queue';
import {createAiBridgeClient} from '@rabbit/discord';
import {AiGateway,PostgresProviderRegistry,PostgresAdmissionStore,RedisConcurrencyGate,OpenAICompatibleTransport,AiError} from '@rabbit/ai-core';
import {PgMemoryStore,PgAnalysisCache,PgStructuredJobStore,StructuredJobService} from '@rabbit/intelligence';
import {PgSessionStore,PgOAuthStateStore,PgConfirmationStore,PrivacyDeletionService,BullMqPrivacyPurge} from '@rabbit/security';
import {uuidSchema,snowflakeSchema} from '@rabbit/contracts';
import {SemanticWorker} from './ai.js';
import {WorkerReportPort} from './reports.js';

const c=loadConfig('worker'),logger=createLogger('worker',c.LOG_LEVEL);
const db=new Database(c.DATABASE_URL),redis=new Redis(c.REDIS_URL!,{maxRetriesPerRequest:1,commandTimeout:5000,connectTimeout:5000});
redis.on('error',()=>logger.warn('Redis unavailable'));
const queueAdmission=new QueueAdmission(redis,c.AI_QUEUE_MAX,c.AI_GUILD_QUEUE_MAX),queue=new RabbitQueue(c.REDIS_URL!,queueAdmission),outbox=new PgOutbox(db);
const community=new CommunityService(db,async()=>{throw new Error('Worker has no human authority');});
let bridge:ReturnType<typeof createAiBridgeClient>|null=null;
let semantic:SemanticWorker|null=null,structured:StructuredJobService|null=null,initializing:Promise<void>|null=null,initialized=false;
const raw=c.AI_MASTER_KEY,key=raw?Buffer.from(raw,/^[a-f0-9]{64}$/i.test(raw)?'hex':'base64'):undefined;
if(raw&&key?.length!==32)throw new Error('Invalid AI master key encoding');
const registry=new PostgresProviderRegistry(db,new Map(key?[[Number(c.AI_KEY_VERSION),key]]:[]),c.AI_ENABLED);
const gateway=new AiGateway({registry,admission:new PostgresAdmissionStore(db),concurrency:new RedisConcurrencyGate(redis),transport:new OpenAICompatibleTransport({environment:c.APP_ENV,devMockUrl:c.AI_MOCK_BASE_URL})});
const cache=new PgAnalysisCache(db),structuredStore=new PgStructuredJobStore(db);
const privacy=new PrivacyDeletionService(db,new BullMqPrivacyPurge({redisUrl:c.REDIS_URL!,admission:queueAdmission,
  async purgeBot(scope){if(!bridge)throw new Error('Bot purge acknowledgement unavailable');await bridge.purgeBot(scope);},
  async purgeAdditional(scope){await cache.purgeSubject(scope.guildId,scope.kind==='member'?scope.userId:undefined);await structuredStore.purgeSubject(scope.guildId,scope.kind==='member'?scope.userId:undefined);}
}));
async function initialize(){
  if(initialized)return;
  if(initializing)return initializing;
  initializing=(async()=>{
    await db.query('SELECT 1');await redis.ping();
    try{
      if(c.BOT_WORKER_SECRET){bridge=createAiBridgeClient(redis,c.BOT_WORKER_SECRET);await bridge.ready;}
      if(c.AI_ENABLED&&bridge){
        semantic=new SemanticWorker(db,bridge,gateway,registry,c.AI_DEFAULT_DAY_BUDGET_MICRO_USD);
        structured=new StructuredJobService(structuredStore,gateway,new WorkerReportPort(db,bridge,registry,c.AI_DEFAULT_DAY_BUDGET_MICRO_USD),semantic.moderation);
      }
      initialized=true;
    }catch(e){bridge?.close();bridge=null;semantic=null;structured=null;throw e;}
  })();
  try{await initializing;}finally{initializing=null;}
}
const warn=()=>logger.warn('Worker queue unavailable');
const consumers=[
  startQueueConsumer('scheduled-jobs',c.REDIS_URL!,queueAdmission,async job=>{
    if(job.kind==='event.ref'){
      const event=await outbox.get(job.guildId,job.eventId);
      if(!event)throw new UnrecoverableError('Event reference not available');
      const action=uuidSchema.safeParse(event.payload.actionId);
      if(action.success)await queue.enqueue({kind:'discord.action',schemaVersion:1,guildId:job.guildId,actionId:action.data,deadline:new Date(Date.now()+30*60_000).toISOString()},event.type.startsWith('jail.')?1:5);
      if(event.type==='level.increased'){
        const user=snowflakeSchema.safeParse(event.payload.userId),level=event.payload.level,previous=event.payload.previousLevel;
        if(user.success&&event.entityId===user.data&&typeof level==='number'&&typeof previous==='number'&&Number.isSafeInteger(level)&&Number.isSafeInteger(previous)&&level>previous&&previous>=1){
          const actionId=await db.transaction(async tx=>{
            await acquireDataFence(tx,event.guildId,[user.data]);
            const row=(await tx.query<{level:number}>("SELECT l.level FROM member_levels l JOIN guild_members m USING(guild_id,user_id) WHERE l.guild_id=$1 AND l.user_id=$2 AND m.status='active' FOR SHARE OF l,m",[event.guildId,user.data])).rows[0];
            if(!row||row.level!==level)return null;
            return (await tx.query<{action_id:string}>("INSERT INTO action_executions(guild_id,idempotency_key,action_type,target,desired_state,actor) VALUES($1,$2,'levelup.notify',$3,$4,$5) ON CONFLICT(guild_id,idempotency_key) DO UPDATE SET idempotency_key=EXCLUDED.idempotency_key RETURNING action_id",[event.guildId,'levelup:'+event.eventId,user.data,{level,previousLevel:previous,eventId:event.eventId},{kind:'system',id:user.data}])).rows[0]?.action_id??null;
          });
          if(actionId)await queue.enqueue({kind:'discord.action',schemaVersion:1,guildId:event.guildId,actionId,deadline:new Date(Date.now()+30*60_000).toISOString()});
        }
      }
      return;
    }
    if(job.kind==='scheduled.reconcile'){await community.reconcileDueJails(100);await community.reconcileDueEventReminders(100);return;}
    throw new UnrecoverableError('Unsupported scheduled job');
  },warn),
  ...(['ai-chat','ai-moderation'] as const).map(name=>startQueueConsumer(name,c.REDIS_URL!,queueAdmission,async(job,ctx)=>{
    await initialize();
    if(!semantic||job.kind!=='ai.chat'&&job.kind!=='ai.moderation')throw new UnrecoverableError('AI disabled');
    try{await semantic.process(job,ctx.signal);}catch(e){throw new UnrecoverableError(e instanceof AiError?e.code:'AI_UNAVAILABLE');}
  },warn)),
  ...(['ai-analysis','ai-background'] as const).map(name=>startQueueConsumer(name,c.REDIS_URL!,queueAdmission,async(job,ctx)=>{
    await initialize();
    if(!structured||job.kind!=='ai.analysis'&&job.kind!=='ai.background')throw new UnrecoverableError('AI disabled');
    try{await structured.execute(job,ctx.signal);}catch(e){throw new UnrecoverableError(e instanceof AiError?e.code:'AI_UNAVAILABLE');}
  },warn)),
];
let stopped=false,busy=false,lastReconcile=0,lastRetention=0,lastPrivacy=0,lastCycle=0;
const memory=new PgMemoryStore(db),sessions=new PgSessionStore(db),oauth=new PgOAuthStateStore(db),confirmations=new PgConfirmationStore(db);
async function tick(){
  await initialize();
  await dispatchOutbox(outbox,event=>queue.enqueueEvent(event),20);
  const now=Date.now();
  if(now-lastReconcile>=10_000){await community.reconcileDueJails(100);await community.reconcileDueEventReminders(100);lastReconcile=now;}
  if(now-lastRetention>=60_000){
    const date=new Date(now);
    await Promise.all([memory.purgeExpired(date),sessions.purgeExpired(date),oauth.purgeExpired(date),confirmations.purgeExpired(date),cache.purgeExpired(),structuredStore.purgeExpired(),community.purgeDomainRetention(100)]);
    lastRetention=now;
  }
  if(now-lastPrivacy>=5000){await privacy.processPending(3);lastPrivacy=Date.now();}
  lastCycle=Date.now();
}
function runCycle(){if(stopped||busy)return;busy=true;void tick().catch(()=>{lastCycle=0;logger.warn('Worker cycle unavailable');}).finally(()=>{busy=false;});}
let checking=false;
async function health(){
  if(stopped||checking)return;checking=true;
  try{
    const [database,cache]=await Promise.allSettled([db.query('SELECT 1'),redis.ping()]);
    if(cache.status!=='fulfilled')return;
    const privacyPending=database.status==='fulfilled'?Number((await db.query<{count:string}>('SELECT count(*) FROM deletion_ledger WHERE completed_at IS NULL')).rows[0]?.count??0):0;
    const bot=await readRuntimeHealth(redis,'bot');
    await publishRuntimeHealth(redis,{service:'worker',release:c.RELEASE_VERSION,discordEnabled:c.DISCORD_LIVE_ENABLED,aiEnabled:c.AI_ENABLED,
      database:database.status==='fulfilled',redis:cache.value==='PONG',processing:initialized&&Date.now()-lastCycle<15000&&consumers.every(w=>w.isRunning()),
      bridgeReady:!!bridge&&!!bot?.bridgeReady,privacyPending});
  }catch{/* TTL expires when health cannot be written. */}finally{checking=false;}
}
const timer=setInterval(runCycle,2000),healthTimer=setInterval(()=>{void health();},2000);
async function stop(){
  if(stopped)return;stopped=true;clearInterval(timer);clearInterval(healthTimer);
  await redis.del('rabbit:health:worker').catch(()=>undefined);
  await Promise.all(consumers.map(w=>w.close()));
  for(let i=0;i<100&&(busy||checking);i++)await new Promise(resolve=>setTimeout(resolve,100));
  bridge?.close();await queue.close();redis.disconnect();await db.close();
}
for(const signal of ['SIGINT','SIGTERM'] as const)process.once(signal,()=>{void stop().catch(()=>{process.exitCode=1;});});
logger.info({aiEnabled:c.AI_ENABLED},'Worker runtime started');runCycle();void health();
