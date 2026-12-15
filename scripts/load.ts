import {randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {Pool} from 'pg';
import {Database,migrate} from '@rabbit/database';
import {CommunityService} from '@rabbit/community';
import {developmentGuildSettings} from '@rabbit/contracts';
import {AiGateway, AiError,PostgresAdmissionStore,RedisConcurrencyGate,type ProviderConfig} from '@rabbit/ai-core';
import {renderRankCard} from '@rabbit/renderer';
import Redis from 'ioredis';
import {z} from 'zod';
const url=process.env.TEST_DATABASE_URL,redisUrl=process.env.TEST_REDIS_URL;
if(process.env.APP_ENV!=='test'||!url||!redisUrl)throw new Error('Explicit test environment required');
const u=new URL(url),r=new URL(redisUrl);
if(!['127.0.0.1','localhost','postgres'].includes(u.hostname)||!/^\/[a-zA-Z0-9_]*test[a-zA-Z0-9_]*$/.test(u.pathname)||!['127.0.0.1','localhost','redis'].includes(r.hostname))throw new Error('Dedicated local test services required');
const schema='rabbit_load_test_'+randomUUID().replace(/-/g,'');
const admin=new Pool({connectionString:url,max:1});let db:Database|undefined,created=false;
const redis=new Redis(redisUrl,{maxRetriesPerRequest:1,connectTimeout:3000}),namespace='rabbit:load:'+randomUUID();
try{
 await admin.query('CREATE SCHEMA "'+schema+'"');created=true;db=new Database(new Pool({connectionString:url,max:8,options:'-c search_path='+schema+',public'}));await migrate(db);
 const guildId='100000000000000001',channelId='300000000000000001';
 await db.upsertGuild({id:guildId,name:'Synthetic load fixture'});
 const cfg=developmentGuildSettings();cfg.features.leveling=true;cfg.channels.xpEnabled=[channelId];await db.updateGuildSettings(guildId,cfg.version,cfg);
 const ids=Array.from({length:30},(_,i)=>String(200000000000000000n+BigInt(i+1)));
 for(const userId of ids)await db.upsertMember({guildId,userId});
 const service=new CommunityService(db,async()=>{});
 const latency:number[]=[];let awarded=0;
 const start=performance.now();
 for(let batch=0;batch<10;batch++){
   await Promise.all(ids.map(async(userId,i)=>{const t=performance.now();const result=await service.awardXp({guildId,userId,channelId,messageId:String(400000000000000000n+BigInt(batch*30+i)),eligible:true});latency.push(performance.now()-t);if(result.awarded)awarded++;}));
 }
 const elapsed=performance.now()-start;latency.sort((a,b)=>a-b);
 const dbAwards=Number((await db.query('SELECT count(*) n FROM xp_transactions WHERE guild_id=$1',[guildId])).rows[0]?.n);
 if(dbAwards!==awarded)throw new Error('XP ledger and results differ');
 console.log(JSON.stringify({provenance:'local synthetic 30 concurrent XP writers, 300 events',requests:latency.length,awarded,ledgerRows:dbAwards,durationMs:Math.round(elapsed),p50Ms:Math.round(latency[Math.ceil(latency.length*.5)-1]!),p95Ms:Math.round(latency[Math.ceil(latency.length*.95)-1]!),rssMiB:Math.round(process.memoryUsage().rss/1048576)},null,2));
 // Mixed workload: actual domain/PG, Redis global semaphore, persisted admission,
 // actual Sharp rendering; the only AI external boundary is synthetic transport.
 const provider:ProviderConfig={guildId,id:'load-fixture',model:'fixture',tier:'BALANCED',baseUrl:'https://provider.example/v1',credential:'fixture-only',enabled:true,approvalVersion:1,configVersion:1,priceVersion:1,approvedHost:'provider.example',approvedScopes:['synthetic'],capabilities:{jsonSchema:false,jsonMode:true,tools:false,vision:false,embeddings:false},contextLimit:16000,outputLimit:500,inputPriceMicroUsdPerMillion:1_000_000,outputPriceMicroUsdPerMillion:2_000_000,concurrency:4,rpm:1000,tpm:1000000};
 let active=0,peak=0,calls=0,peakRss=process.memoryUsage().rss;
 const gateway=new AiGateway({registry:{list:async()=>[provider],isCurrent:async()=>true},admission:new PostgresAdmissionStore(db),concurrency:new RedisConcurrencyGate(redis,namespace),transport:{async send(_p,req){await req.authorize();active++;calls++;peak=Math.max(peak,active);try{await new Promise(resolve=>setTimeout(resolve,750));return {choices:[{finish_reason:'stop',message:{content:'{"reply":"fixture"}'}}],usage:{prompt_tokens:10,completion_tokens:5}};}finally{active--;}}}});
 const mixedStart=performance.now(),cpuStart=process.cpuUsage(),mixedLatency:number[]=[];
 const sample=setInterval(()=>{peakRss=Math.max(peakRss,process.memoryUsage().rss);},100);
 try{
   const burst=Promise.allSettled(ids.map((userId,i)=>gateway.complete({requestId:'mixed-'+i,guildId,userId,task:i===29?'moderation':'chat',urgent:i===29,scopes:['synthetic'],tier:'BALANCED',deadlineAt:Date.now()+20_000,configVersion:1,policyVersion:1,promptVersion:'load',fallbackEnabled:false,authorize:async()=>true,budget:{globalDailyMicroUsd:100_000,guildDailyMicroUsd:100_000,userDailyMicroUsd:100_000,guildDailyRequests:100,userDailyRequests:100},messages:[{role:'user',content:'Synthetic load only'}],schema:z.object({reply:z.string()}).strict(),maxOutputTokens:100})));
   const render=renderRankCard({displayName:'Thỏ kiểm thử',level:1,xp:'50',threshold:'100'});
   const writes=Array.from({length:200},(_,i)=>new Promise<void>((resolve,reject)=>{setTimeout(()=>{const t=performance.now();void service.awardXp({guildId,userId:ids[i%ids.length]!,channelId,messageId:String(500000000000000000n+BigInt(i)),eligible:true}).then(result=>{if(result.awarded)awarded++;mixedLatency.push(performance.now()-t);resolve();},reject);},i*50); }));
   const [outcomes,png]=await Promise.all([burst,render,Promise.all(writes)]);
   const fulfilled=outcomes.filter(x=>x.status==='fulfilled').length,errors=outcomes.flatMap(x=>x.status==='rejected'?[x.reason instanceof AiError?x.reason.code:'unexpected']:[]);
   const ledger=Number((await db.query('SELECT count(*) n FROM xp_transactions WHERE guild_id=$1',[guildId])).rows[0]?.n);
   if(peak>4||fulfilled<1||calls!==fulfilled||errors.some(e=>e!=='BUSY')||ledger!==awarded||!png.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))throw new Error('Mixed workload invariants failed: '+JSON.stringify({peak,fulfilled,calls,errors,ledger,awarded}));
   mixedLatency.sort((a,b)=>a-b);const cpu=process.cpuUsage(cpuStart);
   console.log(JSON.stringify({provenance:'local synthetic mixed workload; no real provider or Discord calls',messages:200,targetMessagesPerSecond:20,simultaneousAiRequests:30,providerCalls:calls,completed:fulfilled,shed:errors.length,maxConcurrentAi:peak,renderedPngBytes:png.length,durationMs:Math.round(performance.now()-mixedStart),xpP95Ms:Math.round(mixedLatency[Math.ceil(mixedLatency.length*.95)-1]!),peakRssMiB:Math.round(peakRss/1048576),processCpuMs:Math.round((cpu.user+cpu.system)/1000),ledgerRows:ledger},null,2));
 }finally{clearInterval(sample);}
}finally{try{const keys=await redis.keys(namespace+':*');if(keys.length)await redis.del(...keys);}finally{redis.disconnect();if(db)await db.close();if(created)await admin.query('DROP SCHEMA "'+schema+'" CASCADE');await admin.end();}}
