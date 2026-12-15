import Redis from 'ioredis';
import {Events,REST,Routes} from 'discord.js';
import {randomUUID} from 'node:crypto';
import {loadConfig} from '@rabbit/config';
import {createLogger} from '@rabbit/logger';
import {Database} from '@rabbit/database';
import {PgDeletionLedger,type DeletionScope} from '@rabbit/security';
import {createDiscordClient,DiscordRoleProvider,DiscordRoleAdapter,PgActionStore,DesiredRoleExecutor,EngagementActionExecutor,createRoleBrokerServer,createAiBridgeServer,messageRevision} from '@rabbit/discord';
import {RabbitQueue,QueueAdmission,startQueueConsumer,publishRuntimeHealth} from '@rabbit/queue';
import {DiscordGateway} from './gateway.js';
import {DiscordCommands,commands,createCommunity} from './commands.js';
import {DiscordReportTasks} from './report-tasks.js';
import {renderRankCard} from '@rabbit/renderer';

const c=loadConfig('bot'),logger=createLogger('bot',c.LOG_LEVEL);
const db=new Database(c.DATABASE_URL),redis=new Redis(c.REDIS_URL!,{maxRetriesPerRequest:1,commandTimeout:5000,connectTimeout:5000});
redis.on('error',()=>logger.warn('Redis unavailable'));
const admission=new QueueAdmission(redis,c.AI_QUEUE_MAX,c.AI_GUILD_QUEUE_MAX),queue=new RabbitQueue(c.REDIS_URL!,admission);
const client=createDiscordClient({messageContent:c.DISCORD_MESSAGE_CONTENT_ENABLED,guildMembers:c.DISCORD_GUILD_MEMBERS_ENABLED});
const roles=new DiscordRoleProvider(client,db),community=createCommunity(db,roles);
const gateway=new DiscordGateway(roles,db,queue,c.AI_ENABLED,()=>logger.warn('Gateway processing failed'));
const reports=new DiscordReportTasks(db,roles,queue,c.AI_ENABLED&&c.DISCORD_LIVE_ENABLED);
const dispatcher=new DiscordCommands(db,roles,community,c.APP_BASE_URL,reports);
const executor=new DesiredRoleExecutor(new PgActionStore(db),new DiscordRoleAdapter(roles),roles);
const engagement=new EngagementActionExecutor(new PgActionStore(db),roles,renderRankCard);
let roleBroker:ReturnType<typeof createRoleBrokerServer>|null=null;
let aiBridge:ReturnType<typeof createAiBridgeServer>|null=null;
let stopped=false,busy=false,active=0,purging=false,loginStarted=false,initialized=false,lastCycle=0,privacyPending=0;
const ledger=new PgDeletionLedger(db);
async function purgeBot(scope:DeletionScope){
  if(purging)throw new Error('Bot purge already active');purging=true;
  try{
    if(!await ledger.isDeleted(scope))throw new Error('Deletion tombstone missing');
    const userId=scope.kind==='member'?scope.userId:undefined;
    gateway.purge(scope.guildId,userId);dispatcher.purge(scope.guildId,userId);reports.purge(scope.guildId);
    const guild=client.guilds.cache.get(scope.guildId);
    if(userId){guild?.members.cache.delete(userId);client.users.cache.delete(userId);}
    else if(guild){
      for(const id of guild.members.cache.keys())if(id!==client.user?.id)client.users.cache.delete(id);
      guild.members.cache.clear();
    }
    // The worker retries if a handler or direct action cycle is still active.
    // Never acknowledge deletion while a bot task may be holding subject data.
    if(active||busy)throw new Error('Bot operations still draining');
  }finally{purging=false;}
}
const run=(fn:()=>Promise<unknown>)=>{if(stopped||purging||active>=32)return;active++;void fn().catch(()=>logger.warn('Discord event processing failed')).finally(()=>active--);};
const installed=async(guild:{id:string;name:string})=>{
  if(c.DISCORD_TEST_GUILD_ID&&guild.id!==c.DISCORD_TEST_GUILD_ID)return;
  await db.upsertGuild({id:guild.id,name:guild.name,active:true});
};
client.once(Events.ClientReady,ready=>{
  logger.info({guildCount:ready.guilds.cache.size},'Discord gateway ready');
  // Do not enumerate members or request message history.
  run(async()=>{for(const g of ready.guilds.cache.values())if(g.available)await installed(g);});
});
client.on(Events.GuildCreate,g=>run(()=>installed(g)));
client.on(Events.GuildDelete,g=>{gateway.purge(g.id);dispatcher.purge(g.id);reports.purge(g.id);run(async()=>{
  const scope={kind:'guild' as const,guildId:g.id};
  if(!await ledger.isDeleted(scope))await ledger.record({scope,deletionId:randomUUID(),requestedAt:new Date()});
  await db.query('UPDATE guilds SET active=false WHERE id=$1',[g.id]);
});});
client.on(Events.GuildMemberRemove,m=>{gateway.purge(m.guild.id,m.id);run(()=>db.query("UPDATE guild_members SET status='left',updated_at=now() WHERE guild_id=$1 AND user_id=$2",[m.guild.id,m.id]));});
client.on(Events.GuildMemberAdd,m=>{if(m.user.bot||!c.DISCORD_GUILD_MEMBERS_ENABLED||(c.DISCORD_TEST_GUILD_ID&&m.guild.id!==c.DISCORD_TEST_GUILD_ID))return;run(async()=>{
  const guildId=m.guild.id,userId=m.id;
  const cfg=await db.query("SELECT 1 FROM engagement_settings WHERE guild_id=$1 AND module='welcome' AND enabled",[guildId]);
  if(!cfg.rowCount)return;
  await db.upsertMember({guildId,userId,roleIds:[...m.roles.cache.keys()],status:'active'});
  await community.welcome({guildId,userId,eventId:'join:'+userId+':'+(m.joinedTimestamp??0)});
});});
client.on(Events.InteractionCreate,i=>{if(!c.DISCORD_TEST_GUILD_ID||i.guildId===c.DISCORD_TEST_GUILD_ID)run(()=>dispatcher.handle(i));});
client.on(Events.MessageCreate,m=>{if(c.DISCORD_MESSAGE_CONTENT_ENABLED&&(!c.DISCORD_TEST_GUILD_ID||m.guildId===c.DISCORD_TEST_GUILD_ID))run(()=>gateway.message(m));});
client.on(Events.MessageUpdate,(_old,m)=>{if(m.guildId)run(()=>gateway.invalidate(m.guildId!,m.channelId,m.id,m.partial?undefined:messageRevision(m)));});
client.on(Events.MessageDelete,m=>{if(m.guildId)run(()=>gateway.invalidate(m.guildId!,m.channelId,m.id));});
client.on(Events.MessageBulkDelete,messages=>{for(const m of messages.values())if(m.guildId)run(()=>gateway.invalidate(m.guildId!,m.channelId,m.id));});
client.on(Events.Error,()=>logger.warn('Discord gateway error'));
const actionWorker=c.DISCORD_LIVE_ENABLED?startQueueConsumer('discord-actions',c.REDIS_URL!,admission,async(job)=>{
  if(!client.isReady()||purging)throw new Error('Discord gateway unavailable');
  if(job.kind!=='discord.action')throw new Error('Invalid action reference');
  const binding={guildId:job.guildId,actionId:job.actionId};
  active++;try{if(!await executor.processOne(binding))await engagement.processOne(binding);}finally{active--;}
},()=>logger.warn('Discord action queue error')):null;
async function initialize(){
  if(initialized)return;
  await db.query('SELECT 1');await redis.ping();
  try{
    if(c.DISCORD_LIVE_ENABLED&&c.ROLE_BROKER_SECRET&&!roleBroker){roleBroker=createRoleBrokerServer(redis,c.ROLE_BROKER_SECRET,roles);await roleBroker.ready;}
    if(c.BOT_WORKER_SECRET&&!aiBridge){
      aiBridge=createAiBridgeServer(redis,c.BOT_WORKER_SECRET,{
        describe:b=>gateway.describe(b),authorize:b=>gateway.authorize(b),load:b=>gateway.load(b),finish:(b,reply)=>gateway.finish(b,reply),purgeBot,
        authorizeReport:r=>reports.authorizeReport(r),loadReport:r=>reports.loadReport(r),deliverReport:(r,reply)=>reports.deliverReport(r,reply)
      });await aiBridge.ready;
    }
    initialized=true;
  }catch(e){roleBroker?.close();aiBridge?.close();roleBroker=null;aiBridge=null;throw e;}
}
async function cycle(){
  await initialize();
  if(c.DISCORD_LIVE_ENABLED&&!loginStarted){
    loginStarted=true;
    try{await client.login(c.DISCORD_BOT_TOKEN);}catch(e){loginStarted=false;throw e;}
  }
  if(c.DISCORD_LIVE_ENABLED&&client.isReady()){
    await gateway.tick();await reports.tick();
    for(let i=0;i<5;i++)if(!await executor.processOne()&&!await engagement.processOne())break;
  }
  lastCycle=Date.now();
}
function runCycle(){if(stopped||busy||purging)return;busy=true;void cycle().catch(()=>{lastCycle=0;logger.warn('Bot cycle unavailable');}).finally(()=>{busy=false;});}
let checking=false;
async function health(){
  if(stopped||checking)return;checking=true;
  try{
    const [database,cache]=await Promise.allSettled([db.query('SELECT 1'),redis.ping()]);
    if(cache.status!=='fulfilled')return;
    if(database.status==='fulfilled')privacyPending=Number((await db.query<{count:string}>('SELECT count(*) FROM deletion_ledger WHERE completed_at IS NULL')).rows[0]?.count??0);
    await publishRuntimeHealth(redis,{service:'bot',release:c.RELEASE_VERSION,discordEnabled:c.DISCORD_LIVE_ENABLED,aiEnabled:c.AI_ENABLED,
      database:database.status==='fulfilled',redis:cache.value==='PONG',processing:initialized&&Date.now()-lastCycle<15000&&(!c.DISCORD_LIVE_ENABLED||client.isReady()),
      bridgeReady:!!aiBridge&&(!c.DISCORD_LIVE_ENABLED||!!roleBroker),privacyPending});
  }catch{/* TTL expires when health cannot be written. */}finally{checking=false;}
}
const timer=setInterval(runCycle,2000),healthTimer=setInterval(()=>{void health();},2000);
async function stop(){
  if(stopped)return;stopped=true;clearInterval(timer);clearInterval(healthTimer);
  await redis.del('rabbit:health:bot').catch(()=>undefined);
  roleBroker?.close();aiBridge?.close();await actionWorker?.close();client.destroy();
  // wait for already-running tasks before closing data connections
  for(let i=0;i<100&&(busy||active>0||checking);i++)await new Promise(resolve=>setTimeout(resolve,100));
  await queue.close();redis.disconnect();await db.close();
}
for(const signal of ['SIGINT','SIGTERM'] as const)process.once(signal,()=>{void stop().catch(()=>{process.exitCode=1;});});
try{
  if(process.argv.includes('--register-test-commands')){
      if(!c.DISCORD_LIVE_ENABLED)throw new Error('Discord live disabled');
      await initialize();
      if(c.APP_ENV==='production'||!c.DISCORD_TEST_GUILD_ID||!c.DISCORD_APPLICATION_ID)throw new Error('Test guild registration requires development configuration');
      const rest=new REST({version:'10'}).setToken(c.DISCORD_BOT_TOKEN!);
      await rest.put(Routes.applicationGuildCommands(c.DISCORD_APPLICATION_ID,c.DISCORD_TEST_GUILD_ID),{body:commands});
      logger.info({commandCount:commands.length},'Test guild commands registered');await stop();
  }else{logger.info({discordEnabled:c.DISCORD_LIVE_ENABLED},'Bot runtime started');runCycle();void health();}
}catch{logger.error('Bot startup failed');await stop();process.exitCode=1;}
