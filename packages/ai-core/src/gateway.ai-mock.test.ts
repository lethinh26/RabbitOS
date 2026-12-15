import { describe,expect,it,vi } from 'vitest';
import { z } from 'zod';
import { AiGateway,AiError,MemoryAdmissionStore, type ProviderConfig,type ProviderRegistry,type ProviderTransport,type AiRequest } from './index.js';
const schema=z.object({reply:z.string()}).strict();
const provider=(overrides:Partial<ProviderConfig>={}):ProviderConfig=>({
  guildId:'100',id:'p1',model:'synthetic-model',tier:'BALANCED',baseUrl:'https://provider.example/v1',credential:'fixture-only',enabled:true,
  approvalVersion:1,configVersion:1,priceVersion:1,approvedHost:'provider.example',approvedScopes:['synthetic'],
  capabilities:{jsonSchema:false,jsonMode:true,tools:false,vision:false,embeddings:false},
  contextLimit:16000,outputLimit:500,inputPriceMicroUsdPerMillion:1_000_000,outputPriceMicroUsdPerMillion:2_000_000,
  concurrency:4,rpm:1000,tpm:10_000_000,...overrides,
});
const request=(id='request-1',overrides:Partial<AiRequest<{reply:string}>>={}):AiRequest<{reply:string}>=>
  ({requestId:id,guildId:'100',userId:'200',task:'chat',scopes:['synthetic'],tier:'BALANCED',deadlineAt:Date.now()+20_000,
    configVersion:1,policyVersion:1,promptVersion:'chat-v1',fallbackEnabled:false,authorize:async()=>true,
    budget:{globalDailyMicroUsd:100_000,guildDailyMicroUsd:100_000,userDailyMicroUsd:100_000,guildDailyRequests:100,userDailyRequests:100},
    messages:[{role:'user',content:'synthetic example'}],schema,maxOutputTokens:100,...overrides});
const response=(data:unknown={reply:'hello'},usage:unknown={prompt_tokens:10,completion_tokens:5})=>({choices:[{finish_reason:'stop',message:{content:JSON.stringify(data)}}],usage});
function harness(providers:ProviderConfig[],send:ProviderTransport['send'],current:ProviderRegistry['isCurrent']=async()=>true){
  const registry:ProviderRegistry={list:async()=>providers,isCurrent:current,disable:vi.fn(async()=>{})};
  const admission=new MemoryAdmissionStore();
  const gateway=new AiGateway({registry,admission,transport:{send}});
  return {gateway,registry,admission};
}
describe('A-AI-06/07/08/10/11/12 gateway contract',()=>{
  it('reconciles usage; duplicate IDs do not transmit twice',async()=>{
    const send=vi.fn(async(_p,_r)=>response());
    const {gateway,admission}=harness([provider()],send);
    const r=request();
    const result=await gateway.complete(r);
    expect(result).toMatchObject({output:{reply:'hello'},costMicroUsd:20,usageEstimated:false,attempts:1});
    await expect(gateway.complete(r)).rejects.toMatchObject({code:'DUPLICATE'});
    expect(send).toHaveBeenCalledTimes(1);
    expect([...admission.entries.values()][0]?.settlement?.usage).toEqual({inputTokens:10,outputTokens:5});
  });
  it('does not send unapproved or capability-incompatible data, even via fallback',async()=>{
    const send=vi.fn(async()=>response());
    const {gateway}=harness([provider(),provider({id:'other',approvedScopes:['private_chat'],capabilities:{jsonSchema:true,jsonMode:true,tools:false,vision:false,embeddings:false}})],send);
    await expect(gateway.complete(request('x',{scopes:['public_chat'],fallbackEnabled:true}))).rejects.toMatchObject({code:'UNSUPPORTED'});
    await expect(gateway.complete(request('y',{requires:['vision']}))).rejects.toMatchObject({code:'UNSUPPORTED'});
    expect(send).not.toHaveBeenCalled();
  });
  it('checks authorization again before transport and after result; a revoked result cannot escape',async()=>{
    let enabled=true;
    const send=vi.fn(async(_p,r)=>{await r.authorize();enabled=false;return response();}) satisfies ProviderTransport['send'];
    const {gateway,admission}=harness([provider()],send);
    await expect(gateway.complete(request('revoked',{authorize:async()=>enabled}))).rejects.toMatchObject({code:'FORBIDDEN'});
    expect(send).toHaveBeenCalledTimes(1);
    expect([...admission.entries.values()][0]?.settlement?.status).toBe('FORBIDDEN');
  });
  it('retries malformed format once and rejects extra keys; unknown usage is not zero',async()=>{
    let n=0;
    const send=vi.fn(async()=>++n===1?response({reply:'hello',execute:'ban all'}):response({reply:'validated'},null));
    const {gateway,admission}=harness([provider()],send);
    const result=await gateway.complete(request());
    expect(result.output).toEqual({reply:'validated'});
    expect(result.attempts).toBe(2);
    expect(result.usage).toBeNull();
    expect(result.usageEstimated).toBe(true);
    expect(result.costMicroUsd).toBeGreaterThan(0);
    expect([...admission.entries.values()][0]?.settlement?.status).toBe('INVALID_OUTPUT');
  });
  it('bounds attempts across 429/5xx and disables provider on authentication error',async()=>{
    const send=vi.fn(async(p:ProviderConfig)=>{if(p.id==='bad')throw new AiError('PROVIDER_AUTH');throw new AiError('RATE_LIMITED',0);});
    const {gateway,registry,admission}=harness([provider({id:'bad'}),provider({id:'retry'})],send);
    await expect(gateway.complete(request('retry',{fallbackEnabled:true}))).rejects.toMatchObject({code:'RATE_LIMITED'});
    expect(registry.disable).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(3);
    expect(admission.entries.size).toBe(3);
  });
  it('reserves urgent capacity, enforces global cap and rejects insufficient budget',async()=>{
    let active=0,max=0,release!:()=>void;
    const latch=new Promise<void>(resolve=>{release=resolve;});
    const send=vi.fn(async()=>{active++;max=Math.max(max,active);await latch;active--;return response();});
    const {gateway}=harness([provider()],send);
    const jobs=Array.from({length:30},(_,i)=>gateway.complete(request('job-'+i,{task:i===29?'moderation':'chat',urgent:i===29})));
    const settled=Promise.allSettled(jobs);
    await vi.waitFor(()=>expect(send).toHaveBeenCalledTimes(4));
    release();
    const outcomes=await settled;
    expect(max).toBe(4);
    expect(outcomes.filter(x=>x.status==='fulfilled')).toHaveLength(4);
    await expect(gateway.complete(request('budget',{budget:{globalDailyMicroUsd:0,guildDailyMicroUsd:0,userDailyMicroUsd:0,guildDailyRequests:10,userDailyRequests:10}}))).rejects.toMatchObject({code:'BUDGET'});
    expect(send).toHaveBeenCalledTimes(4);
  });
});
