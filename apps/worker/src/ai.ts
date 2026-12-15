import {createHash} from 'node:crypto';
import {z} from 'zod';
import {acquireDataFence,type Database} from '@rabbit/database';
import {AiError,type AiGateway,type ProviderRegistry,type RequestScope} from '@rabbit/ai-core';
import {ContextBuilder,runChat,CachedModerationService,PgAnalysisCache,ruleSchema,VersionedConfigStore,PgKnowledgeStore,type ContextRef,type ScopedContext,type ReadTool} from '@rabbit/intelligence';
import type {AiBridgeProvider,DiscordAiTask} from '@rabbit/discord';
import type {QueueJob} from '@rabbit/queue';

type SemanticJob=Extract<QueueJob,{kind:'ai.chat'|'ai.moderation'}>;
export class SemanticWorker {
  readonly moderation:CachedModerationService;
  constructor(private readonly db:Database,private readonly bridge:AiBridgeProvider,private readonly gateway:AiGateway,private readonly registry:ProviderRegistry,private readonly budget:number){
    this.moderation=new CachedModerationService(gateway,registry,new PgAnalysisCache(db));
  }
  private async scope(task:DiscordAiTask,signal:AbortSignal){
    const s=await this.db.getGuildSettings(task.guildId);
    if(!s||s.version!==task.configVersion||!s.privacy.noticeVersion||s.channels.excluded.includes(task.channelId))throw new AiError('FORBIDDEN');
    if(task.kind==='chat'?(!s.features.chat||!s.channels.aiChat.includes(task.channelId)):(s.features.moderation==='off'||!s.channels.moderationEnabled.includes(task.channelId)))throw new AiError('DISABLED');
    const row=(await this.db.query<{version:number;rules:unknown}>("SELECT version,rules FROM rule_versions WHERE guild_id=$1 AND status='active'",[task.guildId])).rows[0];
    const rules=row?z.array(ruleSchema).max(100).parse(row.rules):[];
    const b={id:task.id,guildId:task.guildId,revision:task.revision};
    const authorize=async()=>{
      if(signal.aborted||Date.now()>=task.deadlineAt)return false;
      const current=await this.db.getGuildSettings(task.guildId);
      if(!current||current.version!==s.version)return false;
      const p=(await this.db.query<{version:number}>("SELECT version FROM rule_versions WHERE guild_id=$1 AND status='active'",[task.guildId])).rows[0]?.version??0;
      if(p!==(row?.version??0))return false;
      const deleted=await this.db.query("SELECT 1 FROM deletion_ledger WHERE guild_id=$1 AND (scope_kind='guild' OR user_id=ANY($2::text[])) LIMIT 1",[task.guildId,task.refs.map(r=>r.authorId)]);
      return !deleted.rowCount&&await this.bridge.authorize(b);
    };
    const scope:RequestScope={requestId:task.id,guildId:task.guildId,userId:task.userId,task:task.kind,scopes:['public_chat'],tier:task.kind==='chat'?'BALANCED':'FAST',
      deadlineAt:task.deadlineAt,configVersion:s.version,policyVersion:row?.version??0,promptVersion:'rabbit-v1',fallbackEnabled:false,urgent:task.urgent,authorize,
      budget:{globalDailyMicroUsd:this.budget,guildDailyMicroUsd:this.budget,userDailyMicroUsd:Math.min(this.budget,100_000),guildDailyRequests:1000,userDailyRequests:100}};
    return {scope,settings:s,rules};
  }
  private async executeReadTool(task:DiscordAiTask,tool:ReadTool):Promise<string>{
    // Never send personal wallet, warning or report data to the public destination.
    if(tool.name==='get_my_level'||tool.name==='get_my_balance'||tool.name==='get_report_status')return 'Hãy dùng lệnh riêng tư hoặc dashboard để xem thông tin cá nhân.';
    if(tool.name==='lookup_rules'){
      const row=(await this.db.query<{rules:unknown}>("SELECT rules FROM rule_versions WHERE guild_id=$1 AND status='active'",[task.guildId])).rows[0];
      const rules=row?z.array(ruleSchema).parse(row.rules):[];
      return rules.filter(r=>r.enabled&&(!r.channelIds.length||r.channelIds.includes(task.channelId))).map(r=>r.title+': '+r.definition).join('\n').slice(0,1800)||'Chưa có nội quy được công bố.';
    }
    return 'Xem lịch sự kiện tại dashboard Rabbit AI.';
  }
  async process(job:SemanticJob,signal:AbortSignal):Promise<void>{
    if(job.contextRef!==job.requestId)throw new AiError('FORBIDDEN');
    const b={id:job.contextRef,guildId:job.guildId,revision:job.revision},task=await this.bridge.describe(b);
    if(!task||task.id!==job.requestId||task.kind!==(job.kind==='ai.chat'?'chat':'moderation')||task.deadlineAt!==Date.parse(job.deadline))throw new AiError('FORBIDDEN');
    try{
      const {scope,settings,rules}=await this.scope(task,signal);
      if(!await scope.authorize())throw new AiError('FORBIDDEN');
      // Explicit route and approved data class required before loading any Discord content.
      const approved=(await this.registry.list(scope)).filter(p=>p.enabled&&p.guildId===task.guildId&&p.tier===scope.tier&&p.approvalVersion>0&&p.approvedScopes.includes('public_chat'));
      if(!approved.length)throw new AiError('DISABLED');
      const stillApproved=async()=>{for(const p of approved)if(await this.registry.isCurrent(p,scope))return true;return false;};
      if(!await stillApproved())throw new AiError('FORBIDDEN');
      const rows=await this.bridge.load(b);
      // Bind all loaded rows to the exact source IDs and revisions, disallow additional context.
      if(rows.length!==task.refs.length||new Set(rows.map(r=>r.messageId)).size!==rows.length||task.refs.some(ref=>!rows.some(r=>r.messageId===ref.messageId&&r.revision===ref.revision)))throw new AiError('FORBIDDEN');
      const bound=(ref:ContextRef)=>task.refs.some(r=>r.guildId===ref.guildId&&r.channelId===ref.channelId&&r.messageId===ref.messageId&&r.authorId===ref.authorId&&r.revision===ref.revision);
      // Build from one authenticated, freshly revalidated read. Later authorization
      // invokes the bot again for all sources; never reuse ACL decisions across provider calls.
      const ctx:ScopedContext=await new ContextBuilder({
        async canReadAndDisclose(ref,d){return bound(ref)&&d.guildId===task.guildId&&d.channelId===task.channelId&&d.visibility==='public';},
        async load(ref){const r=rows.find(row=>row.messageId===ref.messageId&&row.revision===ref.revision);return bound(ref)&&r?{text:r.text,revision:r.revision}:null;},
        async isCurrent(ref){return bound(ref);}
      }).build({guildId:task.guildId,channelId:task.channelId,userId:task.userId,visibility:'public'},task.refs,{authorizeRequest:async()=>await scope.authorize()&&await stillApproved(),maxBytes:task.kind==='chat'?6000:12000,maxMessages:10});
      if(task.kind==='chat'){
        const configs=new VersionedConfigStore(this.db),persona=await configs.activePersonality(task.guildId,task.channelId);
        const personaVersion=persona?.version??0;
        const personaCurrent=async()=>(await configs.activePersonality(task.guildId,task.channelId))?.version===persona?.version;
        const originalAuthorize=scope.authorize;
        scope.authorize=async()=>await originalAuthorize()&&await personaCurrent();
        scope.promptVersion='rabbit-v1-persona-'+personaVersion;
        // Knowledge is retrieved only if a provider has an explicit knowledge approval
        // in addition to the approved public chat route.
        const knowledge=new PgKnowledgeStore(this.db),audience={guildId:task.guildId,channelId:task.channelId,staffOnly:false,authorize:scope.authorize};
        const kScope={...scope,scopes:['public_chat','knowledge'] as const};
        const knowledgeApproved=(await this.registry.list(kScope)).some(p=>p.enabled&&p.tier===scope.tier&&p.approvedScopes.includes('knowledge'));
        const hits=knowledgeApproved?await knowledge.search(audience,ctx.messages.at(-1)?.text.slice(0,500)??'',3):[];
        const result=await runChat(this.gateway,{scope,context:ctx,turnId:task.id,explicitMemoryRequest:false,locale:persona?.settings.locale??settings.locale,
          personality:persona?.settings,knowledge:hits.map(h=>({title:h.title,text:h.text})),knowledgeAuthorized:()=>knowledge.isCurrent(audience,hits),
          executeReadTool:t=>this.executeReadTool(task,t)});
        if(!await ctx.authorize()||!await stillApproved())throw new AiError('FORBIDDEN');
        if(!await personaCurrent()||hits.length&&!await knowledge.isCurrent(audience,hits))throw new AiError('FORBIDDEN');
        await this.bridge.finish(b,result.output.reply?.slice(0,persona?.settings.maxResponseLength??2000)??null);
      }else{
        const result=await this.moderation.run({scope,context:ctx,targets:task.refs,rules,mode:settings.features.moderation});
        if(!result)return;
        if(!await ctx.authorize()||!await stillApproved())throw new AiError('FORBIDDEN');
        // Persist only bounded verdict metadata. Shadow never creates or changes punishment.
        await this.db.transaction(async client=>{
          await acquireDataFence(client,task.guildId,task.refs.map(r=>r.authorId));
          const current=(await client.query<{version:number}>('SELECT version FROM guild_settings WHERE guild_id=$1 FOR SHARE',[task.guildId])).rows[0];
          if(current?.version!==settings.version)throw new AiError('FORBIDDEN');
          const fingerprint=createHash('sha256').update(JSON.stringify([ctx.fingerprint,scope.policyVersion,result.providerId,result.model,result.approvalVersion])).digest('hex');
          const previous=await client.query("SELECT 1 FROM audit_logs WHERE guild_id=$1 AND request_id=$2 AND action='ai.moderation'",[task.guildId,task.id]);
          if(previous.rowCount)return;
          for(const decision of result.output.decisions){
            const ref=task.refs.find(r=>r.messageId===decision.message_id)!;
            if(settings.features.moderation==='shadow'||decision.verdict==='allowed')continue;
            // Current membership and per-target serialization; merge with a human report's incident rather than double sanction.
            const member=await client.query("SELECT 1 FROM guild_members WHERE guild_id=$1 AND user_id=$2 AND status='active' FOR UPDATE",[task.guildId,ref.authorId]);
            if(!member.rowCount)continue;
            const existing=await client.query("SELECT 1 FROM incident_evidence_digests WHERE guild_id=$1 AND target_user_id=$2 AND digest=encode(sha256(convert_to($3::text||':'||$4::text,'UTF8')),'hex')",[task.guildId,ref.authorId,ref.channelId,ref.messageId]);if(existing.rowCount)continue;
            const row=await client.query<{id:string}>("INSERT INTO moderation_cases(guild_id,target_user_id,origin,status,channel_id,rule_id,rule_version,verdict,severity) VALUES($1,$2,'semantic','pending',$3,$4,$5,$6,$7) RETURNING id",[task.guildId,ref.authorId,ref.channelId,decision.rule_id,scope.policyVersion,decision.verdict,decision.severity]);
            const id=row.rows[0]!.id;
            await client.query('INSERT INTO incident_evidence_keys(guild_id,target_user_id,channel_id,message_id,case_id) VALUES($1,$2,$3,$4,$5)',[task.guildId,ref.authorId,ref.channelId,ref.messageId,id]);
            await client.query('INSERT INTO report_evidence(guild_id,case_id,channel_id,message_id,revision,expires_at) VALUES($1,$2,$3,$4,$5,$6)',[task.guildId,id,ref.channelId,ref.messageId,ref.revision,new Date(Date.now()+settings.privacy.evidenceAfterResolutionDays*86400000)]);
          }
          await client.query("INSERT INTO audit_logs(guild_id,actor_kind,actor_id,action,resource_type,resource_id,request_id,before_after,outcome) VALUES($1,'system','rabbit','ai.moderation','ai.task',$2,$2,$3,'completed')",[task.guildId,task.id,{mode:settings.features.moderation,policyVersion:scope.policyVersion,fingerprint,providerId:result.providerId,approvalVersion:result.approvalVersion,count:result.output.decisions.length}]);
        });
        await this.bridge.finish(b,null);
      }
    }catch(error){
      // No retry after a user-visible send could have happened; terminate the volatile task safely.
      try{await this.bridge.finish(b,null);}catch{/* expires in bot memory */}
      throw error;
    }
  }
}
