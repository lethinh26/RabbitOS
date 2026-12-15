import {AiError,type ProviderRegistry,type RequestScope} from '@rabbit/ai-core';
import type {Database} from '@rabbit/database';
import {reportBridgeRefSchema,type ReportBridgePort,type ReportBridgeRef} from '@rabbit/discord';
import {ContextBuilder,VersionedConfigStore,redactSensitive,type ContextRef,type StructuredJobPort,type StructuredJobRef,type StructuredJobInput,type StructuredJobOutput} from '@rabbit/intelligence';

export class WorkerReportPort implements StructuredJobPort {
  constructor(private readonly db:Database,private readonly bridge:ReportBridgePort,private readonly registry:ProviderRegistry,private readonly budget:number){}
  async authorize(ref:StructuredJobRef){
    const r=reportBridgeRefSchema.safeParse(ref);if(!r.success)return false;
    return r.data.deadlineAt>Date.now()&&await this.bridge.authorizeReport(r.data);
  }
  private async scope(ref:ReportBridgeRef):Promise<RequestScope>{
    const current=await this.db.getGuildSettings(ref.guildId);
    if(!current?.features.reports||!current.privacy.noticeVersion||current.version!==ref.configVersion||!await this.authorize(ref))throw new AiError('FORBIDDEN');
    const policy=(await this.db.query<{version:number}>("SELECT version FROM rule_versions WHERE guild_id=$1 AND status='active'",[ref.guildId])).rows[0]?.version??0;
    if(policy!==ref.policyVersion)throw new AiError('FORBIDDEN');
    // A staff-only case is treated as both case evidence and private content.
    // The report route must explicitly approve both classes before content is read.
    return {requestId:ref.requestId,guildId:ref.guildId,userId:ref.actorId,task:'report',scopes:['case_evidence','private_chat'],tier:'ADVANCED',
      deadlineAt:Math.min(ref.deadlineAt,Date.now()+28_000),configVersion:ref.configVersion,policyVersion:ref.policyVersion,promptVersion:'rabbit-report-v1',
      fallbackEnabled:false,authorize:()=>this.authorize(ref),
      budget:{globalDailyMicroUsd:this.budget,guildDailyMicroUsd:this.budget,userDailyMicroUsd:Math.min(this.budget,100_000),guildDailyRequests:1000,userDailyRequests:100}};
  }
  private async approved(scope:RequestScope){
    const providers=(await this.registry.list(scope)).filter(p=>p.enabled&&p.guildId===scope.guildId&&p.tier===scope.tier&&p.approvalVersion>0&&scope.scopes.every(s=>p.approvedScopes.includes(s)));
    const current=[];
    for(const p of providers)if(await this.registry.isCurrent(p,scope))current.push(p);
    return current;
  }
  async resolve(raw:StructuredJobRef):Promise<StructuredJobInput|null>{
    const parsed=reportBridgeRefSchema.safeParse(raw);if(!parsed.success)return null;const ref=parsed.data;
    const scope=await this.scope(ref),approved=await this.approved(scope);
    if(!approved.length)throw new AiError('DISABLED');
    const authorize=async()=>await scope.authorize()&&(await this.approved(scope)).length>0;
    if(!await authorize())throw new AiError('FORBIDDEN');
    const input=await this.bridge.loadReport(ref);
    if(!input.refs.length||input.refs.some(r=>r.guildId!==ref.guildId||r.authorId!==input.targetId))throw new AiError('FORBIDDEN');
    const bound=(r:ContextRef)=>input.refs.some(x=>x.guildId===r.guildId&&x.channelId===r.channelId&&x.messageId===r.messageId&&x.revision===r.revision&&x.authorId===r.authorId);
    const context=await new ContextBuilder({
      async canReadAndDisclose(r,d){return bound(r)&&d.guildId===ref.guildId&&d.userId===ref.actorId&&d.channelId===input.channelId&&d.visibility==='ephemeral';},
      async load(r){const row=input.rows.find(x=>x.messageId===r.messageId&&x.revision===r.revision);return bound(r)&&row?{text:row.text,revision:row.revision}:null;},
      async isCurrent(r){return bound(r);}
    }).build({guildId:ref.guildId,channelId:input.channelId,userId:ref.actorId,visibility:'ephemeral'},input.refs,{authorizeRequest:authorize,maxBytes:12000,maxMessages:10});
    const active=await new VersionedConfigStore(this.db).activeRules(ref.guildId);
    if((active?.version??0)!==ref.policyVersion||!await authorize())throw new AiError('FORBIDDEN');
    const rules=active?.rules??[];
    return {kind:'report',input:{scope,context,rules,claim:input.claim,missingIds:input.missingIds},
      ...(!input.claim.trim()&&!input.missingIds.length?{priorModeration:{scope,context,rules,targets:input.refs}}:{})};
  }
  async deliver(raw:StructuredJobRef,output:StructuredJobOutput){
    const ref=reportBridgeRefSchema.parse(raw);
    if(output.kind!=='report'&&output.kind!=='prior_analysis')throw new AiError('FORBIDDEN');
    const scope=await this.scope(ref);
    const matched=(await this.approved(scope)).some(p=>p.id===output.result.providerId&&p.model===output.result.model&&p.approvalVersion===output.result.approvalVersion);
    if(!matched||!await this.authorize(ref))throw new AiError('FORBIDDEN');
    const text=output.kind==='report'?[
      'Tóm tắt: '+output.result.output.summary,
      'Chưa chắc chắn: '+output.result.output.uncertainty,
      'Đề xuất: '+output.result.output.recommendation
    ].join('\n'):output.result.output.decisions.map(d=>d.verdict+' · '+d.category+' · '+d.severity).join('\n');
    if(!await this.bridge.deliverReport(ref,redactSensitive(text).slice(0,1800)))throw new AiError('FORBIDDEN');
  }
}
