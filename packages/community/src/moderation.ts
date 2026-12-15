import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AppError, snowflakeSchema, uuidSchema, type Actor, type GuildSettings } from '@rabbit/contracts';
import type { PoolClient } from '@rabbit/database';
import { CommunityEconomy } from './economy';
import { decodeCursor, encodeCursor, evidenceRefsSchema, first, keySchema, localDate, parse, reasonSchema, ruleIdSchema, validateLimit, type EvidenceRef, type Queryable } from './core';

const reportCreate=z.object({targetId:snowflakeSchema,reason:reasonSchema,anonymous:z.boolean().optional(),evidenceRefs:evidenceRefsSchema,idempotencyKey:keySchema}).strict();
const reviewInput=z.object({reportId:uuidSchema,action:z.enum(['accept','reject','assign','investigate']),expectedVersion:z.number().int().positive().max(2147483647),ruleId:ruleIdSchema.optional(),reason:reasonSchema,idempotencyKey:keySchema}).strict();
const warnInput=z.object({targetId:snowflakeSchema,ruleId:ruleIdSchema,reason:reasonSchema,evidenceRefs:evidenceRefsSchema,idempotencyKey:keySchema}).strict();
const jailInput=z.object({targetId:snowflakeSchema,durationMinutes:z.number().int().positive().nullable(),reason:reasonSchema,idempotencyKey:keySchema,confirmed:z.boolean().optional(),expectedSettingsVersion:z.number().int().positive().optional(),expectedJailVersion:z.number().int().nonnegative().optional()}).strict();
const terminal=new Set(['accepted','rejected','withdrawn']);
const durationOptions=new Set([5,15,30,60,120,300,720,1440,2880,10080]);
type ReportRow={
  id:string;case_id:string;reporter_user_id:string;accused_user_id:string;reason:string;anonymous:boolean;reporter_staff:boolean;
  status:string;reviewed_by:string|null;resolution_reason:string|null;rule_id:string|null;assigned_to:string|null;coin_awarded:string;warning_id:string|null;
  version:number;created_at:Date;updated_at:Date;resolved_at:Date|null;
};
type WarningRow={id:string;user_id:string;case_id:string;report_id:string|null;rule_id:string;rule_version:number;actor_id:string;reason:string;status:string;created_at:Date;expires_at:Date|null;revoked_at:Date|null};
type JailRow={id:string;guild_id:string;user_id:string;trigger_warning_id:string|null;reason:string;actor_id:string;starts_at:Date;release_due_at:Date|null;manual_hold:boolean;manual_release_due_at:Date|null;status:string;version:number;released_at:Date|null};
type AppealRow={id:string;report_id:string;appellant_user_id:string;reason:string;state:string;reviewer:string|null;outcome_reason:string|null;resolved_at:Date|null;created_at:Date};
type CaseRow={id:string;target_user_id:string;status:string;version:number};
type ReportDto={
  id:string;caseId:string;targetId:string;status:string;anonymous:boolean;reason?:string;reporterId?:string;warningId:string|null;
  coinAwarded:string;version:number;createdAt:string;updatedAt:string;resolvedAt:string|null;externalActionStatus:'pending'|'none';
  resolutionReason?:string;ruleId:string|null;assignedTo?:string|null;evidenceRefs?:EvidenceRef[];
};
const reportView=(r:ReportRow,detail=false,identity=false,staff=false):ReportDto=>({
  id:r.id,caseId:r.case_id,targetId:r.accused_user_id,status:r.status,anonymous:r.anonymous,
  ...(detail?{reason:r.reason}:{}),...(identity?{reporterId:r.reporter_user_id}:{}),
  warningId:r.warning_id,coinAwarded:detail?r.coin_awarded:'0',version:r.version,createdAt:r.created_at.toISOString(),
  updatedAt:r.updated_at.toISOString(),resolvedAt:r.resolved_at?.toISOString()??null,
  externalActionStatus:r.status==='accepted'?'pending':'none',ruleId:r.rule_id,
  ...(detail&&r.resolution_reason?{resolutionReason:r.resolution_reason}:{}),...(staff?{assignedTo:r.assigned_to}:{}),
});
const warningView=(r:WarningRow,staff=false)=>({id:r.id,userId:r.user_id,caseId:r.case_id,reportId:r.report_id,ruleId:r.rule_id,ruleVersion:r.rule_version,reason:r.reason,status:r.status,createdAt:r.created_at.toISOString(),expiresAt:r.expires_at?.toISOString()??null,...(staff?{actorId:r.actor_id}:{}),revokedAt:r.revoked_at?.toISOString()??null});
const jailView=(r:JailRow)=>({id:r.id,userId:r.user_id,status:r.status,startsAt:r.starts_at.toISOString(),releaseDueAt:r.release_due_at?.toISOString()??null,releasedAt:r.released_at?.toISOString()??null,version:r.version});
const appealView=(r:AppealRow)=>({id:r.id,reportId:r.report_id,appellantId:r.appellant_user_id,reason:r.reason,state:r.state,outcomeReason:r.outcome_reason,createdAt:r.created_at.toISOString(),resolvedAt:r.resolved_at?.toISOString()??null});
const pageSchema=z.object({guildId:snowflakeSchema,scope:z.string().max(64),at:z.iso.datetime(),id:uuidSchema});

export class CommunityModeration extends CommunityEconomy {
  private async report(client:Queryable,guildId:string,id:string,lock=false):Promise<ReportRow>{
    return first((await client.query<ReportRow>('SELECT * FROM reports WHERE guild_id=$1 AND id=$2'+(lock?' FOR UPDATE':''),[guildId,id])).rows,'Report unavailable');
  }
  private async case(client:PoolClient,guildId:string,id:string):Promise<CaseRow>{
    return first((await client.query<CaseRow>('SELECT id,target_user_id,status,version FROM moderation_cases WHERE guild_id=$1 AND id=$2 FOR UPDATE',[guildId,id])).rows,'Incident unavailable');
  }
  private async canonicalCase(client:PoolClient,guildId:string,targetId:string,refs:EvidenceRef[],origin:'report'|'manual'):Promise<CaseRow>{
    // Target member has already been locked, serializing incident decisions across all reports and warnings.
    const keys=await client.query<{case_id:string}>("SELECT DISTINCT i.case_id FROM incident_evidence_digests i JOIN unnest($3::text[],$4::text[]) k(channel_id,message_id) ON i.digest=encode(sha256(convert_to(k.channel_id||':'||k.message_id,'UTF8')),'hex') WHERE i.guild_id=$1 AND i.target_user_id=$2",[guildId,targetId,refs.map(r=>r.channelId),refs.map(r=>r.messageId)]);
    if(keys.rows.length>1)throw new AppError('CONFLICT','Evidence spans multiple incidents; staff reconciliation required');
    const id=keys.rows[0]?.case_id??randomUUID();
    if(!keys.rows.length)await client.query('INSERT INTO moderation_cases(guild_id,id,target_user_id,origin,channel_id) VALUES($1,$2,$3,$4,$5)',[guildId,id,targetId,origin,refs[0]?.channelId]);
    for(const ref of refs)await client.query('INSERT INTO incident_evidence_keys(guild_id,target_user_id,channel_id,message_id,case_id) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',[guildId,targetId,ref.channelId,ref.messageId,id]);
    return this.case(client,guildId,id);
  }
  private async addEvidence(client:PoolClient,guildId:string,caseId:string,reportId:string|null,refs:EvidenceRef[],settings:GuildSettings){
    const expiry=new Date(this.clock().getTime()+settings.privacy.evidenceAfterResolutionDays*86400000);
    for(const ref of refs)await client.query('INSERT INTO report_evidence(guild_id,report_id,case_id,message_id,channel_id,revision,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7)',[guildId,reportId,caseId,ref.messageId,ref.channelId,ref.revision,expiry]);
    // Any additional evidence invalidates previous semantic decisions.
    await client.query('UPDATE moderation_cases SET version=version+1 WHERE guild_id=$1 AND id=$2',[guildId,caseId]);
  }
  private async evidence(client:Queryable,guildId:string,caseId:string):Promise<EvidenceRef[]>{
    const rows=await client.query<{channel_id:string;message_id:string;revision:string}>('SELECT DISTINCT ON (channel_id,message_id) channel_id,message_id,revision FROM report_evidence WHERE guild_id=$1 AND case_id=$2 AND evidence_type=\'message\' AND (expires_at IS NULL OR expires_at>$3) ORDER BY channel_id,message_id,revision DESC LIMIT 10',[guildId,caseId,this.clock()]);
    return rows.rows.map(r=>({channelId:r.channel_id,messageId:r.message_id,revision:Number(r.revision)}));
  }
  private async sealEvidenceRetention(client:PoolClient,guildId:string,caseId:string,settings:GuildSettings){
    const now=this.clock(),deadline=new Date(+now+settings.privacy.evidenceAfterResolutionDays*86400000);
    // Do not resurrect expired evidence. Preserve unresolved linked reports or
    // appeals under their existing bounded collection deadline.
    await client.query(`UPDATE report_evidence e SET expires_at=$3 WHERE e.guild_id=$1 AND e.case_id=$2
      AND (e.expires_at IS NULL OR e.expires_at>$4)
      AND NOT EXISTS(SELECT 1 FROM reports r WHERE r.guild_id=e.guild_id AND r.case_id=e.case_id AND r.status IN ('pending','in_review','needs_info'))
      AND NOT EXISTS(SELECT 1 FROM appeals a JOIN reports r ON r.guild_id=a.guild_id AND r.id=a.report_id WHERE r.guild_id=e.guild_id AND r.case_id=e.case_id AND a.state='pending')`,[guildId,caseId,deadline,now]);
  }
  private async publishedRule(client:PoolClient,actor:Actor,ruleId:string,refs:EvidenceRef[],expectedVersion?:number):Promise<number>{
    const row=first((await client.query<{version:number;rules:unknown}>('SELECT version,rules FROM rule_versions WHERE guild_id=$1 AND status=\'active\' FOR SHARE',[actor.guildId])).rows,'No published rule policy');
    if(expectedVersion!==undefined&&expectedVersion!==row.version)throw new AppError('CONFLICT','Rule policy changed during review');
    const list=parse(z.array(z.record(z.string(),z.unknown())),row.rules);
    const rule=list.find(r=>(r.id??r.ruleId??r.rule_id)===ruleId&&r.enabled===true);
    if(!rule)throw new AppError('VALIDATION','Unknown or disabled rule');
    const scope=rule.scope;
    const channelIds=(scope!==null&&typeof scope==='object'&&!Array.isArray(scope)?(scope as Record<string,unknown>).channelIds:rule.channelIds);
    if(Array.isArray(channelIds)&&channelIds.length&&refs.some(ref=>!channelIds.includes(ref.channelId)))throw new AppError('FORBIDDEN','Evidence outside rule scope');
    return row.version;
  }
  async reviewCase(actor:Actor,input:{caseId:string;expectedVersion:number;verdict:'confirm'|'dismiss';ruleId?:string;reason:string;confirmWarning:boolean;idempotencyKey:string}){
    const v=parse(z.object({caseId:uuidSchema,expectedVersion:z.number().int().positive(),verdict:z.enum(['confirm','dismiss']),ruleId:ruleIdSchema.optional(),reason:reasonSchema,confirmWarning:z.boolean(),idempotencyKey:keySchema}).strict(),input);
    if(v.verdict==='dismiss'&&v.confirmWarning)throw new AppError('VALIDATION','Dismissal cannot create a warning');
    if(v.verdict==='confirm'&&!v.ruleId)throw new AppError('VALIDATION','Published rule required');
    await this.permit(actor,'reports.review');
    const snapshot=first((await this.db.query<{id:string;target_user_id:string;origin:string;status:string;version:number;channel_id:string|null}>('SELECT id,target_user_id,origin,status,version,channel_id FROM moderation_cases WHERE guild_id=$1 AND id=$2',[actor.guildId,v.caseId])).rows,'Case unavailable');
    if(!['semantic','deterministic'].includes(snapshot.origin))throw new AppError('CONFLICT','Case requires its original review workflow');
    await this.permit(actor,'reports.review',snapshot.target_user_id);
    if(v.confirmWarning)await this.permit(actor,'warnings.write',snapshot.target_user_id);
    if(actor.id===snapshot.target_user_id)throw new AppError('FORBIDDEN','Reviewer conflict of interest');
    if(!snapshot.channel_id)throw new AppError('FORBIDDEN','Current case channel unavailable');
    await this.permitChannel(actor,snapshot.channel_id);
    let refs:EvidenceRef[]=[],expectedRule:number|undefined;
    if(snapshot.status==='pending'){
      if(snapshot.version!==v.expectedVersion)throw new AppError('CONFLICT','Case changed; refresh before review');
      refs=await this.evidence(this.db,actor.guildId,v.caseId);
      for(const channelId of new Set(refs.map(ref=>ref.channelId)))await this.permitChannel(actor,channelId);
      if(v.verdict==='confirm'){
        if(!refs.length)throw new AppError('CONFLICT','Current evidence unavailable');
        await this.validateEvidence(actor,snapshot.target_user_id,refs);
        if(this.resolveRule)expectedRule=await this.rule(actor,v.ruleId!);
      }
    }
    return this.db.transaction(async client=>{
      const settings=await this.settings(client,actor.guildId);
      const members=await this.members(client,actor.guildId,[actor.id,snapshot.target_user_id]);
      if(actor.kind!=='owner'&&await this.staff(client,actor.guildId,members.get(snapshot.target_user_id)!,settings))throw new AppError('FORBIDDEN','Cases against staff require owner review');
      return this.idempotent(client,actor,v.idempotencyKey,'moderation.case.review',v,async()=>{
        const incident=await this.case(client,actor.guildId,v.caseId);
        if(incident.status!=='pending'||incident.version!==v.expectedVersion||incident.target_user_id!==snapshot.target_user_id)throw new AppError('CONFLICT','Case changed; refresh before review');
        const ruleVersion=v.verdict==='confirm'?await this.publishedRule(client,actor,v.ruleId!,refs,expectedRule):null;
        const status=v.verdict==='confirm'?'confirmed':'dismissed';
        let warningId:string|null=null;
        if(v.confirmWarning){
          warningId=(await this.issueWarning(client,actor,settings,incident,incident.target_user_id,null,v.ruleId!,ruleVersion!,v.reason)).id;
          await client.query('UPDATE moderation_cases SET review_reason=$3 WHERE guild_id=$1 AND id=$2',[actor.guildId,incident.id,v.reason]);
        }else{
          await client.query('UPDATE moderation_cases SET status=$3,rule_id=$4,rule_version=$5,reviewer=$6,verdict=$7,resolved_at=$8,review_reason=$9,version=version+1 WHERE guild_id=$1 AND id=$2',[actor.guildId,incident.id,status,v.verdict==='confirm'?v.ruleId:null,ruleVersion,actor.id,v.verdict==='confirm'?'violation':'no_violation',this.clock(),v.reason]);
        }
        const current=await this.case(client,actor.guildId,incident.id);
        await this.sealEvidenceRetention(client,actor.guildId,incident.id,settings);
        await this.audit(client,actor,'moderation.case.review','case',incident.id,v.idempotencyKey,{status,warningId});
        await this.event(client,actor,v.verdict==='confirm'?'moderation.violation.confirmed':'moderation.case.reviewed',incident.id,{caseId:incident.id,warningId,version:current.version,status});
        return {caseId:incident.id,targetId:incident.target_user_id,status,version:current.version,warningId,ruleId:v.verdict==='confirm'?v.ruleId!:null,ruleVersion};
      });
    });
  }
  async createReport(actor:Actor,input:z.input<typeof reportCreate>):Promise<ReportDto>{
    const v=parse(reportCreate,input);
    await this.permit(actor,'reports.create');
    if(v.targetId===actor.id)throw new AppError('VALIDATION','Self reports are not permitted');
    await this.validateEvidence(actor,v.targetId,v.evidenceRefs);
    return this.db.transaction(async client=>{
      const settings=await this.settings(client,actor.guildId);
      if(!settings.features.reports)throw new AppError('FORBIDDEN','Reporting disabled');
      const members=await this.members(client,actor.guildId,[actor.id,v.targetId]);
      return this.idempotent(client,actor,v.idempotencyKey,'report.create',v,async()=>{
        const now=this.clock();
        const recent=await client.query<{count:string}>('SELECT count(*) FROM reports WHERE guild_id=$1 AND reporter_user_id=$2 AND created_at>$3',[actor.guildId,actor.id,new Date(now.getTime()-600000)]);
        if(Number(recent.rows[0]?.count??0)>=settings.reports.maxPer10min)throw new AppError('RATE_LIMITED','Report submission limit exceeded',600);
        const incident=await this.canonicalCase(client,actor.guildId,v.targetId,v.evidenceRefs,'report');
        const reporterStaff=actor.kind!=='member'||await this.staff(client,actor.guildId,members.get(actor.id)!,settings);
        const row=first((await client.query<ReportRow>('INSERT INTO reports(guild_id,reporter_user_id,accused_user_id,case_id,reason,anonymous,reporter_staff,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8) RETURNING *',[actor.guildId,actor.id,v.targetId,incident.id,v.reason,v.anonymous??settings.reports.anonymousDefault,reporterStaff,now])).rows);
        await this.addEvidence(client,actor.guildId,incident.id,row.id,v.evidenceRefs,settings);
        await this.audit(client,actor,'report.create','report',row.id,v.idempotencyKey,{caseId:incident.id});
        await this.event(client,actor,'report.created',row.id,{reportId:row.id,caseId:incident.id,version:row.version});
        // No evidence, reporter identity or private reason in the durable response cache.
        return reportView(row);
      });
    });
  }
  async getReport(actor:Actor,reportId:string):Promise<ReportDto>{
    parse(uuidSchema,reportId);
    await this.permit(actor,'reports.create');
    const row=await this.report(this.db,actor.guildId,reportId);
    const staff=await this.hasPermission(actor,'reports.read');
    const own=row.reporter_user_id===actor.id;
    if(!staff&&!own&&!(row.accused_user_id===actor.id&&terminal.has(row.status)))throw new AppError('NOT_FOUND','Report unavailable');
    const identity=own||(staff&&await this.hasPermission(actor,'reports.identity'));
    const dto=reportView(row,staff||own,identity,staff);
    if(staff&&await this.hasPermission(actor,'evidence.read')){
      const refs=await this.evidence(this.db,actor.guildId,row.case_id);
      if(refs.length){await this.validateEvidence(actor,row.accused_user_id,refs);dto.evidenceRefs=refs;}
    }
    return dto;
  }
  async listReports(actor:Actor,limit=25,cursor?:string):Promise<{items:ReportDto[];nextCursor:string|null}>{
    await this.permit(actor,'reports.create');
    const staff=await this.hasPermission(actor,'reports.read'),identity=staff&&await this.hasPermission(actor,'reports.identity');
    const size=validateLimit(limit),scope=staff?'staff':actor.id;
    const c=decodeCursor(pageSchema,cursor);
    if(c&&(c.guildId!==actor.guildId||c.scope!==scope))throw new AppError('VALIDATION','Cursor scope mismatch');
    const rows=await this.db.query<ReportRow>('SELECT * FROM reports WHERE guild_id=$1 AND ($2::boolean OR reporter_user_id=$3 OR (accused_user_id=$3 AND status IN (\'accepted\',\'rejected\',\'withdrawn\'))) AND ($4::timestamptz IS NULL OR (created_at,id)<($4,$5::uuid)) ORDER BY created_at DESC,id DESC LIMIT $6',[actor.guildId,staff,actor.id,c?.at??null,c?.id??null,size+1]);
    const page=rows.rows.slice(0,size),last=page.at(-1);
    return {items:page.map(r=>reportView(r,staff||r.reporter_user_id===actor.id,identity||r.reporter_user_id===actor.id,staff)),nextCursor:rows.rows.length>size&&last?encodeCursor({guildId:actor.guildId,scope,at:last.created_at.toISOString(),id:last.id}):null};
  }
  async reviewReport(actor:Actor,input:z.input<typeof reviewInput>):Promise<ReportDto>{
    const v=parse(reviewInput,input);
    await this.permit(actor,'reports.review');
    const snapshot=await this.report(this.db,actor.guildId,v.reportId);
    await this.permit(actor,'reports.review',snapshot.accused_user_id);
    if(actor.id===snapshot.reporter_user_id||actor.id===snapshot.accused_user_id)throw new AppError('FORBIDDEN','Reviewer conflict of interest');
    let expectedRule:number|undefined,refs:EvidenceRef[]=[];
    let expectedCaseVersion:number|undefined;
    if(v.action==='accept'&&snapshot.status!=='accepted'){
      if(!v.ruleId)throw new AppError('VALIDATION','Published rule is required');
      const c=first((await this.db.query<{version:number}>('SELECT version FROM moderation_cases WHERE guild_id=$1 AND id=$2',[actor.guildId,snapshot.case_id])).rows);
      expectedCaseVersion=c.version;
      refs=await this.evidence(this.db,actor.guildId,snapshot.case_id);
      if(!refs.length)throw new AppError('CONFLICT','Current evidence unavailable');
      await this.validateEvidence(actor,snapshot.accused_user_id,refs);
      if(this.resolveRule)expectedRule=await this.rule(actor,v.ruleId);
    }
    return this.db.transaction(async client=>{
      const settings=await this.settings(client,actor.guildId);
      if(!settings.features.reports)throw new AppError('FORBIDDEN','Reporting disabled');
      const members=await this.members(client,actor.guildId,[actor.id,snapshot.reporter_user_id,snapshot.accused_user_id],true);
      if(members.get(actor.id)?.status!=='active'||members.get(snapshot.accused_user_id)?.status!=='active')throw new AppError('FORBIDDEN','Current membership unavailable');
      if(actor.kind!=='owner'&&await this.staff(client,actor.guildId,members.get(snapshot.accused_user_id)!,settings))throw new AppError('FORBIDDEN','Reports against staff require owner review');
      return this.idempotent(client,actor,v.idempotencyKey,`report.${v.action}`,v,async()=>{
        const row=await this.report(client,actor.guildId,v.reportId,true);
        if((v.action==='accept'&&row.status==='accepted')||(v.action==='reject'&&row.status==='rejected'))return {...reportView(row),coinAwarded:row.coin_awarded};
        if(terminal.has(row.status)||row.version!==v.expectedVersion)throw new AppError('CONFLICT','Report changed; refresh before review');
        const now=this.clock();
        if(v.action==='assign'||v.action==='investigate'){
          const status=v.action==='assign'?'in_review':'needs_info';
          const updated=first((await client.query<ReportRow>('UPDATE reports SET status=$3,assigned_to=$4,version=version+1,updated_at=$5 WHERE guild_id=$1 AND id=$2 RETURNING *',[actor.guildId,row.id,status,actor.id,now])).rows);
          await this.audit(client,actor,`report.${v.action}`,'report',row.id,v.idempotencyKey,{status});
          await this.event(client,actor,'report.created',row.id,{reportId:row.id,caseId:row.case_id,version:updated.version});
          return reportView(updated);
        }
        if(v.action==='reject'){
          const updated=first((await client.query<ReportRow>('UPDATE reports SET status=\'rejected\',reviewed_by=$3,resolution_reason=$4,resolved_at=$5,updated_at=$5,version=version+1 WHERE guild_id=$1 AND id=$2 RETURNING *',[actor.guildId,row.id,actor.id,v.reason,now])).rows);
          await this.audit(client,actor,'report.reject','report',row.id,v.idempotencyKey);
          await this.sealEvidenceRetention(client,actor.guildId,row.case_id,settings);
          await this.event(client,actor,'report.rejected',row.id,{reportId:row.id,caseId:row.case_id,version:updated.version});
          return reportView(updated);
        }
        if(!v.ruleId||row.status==='needs_info')throw new AppError('CONFLICT','Report must return to review with a published rule');
        const incident=await this.case(client,actor.guildId,row.case_id);
        if(incident.version!==expectedCaseVersion)throw new AppError('CONFLICT','Incident evidence changed; refresh before review');
        const version=await this.publishedRule(client,actor,v.ruleId,refs,expectedRule);
        const existing=(await client.query<WarningRow>('SELECT * FROM warnings WHERE guild_id=$1 AND case_id=$2',[actor.guildId,row.case_id])).rows[0];
        if(existing?.status==='revoked'||incident.status==='overturned')throw new AppError('CONFLICT','Incident has been overturned');
        let warning=existing;
        if(!warning)warning=await this.issueWarning(client,actor,settings,incident,row.accused_user_id,row.id,v.ruleId,version,v.reason);
        let coinAwarded='0';
        const reporter=members.get(row.reporter_user_id)!;
        const staffReporter=row.reporter_staff||await this.staff(client,actor.guildId,reporter,settings);
        if(!existing&&!staffReporter&&reporter.status==='active'&&settings.reports.rewardCoin>0&&settings.reports.rewardDailyCap>0){
          const day=localDate(now,settings.timezone);
          const counts=await client.query<{count:string}>('SELECT count(*) FROM report_reward_claims WHERE guild_id=$1 AND reporter_user_id=$2 AND local_day=$3',[actor.guildId,row.reporter_user_id,day]);
          if(Number(counts.rows[0]?.count??0)<settings.reports.rewardDailyCap){
            await this.wallet(client,actor.guildId,row.reporter_user_id);
            const reward=BigInt(settings.reports.rewardCoin);
            const claim=await client.query('INSERT INTO report_reward_claims(guild_id,report_id,case_id,reporter_user_id,local_day,amount) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING amount',[actor.guildId,row.id,row.case_id,row.reporter_user_id,day,reward.toString()]);
            if(claim.rowCount){
              await this.credit(client,actor,row.reporter_user_id,reward,'accepted report','report',row.id,`report:${row.case_id}`);
              coinAwarded=reward.toString();
            }
          }
        }
        const updated=first((await client.query<ReportRow>('UPDATE reports SET status=\'accepted\',reviewed_by=$3,resolution_reason=$4,rule_id=$5,warning_id=$6,coin_awarded=$7,resolved_at=$8,updated_at=$8,version=version+1 WHERE guild_id=$1 AND id=$2 RETURNING *',[actor.guildId,row.id,actor.id,v.reason,v.ruleId,warning.id,coinAwarded,now])).rows);
        await this.sealEvidenceRetention(client,actor.guildId,row.case_id,settings);
        await this.audit(client,actor,'report.accept','report',row.id,v.idempotencyKey,{warningId:warning.id,coinAwarded});
        await this.event(client,actor,'report.accepted',row.id,{reportId:row.id,caseId:row.case_id,warningId:warning.id,version:updated.version});
        return {...reportView(updated),coinAwarded};
      });
    });
  }
  async withdrawReport(actor:Actor,input:{reportId:string;expectedVersion:number;idempotencyKey:string}):Promise<ReportDto>{
    const v=parse(z.object({reportId:uuidSchema,expectedVersion:z.number().int().positive(),idempotencyKey:keySchema}).strict(),input);
    await this.permit(actor,'reports.create');
    const snapshot=await this.report(this.db,actor.guildId,v.reportId);
    if(snapshot.reporter_user_id!==actor.id)throw new AppError('NOT_FOUND','Report unavailable');
    return this.db.transaction(async client=>{
      const settings=await this.settings(client,actor.guildId);
      const members=await this.members(client,actor.guildId,[actor.id,snapshot.accused_user_id],true);
      if(members.get(actor.id)?.status!=='active')throw new AppError('FORBIDDEN','Current membership unavailable');
      return this.idempotent(client,actor,v.idempotencyKey,'report.withdraw',v,async()=>{
        const r=await this.report(client,actor.guildId,v.reportId,true);
        if(r.reporter_user_id!==actor.id)throw new AppError('NOT_FOUND','Report unavailable');
        if(r.status==='withdrawn')return reportView(r);
        if(terminal.has(r.status)||r.version!==v.expectedVersion)throw new AppError('CONFLICT','Report changed');
        const updated=first((await client.query<ReportRow>('UPDATE reports SET status=\'withdrawn\',resolved_at=$3,updated_at=$3,version=version+1 WHERE guild_id=$1 AND id=$2 RETURNING *',[actor.guildId,r.id,this.clock()])).rows);
        await this.sealEvidenceRetention(client,actor.guildId,r.case_id,settings);
        await this.audit(client,actor,'report.withdraw','report',r.id,v.idempotencyKey);
        await this.event(client,actor,'report.withdrawn',r.id,{reportId:r.id,version:updated.version});
        return reportView(updated);
      });
    });
  }
  private async issueWarning(client:PoolClient,actor:Actor,settings:GuildSettings,incident:CaseRow,targetId:string,reportId:string|null,ruleId:string,ruleVersion:number,reason:string):Promise<WarningRow>{
    const existing=(await client.query<WarningRow>('SELECT * FROM warnings WHERE guild_id=$1 AND case_id=$2',[actor.guildId,incident.id])).rows[0];
    if(existing)return existing;
    const now=this.clock(),expires=settings.warnings.expiryDays===null?null:new Date(now.getTime()+settings.warnings.expiryDays*86400000);
    const warning=first((await client.query<WarningRow>('INSERT INTO warnings(guild_id,user_id,case_id,report_id,source_key,rule_id,rule_version,actor_id,reason,expires_at,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *',[actor.guildId,targetId,incident.id,reportId,`case:${incident.id}`,ruleId,ruleVersion,actor.id,reason,expires,now])).rows);
    await client.query('UPDATE moderation_cases SET status=\'confirmed\',rule_id=$3,rule_version=$4,reviewer=$5,verdict=\'violation\',resolved_at=$6,version=version+1 WHERE guild_id=$1 AND id=$2',[actor.guildId,incident.id,ruleId,ruleVersion,actor.id,now]);
    await this.event(client,actor,'moderation.warning.created',warning.id,{warningId:warning.id,userId:targetId,caseId:incident.id});
    const count=Number(first((await client.query<{count:string}>('SELECT count(*) FROM warnings WHERE guild_id=$1 AND user_id=$2 AND status=\'active\' AND (expires_at IS NULL OR expires_at>$3)',[actor.guildId,targetId,now])).rows).count);
    if(count>0&&count%settings.warnings.jailEvery===0){
      // A threshold can only be used once per member. A revoke/re-cross cannot double punish.
      const milestone=await client.query('INSERT INTO warning_milestones(guild_id,user_id,active_count,warning_id) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING warning_id',[actor.guildId,targetId,count,warning.id]);
      if(milestone.rowCount)await this.applyJail(client,actor,targetId,count,`Warning milestone ${count}`,warning.id);
    }
    return warning;
  }
  async warn(actor:Actor,input:z.input<typeof warnInput>){
    const v=parse(warnInput,input);
    await this.permit(actor,'warnings.write',v.targetId);
    if(actor.id===v.targetId)throw new AppError('FORBIDDEN','Cannot warn oneself');
    await this.validateEvidence(actor,v.targetId,v.evidenceRefs);
    const expected=this.resolveRule?await this.rule(actor,v.ruleId):undefined;
    return this.db.transaction(async client=>{
      const settings=await this.settings(client,actor.guildId);
      await this.members(client,actor.guildId,[actor.id,v.targetId]);
      return this.idempotent(client,actor,v.idempotencyKey,'warning.create',v,async()=>{
        const incident=await this.canonicalCase(client,actor.guildId,v.targetId,v.evidenceRefs,'manual');
        const version=await this.publishedRule(client,actor,v.ruleId,v.evidenceRefs,expected);
        if(incident.status==='overturned')throw new AppError('CONFLICT','Incident has been overturned');
        await this.addEvidence(client,actor.guildId,incident.id,null,v.evidenceRefs,settings);
        const row=await this.issueWarning(client,actor,settings,incident,v.targetId,null,v.ruleId,version,v.reason);
        await this.sealEvidenceRetention(client,actor.guildId,incident.id,settings);
        await this.audit(client,actor,'warning.create','warning',row.id,v.idempotencyKey,{caseId:incident.id});
        return warningView(row,true);
      });
    });
  }
  async listWarnings(actor:Actor,targetUserId=actor.id,limit=25,cursor?:string){
    const staff=targetUserId!==actor.id;
    await this.permit(actor,staff?'warnings.read':'guild.read',targetUserId);
    const size=validateLimit(limit);
    const c=decodeCursor(pageSchema,cursor);
    if(c&&(c.guildId!==actor.guildId||c.scope!==targetUserId))throw new AppError('VALIDATION','Cursor scope mismatch');
    const rows=await this.db.query<WarningRow>('SELECT *,CASE WHEN status=\'active\' AND expires_at<=$6 THEN \'expired\' ELSE status END AS status FROM warnings WHERE guild_id=$1 AND user_id=$2 AND ($3::timestamptz IS NULL OR (created_at,id)<($3,$4::uuid)) ORDER BY created_at DESC,id DESC LIMIT $5',[actor.guildId,targetUserId,c?.at??null,c?.id??null,size+1,this.clock()]);
    const page=rows.rows.slice(0,size),last=page.at(-1);
    return {items:page.map(r=>warningView(r,staff)),nextCursor:rows.rows.length>size&&last?encodeCursor({guildId:actor.guildId,scope:targetUserId,at:last.created_at.toISOString(),id:last.id}):null};
  }
  private async revoke(client:PoolClient,actor:Actor,warning:WarningRow,reason:string):Promise<WarningRow>{
    if(warning.status==='revoked')return warning;
    const updated=first((await client.query<WarningRow>('UPDATE warnings SET status=\'revoked\',revoked_at=$3,revoked_by=$4,revoke_reason=$5 WHERE guild_id=$1 AND id=$2 RETURNING *',[actor.guildId,warning.id,this.clock(),actor.id,reason])).rows);
    await this.event(client,actor,'moderation.warning.revoked',warning.id,{warningId:warning.id,userId:warning.user_id,caseId:warning.case_id});
    await this.reconcileWarningJail(client,actor,warning);
    return updated;
  }
  private async reconcileWarningJail(client:PoolClient,actor:Actor,warning:WarningRow){
    const active=(await client.query<JailRow>('SELECT j.* FROM jail_records j JOIN jail_triggers t ON j.guild_id=t.guild_id AND j.id=t.jail_id WHERE t.guild_id=$1 AND t.warning_id=$2 AND j.status<>\'released\' FOR UPDATE OF j',[actor.guildId,warning.id])).rows[0];
    if(active&&!active.manual_hold){
      const remaining=(await client.query<{due:Date|null}>('SELECT max(t.release_due_at) AS due FROM jail_triggers t JOIN warnings w ON w.guild_id=t.guild_id AND w.id=t.warning_id WHERE t.guild_id=$1 AND t.jail_id=$2 AND w.status=\'active\' AND (w.expires_at IS NULL OR w.expires_at>$3)',[actor.guildId,active.id,this.clock()])).rows[0]?.due??null;
      if(!remaining||remaining<=this.clock())await this.markRelease(client,actor,active,false);
      else await client.query('UPDATE jail_records SET release_due_at=$3,version=version+1,updated_at=$4 WHERE guild_id=$1 AND id=$2',[actor.guildId,active.id,remaining,this.clock()]);
    }
  }
  async reconcileExpiredWarnings(limit=100):Promise<number>{
    const size=validateLimit(limit),now=this.clock();
    const due=await this.db.query<{guild_id:string;id:string;user_id:string}>(`SELECT w.guild_id,w.id,w.user_id FROM warnings w JOIN guilds g ON g.id=w.guild_id AND g.active
      WHERE w.status='active' AND w.expires_at<=$1 AND NOT EXISTS(SELECT 1 FROM deletion_ledger d WHERE d.guild_id=w.guild_id AND (d.scope_kind='guild' OR d.user_id=w.user_id))
      ORDER BY w.expires_at,w.guild_id,w.id LIMIT $2`,[now,size]);
    let expired=0;
    for(const snapshot of due.rows){
      try{
        const changed=await this.db.transaction(async client=>{
          await this.settings(client,snapshot.guild_id);
          await this.members(client,snapshot.guild_id,[snapshot.user_id],true);
          const result=await client.query<WarningRow>("UPDATE warnings SET status='expired' WHERE guild_id=$1 AND id=$2 AND status='active' AND expires_at<=$3 RETURNING *",[snapshot.guild_id,snapshot.id,now]);
          if(!result.rows.length)return false;
          const row=first(result.rows),actor:Actor={kind:'system',id:row.user_id,guildId:snapshot.guild_id};
          await this.reconcileWarningJail(client,actor,row);
          await this.event(client,actor,'moderation.warning.expired',row.id,{warningId:row.id,caseId:row.case_id,userId:row.user_id});
          await this.audit(client,actor,'warning.expire','warning',row.id,'expire:'+row.id);
          return true;
        });
        if(changed)expired++;
      }catch(e){if(!(e instanceof AppError&&['FORBIDDEN','NOT_FOUND'].includes(e.code)))throw e;}
    }
    return expired;
  }
  async revokeWarning(actor:Actor,input:{warningId:string;reason:string;idempotencyKey:string}){
    const v=parse(z.object({warningId:uuidSchema,reason:reasonSchema,idempotencyKey:keySchema}).strict(),input);
    await this.permit(actor,'warnings.write');
    const snapshot=first((await this.db.query<WarningRow>('SELECT * FROM warnings WHERE guild_id=$1 AND id=$2',[actor.guildId,v.warningId])).rows,'Warning unavailable');
    await this.permit(actor,'warnings.write',snapshot.user_id);
    return this.db.transaction(async client=>{
      await this.settings(client,actor.guildId);
      await this.members(client,actor.guildId,[actor.id,snapshot.user_id]);
      return this.idempotent(client,actor,v.idempotencyKey,'warning.revoke',v,async()=>{
        const row=first((await client.query<WarningRow>('SELECT * FROM warnings WHERE guild_id=$1 AND id=$2 FOR UPDATE',[actor.guildId,v.warningId])).rows);
        const updated=await this.revoke(client,actor,row,v.reason);
        await this.audit(client,actor,'warning.revoke','warning',row.id,v.idempotencyKey);
        return warningView(updated,true);
      });
    });
  }
  private async applyJail(client:PoolClient,actor:Actor,targetId:string,minutes:number|null,reason:string,warningId:string|null):Promise<JailRow>{
    const now=this.clock(),due=minutes===null?null:new Date(now.getTime()+minutes*60000);
    const manual=warningId===null;
    const existing=(await client.query<JailRow>('SELECT * FROM jail_records WHERE guild_id=$1 AND user_id=$2 AND status<>\'released\' FOR UPDATE',[actor.guildId,targetId])).rows[0];
    let row:JailRow;
    if(existing){
      const old=existing.release_due_at;
      const next=old===null||due===null?null:new Date(Math.max(old.getTime(),due.getTime()));
      const manualDue=manual?(existing.manual_hold&&existing.manual_release_due_at===null||due===null?null:new Date(Math.max(existing.manual_release_due_at?.getTime()??0,due.getTime()))):existing.manual_release_due_at;
      row=first((await client.query<JailRow>('UPDATE jail_records SET release_due_at=$3,manual_hold=$4,manual_release_due_at=$5,status=\'requested\',version=version+1,updated_at=$6 WHERE guild_id=$1 AND id=$2 RETURNING *',[actor.guildId,existing.id,next,existing.manual_hold||manual,manualDue,now])).rows);
    }else{
      row=first((await client.query<JailRow>('INSERT INTO jail_records(guild_id,user_id,trigger_warning_id,reason,actor_id,starts_at,release_due_at,manual_hold,manual_release_due_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *',[actor.guildId,targetId,warningId,reason,actor.id,now,due,manual,manual?due:null])).rows);
    }
    if(warningId&&due)await client.query('INSERT INTO jail_triggers(guild_id,jail_id,warning_id,release_due_at) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',[actor.guildId,row.id,warningId,due]);
    const actionId=await this.action(client,actor,'jail.apply',targetId,`jail.apply:${row.id}:${row.version}`,{jailId:row.id});
    await this.event(client,actor,'jail.requested',row.id,{jailId:row.id,userId:targetId,version:row.version,actionId});
    return row;
  }
  async requestJail(actor:Actor,input:z.input<typeof jailInput>){
    const v=parse(jailInput,input);
    await this.permit(actor,'jail.write',v.targetId);
    if(actor.id===v.targetId)throw new AppError('FORBIDDEN','Cannot jail oneself');
    if(v.durationMinutes!==null&&!durationOptions.has(v.durationMinutes))throw new AppError('VALIDATION','Unsupported Jail duration');
    // Indefinite confirmation is only accepted from a trusted adapter after bound plan validation.
    if(v.durationMinutes===null&&(!(actor.kind==='owner'||actor.kind==='admin')||v.confirmed!==true))throw new AppError('FORBIDDEN','Indefinite Jail requires owner/admin confirmation');
    return this.db.transaction(async client=>{
      const settings=await this.settings(client,actor.guildId);
      if(!settings.roles.jail||!settings.roles.member||settings.roles.jail===settings.roles.member)throw new AppError('CONFLICT','Jail roles not configured');
      await this.members(client,actor.guildId,[actor.id,v.targetId]);
      return this.idempotent(client,actor,v.idempotencyKey,'jail.request',v,async()=>{
        if(v.expectedSettingsVersion!==undefined&&v.expectedSettingsVersion!==settings.version)throw new AppError('CONFLICT','Jail policy changed since confirmation');
        if(v.expectedJailVersion!==undefined){
          const current=(await client.query<{version:number}>('SELECT version FROM jail_records WHERE guild_id=$1 AND user_id=$2 AND status<>\'released\' FOR UPDATE',[actor.guildId,v.targetId])).rows[0];
          if((current?.version??0)!==v.expectedJailVersion)throw new AppError('CONFLICT','Jail state changed since confirmation');
        }
        const row=await this.applyJail(client,actor,v.targetId,v.durationMinutes,v.reason,null);
        await this.audit(client,actor,'jail.request','jail',row.id,v.idempotencyKey,{durationMinutes:v.durationMinutes});
        return jailView(row);
      });
    });
  }
  private async markRelease(client:PoolClient,actor:Actor,row:JailRow,scheduled:boolean):Promise<JailRow>{
    if(row.status==='released'||row.status==='release_requested')return row;
    const updated=first((await client.query<JailRow>('UPDATE jail_records SET status=\'release_requested\',version=version+1,updated_at=$3 WHERE guild_id=$1 AND id=$2 RETURNING *',[actor.guildId,row.id,this.clock()])).rows);
    const actionId=await this.action(client,actor,'jail.release',row.user_id,`jail.release:${row.id}:${updated.version}`,{jailId:row.id});
    await this.event(client,actor,scheduled?'jail.release.due':'jail.release.requested',row.id,{jailId:row.id,userId:row.user_id,version:updated.version,actionId});
    return updated;
  }
  async releaseJail(actor:Actor,input:{jailId:string;reason:string;idempotencyKey:string}){
    const v=parse(z.object({jailId:uuidSchema,reason:reasonSchema,idempotencyKey:keySchema}).strict(),input);
    await this.permit(actor,'jail.write');
    const snapshot=first((await this.db.query<JailRow>('SELECT * FROM jail_records WHERE guild_id=$1 AND id=$2',[actor.guildId,v.jailId])).rows,'Jail unavailable');
    await this.permit(actor,'jail.write',snapshot.user_id);
    return this.db.transaction(async client=>{
      await this.settings(client,actor.guildId);
      await this.members(client,actor.guildId,[actor.id,snapshot.user_id]);
      return this.idempotent(client,actor,v.idempotencyKey,'jail.release',v,async()=>{
        const row=first((await client.query<JailRow>('SELECT * FROM jail_records WHERE guild_id=$1 AND id=$2 FOR UPDATE',[actor.guildId,v.jailId])).rows);
        const next=await this.markRelease(client,actor,row,false);
        await this.audit(client,actor,'jail.release','jail',row.id,v.idempotencyKey);
        return jailView(next);
      });
    });
  }
  async reconcileDueJails(limit=100):Promise<number>{
    const size=validateLimit(limit),now=this.clock();
    const due=await this.db.query<JailRow>('SELECT j.* FROM jail_records j JOIN guilds g ON g.id=j.guild_id WHERE g.active AND j.release_due_at<=$1 AND j.status IN (\'requested\',\'applying\',\'active\',\'failed_review\') ORDER BY j.release_due_at,j.id LIMIT $2',[now,size]);
    let count=0;
    for(const snapshot of due.rows)await this.db.transaction(async client=>{
      await this.settings(client,snapshot.guild_id);
      await this.members(client,snapshot.guild_id,[snapshot.user_id],true);
      const row=first((await client.query<JailRow>('SELECT * FROM jail_records WHERE guild_id=$1 AND id=$2 FOR UPDATE',[snapshot.guild_id,snapshot.id])).rows);
      if(!row.release_due_at||row.release_due_at>now||['released','release_requested'].includes(row.status))return;
      await this.markRelease(client,{kind:'system',id:row.user_id,guildId:row.guild_id},row,true);
      count++;
    });
    return count;
  }
  async listJails(actor:Actor,limit=25,cursor?:string){
    const staff=await this.hasPermission(actor,'jail.write');
    await this.permit(actor,'guild.read');
    const size=validateLimit(limit),scope=staff?'staff':actor.id;
    const c=decodeCursor(pageSchema,cursor);
    if(c&&(c.guildId!==actor.guildId||c.scope!==scope))throw new AppError('VALIDATION','Cursor scope mismatch');
    const result=await this.db.query<JailRow&{created_at:Date}>('SELECT * FROM jail_records WHERE guild_id=$1 AND ($2::boolean OR user_id=$3) AND ($4::timestamptz IS NULL OR (created_at,id)<($4,$5::uuid)) ORDER BY created_at DESC,id DESC LIMIT $6',[actor.guildId,staff,actor.id,c?.at??null,c?.id??null,size+1]);
    const page=result.rows.slice(0,size),last=page.at(-1);
    return {items:page.map(jailView),nextCursor:result.rows.length>size&&last?encodeCursor({guildId:actor.guildId,scope,at:last.created_at.toISOString(),id:last.id}):null};
  }
  async createAppeal(actor:Actor,input:{reportId:string;reason:string;idempotencyKey:string}){
    const v=parse(z.object({reportId:uuidSchema,reason:reasonSchema,idempotencyKey:keySchema}).strict(),input);
    await this.permit(actor,'guild.read');
    return this.db.transaction(async client=>{
      const settings=await this.settings(client,actor.guildId);
      await this.members(client,actor.guildId,[actor.id]);
      return this.idempotent(client,actor,v.idempotencyKey,'appeal.create',v,async()=>{
        const row=await this.report(client,actor.guildId,v.reportId,true);
        if(!((row.status==='accepted'&&row.accused_user_id===actor.id)||(row.status==='rejected'&&row.reporter_user_id===actor.id)))throw new AppError('NOT_FOUND','Appealable report unavailable');
        if(!row.resolved_at||row.resolved_at.getTime()+settings.reports.appealDays*86400000<this.clock().getTime())throw new AppError('CONFLICT','Appeal window expired');
        const prior=(await client.query<AppealRow>('SELECT * FROM appeals WHERE guild_id=$1 AND report_id=$2 AND appellant_user_id=$3 ORDER BY created_at DESC LIMIT 1',[actor.guildId,row.id,actor.id])).rows[0];
        if(prior){if(prior.state==='pending')return appealView(prior);throw new AppError('CONFLICT','Appeal already resolved');}
        const appeal=first((await client.query<AppealRow>('INSERT INTO appeals(guild_id,report_id,appellant_user_id,reason) VALUES($1,$2,$3,$4) RETURNING *',[actor.guildId,row.id,actor.id,v.reason])).rows);
        await this.audit(client,actor,'appeal.create','appeal',appeal.id,v.idempotencyKey,{reportId:row.id});
        return appealView(appeal);
      });
    });
  }
  async resolveAppeal(actor:Actor,input:{appealId:string;outcome:'upheld'|'overturned';reason:string;idempotencyKey:string}){
    const v=parse(z.object({appealId:uuidSchema,outcome:z.enum(['upheld','overturned']),reason:reasonSchema,idempotencyKey:keySchema}).strict(),input);
    await this.permit(actor,'appeals.review');
    const snapshot=first((await this.db.query<AppealRow>('SELECT * FROM appeals WHERE guild_id=$1 AND id=$2',[actor.guildId,v.appealId])).rows,'Appeal unavailable');
    const report=await this.report(this.db,actor.guildId,snapshot.report_id);
    await this.permit(actor,'appeals.review',report.accused_user_id);
    if([report.reporter_user_id,report.accused_user_id,report.reviewed_by].includes(actor.id))throw new AppError('FORBIDDEN','Independent appeal reviewer required');
    return this.db.transaction(async client=>{
      const settings=await this.settings(client,actor.guildId);
      const members=await this.members(client,actor.guildId,[actor.id,report.reporter_user_id,report.accused_user_id],true);
      if(members.get(actor.id)?.status!=='active')throw new AppError('FORBIDDEN','Current membership unavailable');
      return this.idempotent(client,actor,v.idempotencyKey,'appeal.resolve',v,async()=>{
        const current=await this.report(client,actor.guildId,report.id,true);
        const appeal=first((await client.query<AppealRow>('SELECT * FROM appeals WHERE guild_id=$1 AND id=$2 FOR UPDATE',[actor.guildId,v.appealId])).rows);
        if(appeal.state!=='pending'){if(appeal.state===v.outcome)return appealView(appeal);throw new AppError('CONFLICT','Appeal already resolved');}
        let correctionRequired=false;
        if(v.outcome==='overturned'&&current.status==='accepted'&&current.warning_id){
          const warning=first((await client.query<WarningRow>('SELECT * FROM warnings WHERE guild_id=$1 AND id=$2 FOR UPDATE',[actor.guildId,current.warning_id])).rows);
          await this.revoke(client,actor,warning,v.reason);
          await client.query('UPDATE moderation_cases SET status=\'overturned\',version=version+1 WHERE guild_id=$1 AND id=$2',[actor.guildId,current.case_id]);
          correctionRequired=Boolean((await client.query('SELECT 1 FROM report_reward_claims WHERE guild_id=$1 AND case_id=$2',[actor.guildId,current.case_id])).rowCount);
        }
        const updated=first((await client.query<AppealRow>('UPDATE appeals SET state=$3,reviewer=$4,outcome_reason=$5,resolved_at=$6 WHERE guild_id=$1 AND id=$2 RETURNING *',[actor.guildId,appeal.id,v.outcome,actor.id,v.reason,this.clock()])).rows);
        await this.sealEvidenceRetention(client,actor.guildId,current.case_id,settings);
        await this.audit(client,actor,'appeal.resolve','appeal',appeal.id,v.idempotencyKey,{outcome:v.outcome,reportId:current.id,correctionRequired});
        return {...appealView(updated),correctionRequired};
      });
    });
  }
  async listAppeals(actor:Actor,limit=25,cursor?:string){
    await this.permit(actor,'guild.read');
    const staff=await this.hasPermission(actor,'appeals.review'),size=validateLimit(limit),scope=staff?'staff':actor.id;
    const c=decodeCursor(pageSchema,cursor);
    if(c&&(c.guildId!==actor.guildId||c.scope!==scope))throw new AppError('VALIDATION','Cursor scope mismatch');
    const rows=await this.db.query<AppealRow>('SELECT * FROM appeals WHERE guild_id=$1 AND ($2::boolean OR appellant_user_id=$3) AND ($4::timestamptz IS NULL OR (created_at,id)<($4,$5::uuid)) ORDER BY created_at DESC,id DESC LIMIT $6',[actor.guildId,staff,actor.id,c?.at??null,c?.id??null,size+1]);
    const page=rows.rows.slice(0,size),last=page.at(-1);
    return {items:page.map(appealView),nextCursor:rows.rows.length>size&&last?encodeCursor({guildId:actor.guildId,scope,at:last.created_at.toISOString(),id:last.id}):null};
  }
}
