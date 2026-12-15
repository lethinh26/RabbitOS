import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import Redis from 'ioredis';
import { afterAll,beforeAll,describe,expect,it } from 'vitest';
import { Database,migrate } from '@rabbit/database';
import { PostgresAdmissionStore,RedisConcurrencyGate,ProviderAdminStore,PostgresProviderRegistry,type Reservation,type RequestScope } from './index.js';

const url=process.env.TEST_DATABASE_URL,redisUrl=process.env.TEST_REDIS_URL;
const schema='rabbit_ai_test_'+randomUUID().replace(/-/g,'');
const namespace='rabbit:test:ai:'+randomUUID();
const G='100000000000000011',U='200000000000000011',V='200000000000000012';
describe.skipIf(!url||!redisUrl)('AI PG/Redis integration (isolated TEST_DATABASE_URL/TEST_REDIS_URL)',()=>{
  let admin:Pool,db:Database,redis:Redis,created=false;
  const reservation=(id:string,overrides:Partial<Reservation>={}):Reservation=>{
    const now=Date.now();
    return {id,requestId:id,guildId:G,userId:U,providerId:'provider',task:'chat',attempt:0,priceVersion:1,now,deadlineAt:now+20_000,estimatedCost:100,estimatedTokens:100,
      budget:{globalDailyMicroUsd:100_000,guildDailyMicroUsd:100_000,userDailyMicroUsd:100_000,guildDailyRequests:1000,userDailyRequests:1000},urgent:false,concurrency:4,rpm:1000,tpm:100_000,...overrides};
  };
  beforeAll(async()=>{
    const target=new URL(url!),r=new URL(redisUrl!);
    if(!['localhost','127.0.0.1','[::1]','postgres'].includes(target.hostname)||!/^\/[a-zA-Z0-9_]*test[a-zA-Z0-9_]*$/.test(target.pathname)||!['localhost','127.0.0.1','[::1]','redis'].includes(r.hostname))throw new Error('Dedicated local test services required');
    admin=new Pool({connectionString:url,max:1});await admin.query('CREATE SCHEMA "'+schema+'"');created=true;
    db=new Database(new Pool({connectionString:url,max:8,options:'-c search_path='+schema+',public'}));
    await migrate(db);expect(await migrate(db)).toEqual([]);
    await db.upsertGuild({id:G,name:'Synthetic AI fixture'});await db.upsertMember({guildId:G,userId:U});await db.upsertMember({guildId:G,userId:V});
    redis=new Redis(redisUrl!,{maxRetriesPerRequest:1,connectTimeout:3000});await redis.ping();
  });
  afterAll(async()=>{
    if(redis){const keys=await redis.keys(namespace+':*');if(keys.length)await redis.del(...keys);await redis.quit();}
    if(db)await db.close();if(created)await admin.query('DROP SCHEMA "'+schema+'" CASCADE');if(admin)await admin.end();
  });
  it('A-AI-06/12 atomically caps parallel admission, preserves urgent slot and durable duplicate fence',async()=>{
    const store=new PostgresAdmissionStore(db),gate=new RedisConcurrencyGate(redis,namespace);
    const requests=Array.from({length:30},(_,i)=>reservation('job-'+i,{urgent:i===29,task:i===29?'moderation':'chat'}));
    const results=await Promise.allSettled(requests.map(async r=>{await gate.acquire(r);try{await store.reserve(r);return r;}catch(e){await gate.release(r);throw e;}}));
    const accepted=results.flatMap(r=>r.status==='fulfilled'?[r.value]:[]);
    expect(accepted).toHaveLength(4);
    expect(accepted.some(r=>r.urgent)).toBe(true);
    const count=(await db.query<{n:string}>("SELECT count(*) n FROM ai_admissions WHERE status='reserved'")).rows[0]?.n;
    expect(count).toBe('4');
    for(const r of accepted){await store.settle(r,{status:'completed',costMicroUsd:25,usage:{inputTokens:5,outputTokens:5}});await gate.release(r);}
    await expect(store.reserve(accepted[0]!)).rejects.toMatchObject({code:'DUPLICATE'});
    expect((await db.query<{n:string}>('SELECT sum(charged_micro_usd) n FROM ai_admissions')).rows[0]?.n).toBe('100');
  });
  it('A-AI-06 reserves unknown spend on crash and budget remains exhausted after lease expiry',async()=>{
    const store=new PostgresAdmissionStore(db);
    const now=Date.now();
    const r=reservation('crash',{now:now-30_000,deadlineAt:now-10_000,userId:V,estimatedCost:800,budget:{globalDailyMicroUsd:100_000,guildDailyMicroUsd:100_000,userDailyMicroUsd:1000,guildDailyRequests:1000,userDailyRequests:1000}});
    await store.reserve(r);
    await expect(store.reserve(reservation('new',{userId:V,estimatedCost:300,budget:r.budget}))).rejects.toMatchObject({code:'BUDGET'});
    await store.settle(r,{status:'TIMEOUT',costMicroUsd:null,usage:null});
    expect((await db.query<{charged_micro_usd:string}>('SELECT charged_micro_usd FROM ai_admissions WHERE guild_id=$1 AND id=$2',[G,r.id])).rows[0]?.charged_micro_usd).toBe('800');
  });
  it('A-SEC-05/09 provider approval, model/routing versions and credential replacement are fenced',async()=>{
    const keys=new Map([[1,Buffer.alloc(32,9)]]);
    const manager=new ProviderAdminStore(db,keys,1),registry=new PostgresProviderRegistry(db,keys,true);
    const id=await manager.createDraft(G,{name:'Synthetic provider',baseUrl:'https://provider.example/v1',approvedHost:'provider.example',credential:'synthetic-key-fixture'});
    const model=await manager.addModel(G,id,{remoteModelId:'fixture',tier:'BALANCED',capabilities:{jsonSchema:false,jsonMode:true,tools:false,vision:false,embeddings:false},contextLimit:4000,outputLimit:500,inputPriceMicroUsdPerMillion:1,outputPriceMicroUsdPerMillion:2,concurrency:1,rpm:10,tpm:10000,enabled:true});
    await manager.setRoute(G,'chat',1,model,1,true);
    const scope:RequestScope={requestId:'fixture',guildId:G,userId:U,task:'chat',scopes:['synthetic'],tier:'BALANCED',deadlineAt:Date.now()+20000,configVersion:1,policyVersion:1,promptVersion:'1',fallbackEnabled:false,authorize:async()=>true,budget:reservation('fixture').budget};
    expect(await registry.list(scope)).toHaveLength(0);
    expect(JSON.stringify(await manager.list(G))).not.toContain('synthetic-key-fixture');
    await manager.approve(G,id,1,{scopes:['synthetic'],region:'fixture',retentionHours:0,noTraining:true,approvedBy:U,evidenceRef:'synthetic approval'});
    const selected=(await registry.list(scope))[0]!;
    expect(selected.credential).toBe('synthetic-key-fixture');
    expect(await registry.isCurrent(selected,scope)).toBe(true);
    expect(await registry.list({...scope,scopes:['private_chat']})).toHaveLength(0);
    await manager.replaceCredential(G,id,2,'new-synthetic-fixture');
    expect(await registry.isCurrent(selected,scope)).toBe(false);
    expect(await registry.list(scope)).toHaveLength(0);
  });
});
