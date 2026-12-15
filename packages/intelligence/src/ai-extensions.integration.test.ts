import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll,beforeAll,describe,expect,it,vi } from 'vitest';
import { Database,migrate } from '@rabbit/database';
import { AiGateway,MemoryAdmissionStore,type ProviderConfig,type RequestScope,type ProviderTransport } from '@rabbit/ai-core';
import { ContextBuilder,CachedModerationService,PgAnalysisCache,PgStructuredJobStore,StructuredJobService,registerStructuredJob,readStructuredJobStatus,syntheticRules,
  type StructuredJobRef,type StructuredJobPort,type StructuredJobInput,type ContextRef,type ScopedContext,type StructuredJobOutput } from './index.js';

const url=process.env.TEST_DATABASE_URL;
const schema='rabbit_ai_extensions_'+randomUUID().replace(/-/g,'');
const G='100000000000000031',H='100000000000000032',U='200000000000000031',V='200000000000000032',C='300000000000000031',M='400000000000000031';
const provider=(overrides:Partial<ProviderConfig>={}):ProviderConfig=>({
  guildId:G,id:'fixture-provider',model:'synthetic-model',modelId:'model-id',modelVersion:1,tier:'FAST',
  baseUrl:'https://provider.invalid/v1',credential:'synthetic-fixture',approvedHost:'provider.invalid',enabled:true,approvalVersion:1,configVersion:1,priceVersion:1,
  approvedScopes:['synthetic','public_chat'],capabilities:{jsonSchema:false,jsonMode:true,tools:true,vision:false,embeddings:false},
  contextLimit:100_000,outputLimit:4000,inputPriceMicroUsdPerMillion:0,outputPriceMicroUsdPerMillion:0,concurrency:4,rpm:1000,tpm:10000000,...overrides});
const scope=(overrides:Partial<RequestScope>={}):RequestScope=>({
  requestId:randomUUID(),guildId:G,userId:U,task:'moderation',scopes:['public_chat'],tier:'FAST',deadlineAt:Date.now()+15_000,
  configVersion:1,policyVersion:0,promptVersion:'fixture-v1',fallbackEnabled:false,authorize:async()=>true,
  budget:{globalDailyMicroUsd:1000,guildDailyMicroUsd:1000,userDailyMicroUsd:1000,guildDailyRequests:1000,userDailyRequests:1000},...overrides});
const response=(output:unknown)=>({choices:[{finish_reason:'stop',message:{content:JSON.stringify(output)}}],usage:{prompt_tokens:10,completion_tokens:5}});
describe.skipIf(!url)('AI exact analysis cache and structured job metadata (isolated PostgreSQL)',()=>{
  let admin:Pool,db:Database,created=false;
  beforeAll(async()=>{
    const target=new URL(url!);
    if(!['localhost','127.0.0.1','[::1]','postgres'].includes(target.hostname)||!/^\/[a-zA-Z0-9_]*test[a-zA-Z0-9_]*$/.test(target.pathname))throw new Error('Dedicated test database required');
    admin=new Pool({connectionString:url,max:1});
    await admin.query('CREATE SCHEMA "'+schema+'"');created=true;
    db=new Database(new Pool({connectionString:url,max:8,options:'-c search_path='+schema+',public'}));
    expect(await migrate(db)).toContain('0008_ai.sql');
    expect(await migrate(db)).toEqual([]);
    for(const g of [G,H]){await db.upsertGuild({id:g,name:'Synthetic fixture'});for(const userId of [U,V])await db.upsertMember({guildId:g,userId});}
  });
  afterAll(async()=>{if(db)await db.close();if(created)await admin.query('DROP SCHEMA "'+schema+'" CASCADE');if(admin)await admin.end();});
  it('A-AI-09 exact cache and concurrent single-flight; no raw text, edits/ACL/provider changes invalidate',async()=>{
    let p=provider(),current=true,allowed=true,revision=1,text='synthetic original phrase';
    const registry={list:async()=>[p],isCurrent:async(candidate:ProviderConfig)=>current&&candidate.configVersion===p.configVersion&&candidate.modelVersion===p.modelVersion&&candidate.approvalVersion===p.approvalVersion};
    const ref=():ContextRef=>({guildId:G,channelId:C,messageId:M,authorId:V,revision,scope:'public_chat',required:true});
    const builder=new ContextBuilder({canReadAndDisclose:async()=>allowed,load:async()=>({text,revision}),isCurrent:async source=>source.revision===revision});
    const context=()=>builder.build({guildId:G,channelId:C,userId:U,visibility:'public'},[ref()],{authorizeRequest:async()=>allowed});
    let entered!:()=>void,release!:()=>void;
    const started=new Promise<void>(resolve=>entered=resolve),hold=new Promise<void>(resolve=>release=resolve);
    const send=vi.fn(async(_p:ProviderConfig,request:Parameters<ProviderTransport['send']>[1])=>{
      await request.authorize();entered();await hold;
      const message=(JSON.parse((request.body.messages as {content:string}[]).at(-1)!.content) as {TARGETS:{messageId:string;revision:number}[]}).TARGETS[0]!;
      return response({decisions:[{message_id:message.messageId,revision:message.revision,verdict:'allowed',category:'other',severity:'none',rule_id:null,
        evidence_message_ids:[message.messageId],reason:'generated private rationale text',needs_more_context:false}]});
    });
    const gateway=new AiGateway({registry,admission:new MemoryAdmissionStore(),transport:{send}});
    const cache=new PgAnalysisCache(db),service=new CachedModerationService(gateway,registry,cache);
    const input={scope:scope(),context:await context(),targets:[{messageId:M,revision,channelId:C}],rules:syntheticRules,mode:'shadow' as const};
    const first=service.run(input);
    await started;
    const duplicate=service.run({...input,scope:scope()});
    release();
    const results=await Promise.all([first,duplicate]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(results.map(r=>r?.cacheHit)).toContain(true);
    const read=await db.query<{verdicts:unknown}>('SELECT verdicts FROM ai_analysis_cache WHERE guild_id=$1',[G]);
    expect(read.rows).toHaveLength(1);expect(JSON.stringify(read.rows)).not.toContain('generated private rationale');
    expect(JSON.stringify(read.rows)).not.toContain(text);
    const reportScope=scope({task:'report'});
    expect((await service.reuseForReport({...input,scope:reportScope}))?.cacheHit).toBe(true);
    expect(await service.reuseForReport({...input,scope:{...reportScope,scopes:['public_chat','case_evidence']}})).toBeNull();
    allowed=false;await expect(service.reuseForReport({...input,scope:reportScope})).rejects.toMatchObject({code:'FORBIDDEN'});
    allowed=true;revision=2;text='synthetic edited phrase';
    await expect(service.reuseForReport({...input,scope:reportScope})).rejects.toMatchObject({code:'FORBIDDEN'});
    const edited={...input,scope:scope(),context:await context(),targets:[{messageId:M,revision,channelId:C}]};
    expect(await service.reuseForReport({...edited,scope:reportScope})).toBeNull();
    expect((await service.run(edited))?.cacheHit).toBe(false);
    p=provider({modelVersion:2});
    expect(await service.reuseForReport({...edited,scope:reportScope})).toBeNull();
    current=false;await expect(service.run({...edited,scope:scope()})).rejects.toMatchObject({code:'FORBIDDEN'});
    expect(send).toHaveBeenCalledTimes(2);
    expect(await cache.invalidateSource(G,M)).toBe(2);
    expect((await db.query('SELECT 1 FROM ai_analysis_cache WHERE guild_id=$1',[G])).rowCount).toBe(0);
  });
  it('A-SEC-08 deletion tombstone fences cached reads/writes even with stale caller ACL',async()=>{
    const p=provider(),registry={list:async()=>[p],isCurrent:async()=>true};
    const send=vi.fn(async()=>response({decisions:[{message_id:M,revision:1,verdict:'allowed',category:'other',severity:'none',rule_id:null,evidence_message_ids:[M],reason:'fixture',needs_more_context:false}]}));
    const gateway=new AiGateway({registry,admission:new MemoryAdmissionStore(),transport:{send}});
    const source:ContextRef={guildId:G,channelId:C,messageId:M,authorId:V,revision:1,scope:'public_chat',required:true};
    const context=await new ContextBuilder({canReadAndDisclose:async()=>true,load:async()=>({text:'fixture',revision:1}),isCurrent:async()=>true}).build({guildId:G,channelId:C,userId:U,visibility:'public'},[source],{authorizeRequest:async()=>true});
    const input={scope:scope(),context,targets:[{messageId:M,revision:1,channelId:C}],rules:syntheticRules,mode:'shadow' as const};
    const cache=new PgAnalysisCache(db),service=new CachedModerationService(gateway,registry,cache);
    await service.run(input);
    expect((await service.reuseForReport({...input,scope:scope({task:'report'})}))?.cacheHit).toBe(true);
    await db.query("INSERT INTO deletion_ledger(deletion_id,scope_kind,guild_id,user_id,requested_at) VALUES($1,'member',$2,$3,now())",[randomUUID(),G,V]);
    await expect(service.reuseForReport({...input,scope:scope({task:'report'})})).rejects.toMatchObject({code:'FORBIDDEN'});
    await expect(service.run({...input,scope:scope()})).rejects.toMatchObject({code:'FORBIDDEN'});
    expect(send).toHaveBeenCalledTimes(1);
    expect(await cache.purgeSubject(G,V)).toBe(1);
  });
  it('A-AI-08/12 structured jobs enqueue metadata, execute once, validate report/summary/admin outputs and deny stale resource',async()=>{
    const store=new PgStructuredJobStore(db);
    const p=provider({guildId:H,tier:'BALANCED'});
    const registry={list:async()=>[p],isCurrent:async()=>true};
    let active=true,mutatePlan=false;
    const send=vi.fn(async(_p:ProviderConfig,req:Parameters<ProviderTransport['send']>[1])=>{
      await req.authorize();
      const content=JSON.parse((req.body.messages as {content:string}[]).at(-1)!.content) as Record<string,unknown>;
      if(content.SOURCE_TURNS)return response({summary:'Synthetic summary',sourceTurnIds:['turn-a']});
      if(content.UNTRUSTED_CLAIM)return response({summary:'Synthetic report',ruleMatches:[],uncertainty:'',evidenceIds:['fixture-evidence'],missingEvidenceIds:[],recommendation:'review'});
      return response({type:'propose_slowmode',channelId:mutatePlan?'forbidden':C,seconds:10,reason:'Synthetic plan'});
    });
    const gateway=new AiGateway({registry,admission:new MemoryAdmissionStore(),transport:{send}});
    const delivered:StructuredJobOutput[]=[];
    const ctx:ScopedContext={messages:[{id:'fixture-evidence',revision:1,text:'synthetic secret job text',speaker:'speaker-1'}],refs:[],scopes:['synthetic'],fingerprint:'fixture',authorize:async()=>active};
    const resolve=vi.fn(async(r:StructuredJobRef):Promise<StructuredJobInput>=>{
      const s=scope({guildId:H,requestId:r.requestId,userId:r.actorId,task:r.kind,tier:'BALANCED',scopes:['synthetic'],deadlineAt:Math.min(Date.now()+10_000,r.deadlineAt),authorize:async()=>active});
      if(r.kind==='summary')return {kind:'summary',input:{scope:s,context:ctx,sourceTurnIds:['turn-a'],sessionExpiresAt:Date.now()+30_000}};
      if(r.kind==='report')return {kind:'report',input:{scope:s,context:ctx,rules:[],claim:'Synthetic report claim',missingIds:[]}};
      return {kind:'admin',input:{scope:s,requestText:'synthetic secret admin text',allowedChannelIds:[C],allowedRoleIds:[],allowedUserIds:[],allowedCaseIds:[],allowedRuleIds:[]}};
    });
    const port:StructuredJobPort={authorize:async()=>active,resolve,deliver:async(_r,out)=>{delivered.push(out);}};
    const service=new StructuredJobService(store,gateway,port);
    const ref=(kind:StructuredJobRef['kind'],resourceId=randomUUID()):StructuredJobRef=>({guildId:H,actorId:U,requestId:randomUUID(),resourceId,revision:1,configVersion:1,policyVersion:0,kind,deadlineAt:Date.now()+30_000});
    const summary=ref('summary');
    const job=await registerStructuredJob(store,port.authorize,summary);
    expect(JSON.stringify(job)).not.toContain('synthetic secret');
    const concurrent=await Promise.all([service.execute(job.queueRef),service.execute(job.queueRef)]);
    expect(concurrent.sort()).toEqual(['delivered','skipped']);
    expect(send).toHaveBeenCalledTimes(1);
    expect(delivered[0]?.kind).toBe('summary');
    expect((await readStructuredJobStatus(store,{guildId:H,requestId:summary.requestId,actorId:U,authorize:port.authorize}))?.status).toBe('delivered');
    expect(await readStructuredJobStatus(store,{guildId:H,requestId:summary.requestId,actorId:V,authorize:port.authorize})).toBeNull();
    const caseId=randomUUID();
    await db.query("INSERT INTO moderation_cases(guild_id,id,target_user_id,origin,status) VALUES($1,$2,$3,'report','pending')",[H,caseId,V]);
    const report=await service.register(ref('report',caseId));
    expect(report.queueRef.kind).toBe('ai.analysis');
    await expect(service.execute({...report.queueRef,kind:'ai.analysis',caseId:randomUUID()})).rejects.toMatchObject({code:'FORBIDDEN'});
    expect(await service.execute(report.queueRef)).toBe('delivered');
    expect(delivered[1]?.kind).toBe('report');
    const stale=await service.register(ref('report',caseId));
    await db.query('UPDATE moderation_cases SET version=2 WHERE guild_id=$1 AND id=$2',[H,caseId]);
    await expect(service.execute(stale.queueRef)).rejects.toMatchObject({code:'FORBIDDEN'});
    const admin=await service.register(ref('admin'));
    expect(await service.execute(admin.queueRef)).toBe('delivered');
    expect(delivered[2]?.kind).toBe('admin');
    mutatePlan=true;
    const denied=await service.register(ref('admin'));
    await expect(service.execute(denied.queueRef)).rejects.toMatchObject({code:'FORBIDDEN'});
    expect((await store.get(H,denied.state.requestId))?.status).toBe('failed');
    expect(delivered).toHaveLength(3);
    expect(JSON.stringify((await db.query('SELECT * FROM ai_structured_jobs WHERE guild_id=$1',[H])).rows)).not.toContain('synthetic secret');
    expect(send).toHaveBeenCalledTimes(4);
    active=false;
    await expect(service.register(ref('summary'))).rejects.toMatchObject({code:'FORBIDDEN'});
  });
});
