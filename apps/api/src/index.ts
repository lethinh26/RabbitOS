import Redis from 'ioredis';
import {loadConfig} from '@rabbit/config';
import {createLogger} from '@rabbit/logger';
import {Database} from '@rabbit/database';
import {AppError} from '@rabbit/contracts';
import {PgSessionStore,PgOAuthStateStore,type RoleBroker} from '@rabbit/security';
import {createRoleBrokerClient} from '@rabbit/discord';
import {readRuntimeHealth} from '@rabbit/queue';
import {createApi} from './app.js';
import {aiRoutes} from './ai-routes.js';

const c=loadConfig('api');
const logger=createLogger('api',c.LOG_LEVEL);
const db=new Database(c.DATABASE_URL);
const redis=new Redis(c.REDIS_URL!,{maxRetriesPerRequest:1,enableOfflineQueue:false,lazyConnect:true,connectTimeout:5000});
redis.on('error',()=>logger.warn({reason:'redis_unavailable'},'Redis connection degraded'));
await redis.connect();
const broker=c.DISCORD_LIVE_ENABLED&&c.ROLE_BROKER_SECRET?createRoleBrokerClient(redis,c.ROLE_BROKER_SECRET):undefined;
const roles:RoleBroker=broker??{async getMembership(){return null;},async listGuilds(){return [];}};
const oauth=c.DISCORD_LIVE_ENABLED&&c.DISCORD_CLIENT_ID&&c.DISCORD_CLIENT_SECRET&&c.DISCORD_OAUTH_REDIRECT_URI?{clientId:c.DISCORD_CLIENT_ID,clientSecret:c.DISCORD_CLIENT_SECRET,redirectUri:c.DISCORD_OAUTH_REDIRECT_URI}:undefined;
const evidenceKey=c.EVIDENCE_MASTER_KEY?{key:Buffer.from(c.EVIDENCE_MASTER_KEY,/^[a-fA-F0-9]{64}$/.test(c.EVIDENCE_MASTER_KEY)?'hex':'base64'),version:c.EVIDENCE_KEY_VERSION}:undefined;
const app=await createApi({
  db,auth:{sessions:new PgSessionStore(db),states:new PgOAuthStateStore(db),roles,origin:new URL(c.APP_BASE_URL).origin,oauth,sessionTtlSeconds:c.SESSION_TTL_SECONDS,csrfSecret:c.SESSION_SECRET},
  ready:async()=>{
    if(await redis.ping()!=='PONG')return false;
    const worker=await readRuntimeHealth(redis,'worker');
    if(!worker?.ready||worker.release!==c.RELEASE_VERSION||worker.aiEnabled!==c.AI_ENABLED)return false;
    if(c.DISCORD_LIVE_ENABLED){const bot=await readRuntimeHealth(redis,'bot');if(!bot?.ready||!bot.discordEnabled||bot.release!==c.RELEASE_VERSION)return false;}
    return true;
  },releaseVersion:c.RELEASE_VERSION,
  evidenceKey,assetMaxBytes:c.ASSET_MAX_BYTES,trustedProxyIp:c.API_TRUSTED_PROXY_IP,
  registerExtra:aiRoutes(db,{masterKey:c.AI_MASTER_KEY,keyVersion:Number(c.AI_KEY_VERSION),ready:async()=>await redis.ping()==='PONG',aiEnabled:c.AI_ENABLED}),
  ...(broker?{
    verifyEvidence:async(actor,targetId,refs)=>{
      for(const ref of refs)if(!await broker.checkEvidence({guildId:actor.guildId,userId:actor.id,targetUserId:targetId,...ref}))throw new AppError('FORBIDDEN','Evidence unavailable or access denied');
    },
    checkHierarchy:async(actor,targetId)=>broker.checkHierarchy({guildId:actor.guildId,userId:actor.id,targetId}),
    checkAssignableRole:(guildId,actorId,roleId)=>broker.checkAssignableRole(guildId,actorId,roleId),
    verifyChannel:async(actor,channelId)=>{if(!await broker.checkChannel(actor.guildId,actor.id,channelId))throw new AppError('FORBIDDEN','Channel unavailable or access denied');},
  }:{}),
  resolveRule:async(actor,ruleId)=>{
    const row=(await db.query<{version:number;rules:unknown}>('SELECT version,rules FROM rule_versions WHERE guild_id=$1 AND status=$2',[actor.guildId,'active'])).rows[0];
    if(!row||!Array.isArray(row.rules)||!row.rules.some(r=>r&&typeof r==='object'&&r.id===ruleId&&r.enabled===true))throw new AppError('CONFLICT','Active rule unavailable');
    return row.version;
  }
});
let closing=false;
async function stop(){if(closing)return;closing=true;await app.close();broker?.close();redis.disconnect();await db.close();}
for(const signal of ['SIGTERM','SIGINT'] as const)process.once(signal,()=>{void stop().catch(()=>{process.exitCode=1;});});
try{await app.listen({host:c.API_HOST,port:c.API_PORT});logger.info({port:c.API_PORT,release:c.RELEASE_VERSION,discordEnabled:c.DISCORD_LIVE_ENABLED},'API listening');}
catch{logger.error({reason:'startup_failed'},'API startup failed');await stop();process.exitCode=1;}
