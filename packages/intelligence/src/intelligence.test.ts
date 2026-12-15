import { describe,expect,it,vi } from 'vitest';
import { routeMessage,ChatTurnBuffer,ModerationBatcher,ContextBuilder,validateModeration,moderationDisposition,chatResponseSchema,calculateEvaluation,gateEligible,validatePreference,chunkDocument, type ContextRef,type Destination,type Rule,type EvaluationCase,type LocalMessage } from './index.js';
const policy={chatEnabled:true,moderationMode:'shadow' as const,xpEnabled:true,chatChannel:true,moderationChannel:true};
const message=(overrides:Partial<LocalMessage>={}):LocalMessage=>({guildId:'g',channelId:'c',userId:'u',messageId:'m',revision:1,text:'hello everyone',receivedAt:0,...overrides});
describe('A-AI-01/02/03/04/05 local gate and bounded buffers',()=>{
  it('ordinary chat does not call a model, exact own intent stays local and deterministic spam suppresses XP',()=>{
    for(let n=0;n<100;n++) expect(routeMessage(message({messageId:String(n)}),policy)).toMatchObject({chat:'none',moderation:'none',xpEligible:true});
    expect(routeMessage(message({addressed:true,text:'Số dư của tôi'}),policy)).toMatchObject({chat:'local',intent:'balance'});
    expect(routeMessage(message({flood:true}),policy)).toMatchObject({moderation:'deterministic',xpEligible:false});
    expect(routeMessage(message({text:'dm tôi đi'}),policy).moderation).toBe('batch');
    expect(routeMessage(message({credibleSevere:true}),{...policy,moderationMode:'off'}).moderation).toBe('urgent');
    expect(routeMessage(message({excluded:true,addressed:true}),policy).chat).toBe('drop');
  });
  it('coalesces addressed fragments, isolates user/thread, fences stale results and sessions',()=>{
    const b=new ChatTurnBuffer();
    for(let i=0;i<3;i++)expect(b.push(message({messageId:'m'+i,receivedAt:i*1000}),i*1000)).toBe(true);
    b.push(message({userId:'other',messageId:'other',receivedAt:1200}),2000);
    expect(b.flushDue(3000)).toHaveLength(0);
    const turns=b.flushDue(4000);
    expect(turns).toHaveLength(2);
    const turn=turns.find(t=>t.userId==='u')!;
    expect(turn.fragments.map(f=>f.messageId)).toEqual(['m0','m1','m2']);
    expect(b.isCurrent(turn,4001)).toBe(true);
    expect(b.invalidate('g','c','m1',2)).toBe(1);
    expect(b.finish(turn,4002)).toBe(false);
    expect(b.hasActiveSession(message(),4003,turn.conversationId)).toBe(true);
    b.prune(400_000);
    expect(b.hasActiveSession(message(),400_000)).toBe(false);
  });
  it('batches ten targets or 4 seconds; urgent bypasses waiting and threads are independent',()=>{
    const b=new ModerationBatcher();
    for(let i=0;i<8;i++)b.push({...message({messageId:'m'+i}),threadId:'a'},0);
    b.push({...message({messageId:'x'}),threadId:'b'},0);
    expect(b.flushDue(3999)).toHaveLength(0);
    expect(b.flushDue(4000).map(t=>t.targets.length).sort()).toEqual([1,8]);
    expect(b.push({...message({messageId:'urgent'}),urgent:true})?.urgent).toBe(true);
  });
});
describe('A-MOD-06/08 and A-SEC-03 scope and contracts',()=>{
  it('never loads an unauthorized private/cross-guild source and rechecks before send',async()=>{
    const source:ContextRef={guildId:'g',channelId:'c',messageId:'m',authorId:'u',revision:1,scope:'public_chat',required:true};
    const hidden={...source,channelId:'private',messageId:'hidden',scope:'private_chat' as const,linked:true,required:false};
    const foreign={...source,guildId:'other',messageId:'foreign',required:false};
    let allowed=true;
    const port={canReadAndDisclose:vi.fn(async(ref:ContextRef)=>allowed&&ref.channelId==='c'),load:vi.fn(async()=>({text:'email person@example.com',revision:1})),isCurrent:vi.fn(async()=>true)};
    const dest:Destination={guildId:'g',channelId:'c',userId:'u',visibility:'public'};
    const context=await new ContextBuilder(port).build(dest,[source,hidden,foreign],{authorizeRequest:async()=>true});
    expect(port.load).toHaveBeenCalledTimes(1);
    expect(context.messages[0]?.text).not.toContain('person@example.com');
    expect(context.scopes).toEqual(['public_chat']);
    allowed=false;expect(await context.authorize()).toBe(false);
  });
  it('rejects invented rule, unknown evidence, stale targets and extra action keys; no severe auto action',()=>{
    const rule:Rule={id:'rule',title:'No insults',definition:'No personal abuse',enabled:true,channelIds:['c'],exceptions:[],severity:'low',actionPolicyId:'warn',allowedExamples:[],violationExamples:[]};
    const targets=[{messageId:'m',revision:1,channelId:'c'}],evidence=[{id:'m',revision:1}];
    const d={message_id:'m',revision:1,verdict:'violation' as const,category:'personal_insult' as const,severity:'low' as const,rule_id:'rule',evidence_message_ids:['m'],reason:'Targeted abuse',needs_more_context:false};
    expect(validateModeration({decisions:[d]},targets,evidence,[rule]).decisions).toHaveLength(1);
    for(const mutation of [{rule_id:'fake'},{revision:2},{evidence_message_ids:['other']},{severity:'high'},{duration:60}])
      expect(()=>validateModeration({decisions:[{...d,...mutation}]},targets,evidence,[rule])).toThrow();
    const gate={category:'personal_insult',fingerprint:'approved',approved:true,eligible:true};
    expect(moderationDisposition({mode:'shadow',decision:d,gate,fingerprint:'approved',wouldTriggerJail:false})).toBe('shadow');
    expect(moderationDisposition({mode:'guarded_auto',decision:d,gate,fingerprint:'approved',wouldTriggerJail:true})).toBe('staff_review');
    expect(moderationDisposition({mode:'guarded_auto',decision:d,gate,fingerprint:'new',wouldTriggerJail:false})).toBe('staff_review');
    expect(moderationDisposition({mode:'guarded_auto',decision:d,gate,fingerprint:'approved',wouldTriggerJail:false})).toBe('propose_warning');
    expect(chatResponseSchema.safeParse({reply:'done',disposition:'reply',tool:{execute:'ban all'}}).success).toBe(false);
  });
});
describe('A-MEM/A-RAG/A-MOD-09 deterministic validation and gate',()=>{
  it('rejects secrets and unsupported preferences, bounds chunks',()=>{
    expect(validatePreference('alias',' Riri ')).toBe('Riri');
    expect(()=>validatePreference('alias','person@example.com')).toThrow();
    expect(()=>validatePreference('language','arbitrary')).toThrow();
    const chunks=chunkDocument(Array.from({length:500},(_,i)=>'word'+i).join(' '));
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every(c=>Buffer.byteLength(c.text)<1800)).toBe(true);
  });
  it('counts uncertain positives as misses; mock and unapproved shadow cannot activate guarded mode',()=>{
    const cases:EvaluationCase[]=Array.from({length:200},(_,i)=>({caseId:String(i),scenarioFamily:'family-'+i,category:'personal_insult',source:'synthetic',partition:'holdout',expected:i<100?'violation':'allowed',actual:i<100?'violation':'allowed',valid:true,latencyMs:10,costMicroUsd:1}));
    const metrics=calculateEvaluation(cases,'personal_insult');
    expect(metrics).toMatchObject({positives:100,negatives:100,precision:1,recall:1,validRate:1});
    const evidence={actualProvider:true,zeroLeakage:true,criticalRegressions:0,shadowValidated:true,lowRisk:true};
    expect(gateEligible(metrics,{...evidence,actualProvider:false})).toBe(false);
    expect(gateEligible(metrics,{...evidence,shadowValidated:false})).toBe(false);
    expect(gateEligible(metrics,evidence)).toBe(true);
    const changed=cases.map((c,i)=>i<20?{...c,actual:'uncertain' as const}:c);
    expect(calculateEvaluation(changed,'personal_insult').recall).toBe(.8);
    expect(gateEligible(calculateEvaluation(changed,'personal_insult'),evidence)).toBe(false);
    expect(()=>calculateEvaluation([...cases,{...cases[0]!,caseId:'new',partition:'tune'}],'personal_insult')).toThrow();
  });
});
