import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Database } from '@rabbit/database';
import { AppError } from '@rabbit/contracts';
import type { SemanticGate } from './model-contracts.js';

export type Verdict='allowed'|'violation'|'uncertain';
export interface EvaluationCase {caseId:string;scenarioFamily:string;category:string;source:'synthetic';partition:'tune'|'holdout';expected:Verdict;actual:Verdict|null;valid:boolean;latencyMs:number;costMicroUsd:number}
export interface EvaluationMetrics {
  count:number;positives:number;negatives:number;tp:number;tn:number;fp:number;fn:number;uncertain:number;invalid:number;
  precision:number|null;recall:number|null;falsePositiveRate:number|null;falseNegativeRate:number|null;f1:number|null;
  abstentionRate:number;coverage:number;validRate:number;precisionInterval:[number,number]|null;recallInterval:[number,number]|null;
  p50LatencyMs:number;p95LatencyMs:number;costMicroUsd:number;
}
const divide=(a:number,b:number)=>b===0?null:a/b;
function wilson(success:number,total:number):[number,number]|null{
  if(!total)return null;
  const p=success/total,z=1.96,den=1+z*z/total;
  const center=(p+z*z/(2*total))/den,half=z*Math.sqrt((p*(1-p)+z*z/(4*total))/total)/den;
  return [Math.max(0,center-half),Math.min(1,center+half)];
}
function percentile(values:readonly number[],p:number):number{
  if(!values.length)return 0;const sorted=[...values].sort((a,b)=>a-b);return sorted[Math.max(0,Math.ceil(sorted.length*p)-1)]!;
}
const evalCaseSchema=z.object({caseId:z.string().min(1).max(128),scenarioFamily:z.string().min(1).max(128),category:z.string().min(1).max(100),
  source:z.literal('synthetic'),partition:z.enum(['tune','holdout']),expected:z.enum(['allowed','violation','uncertain']),actual:z.enum(['allowed','violation','uncertain']).nullable(),
  valid:z.boolean(),latencyMs:z.number().finite().nonnegative().max(120_000),costMicroUsd:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)}).strict();
export function calculateEvaluation(cases:readonly EvaluationCase[],category:string):EvaluationMetrics{
  if(cases.length>20_000)throw new AppError('VALIDATION','Evaluation exceeds limit');
  const validated=z.array(evalCaseSchema).parse(cases);
  if(new Set(validated.map(c=>c.caseId)).size!==validated.length)throw new AppError('VALIDATION','Duplicate evaluation case');
  const tuning=new Set(validated.filter(c=>c.partition==='tune').map(c=>c.scenarioFamily));
  if(validated.some(c=>c.partition==='holdout'&&tuning.has(c.scenarioFamily)))throw new AppError('VALIDATION','Scenario family leaks into holdout');
  const data=validated.filter(c=>c.partition==='holdout'&&c.category===category);
  let tp=0,tn=0,fp=0,fn=0,uncertain=0,invalid=0,positives=0,negatives=0;
  for(const c of data){
    const actual=c.valid?c.actual:null;if(!c.valid||!actual)invalid++;
    if(c.expected==='violation'){positives++;if(actual==='violation')tp++;else fn++;}
    else if(c.expected==='allowed'){negatives++;if(actual==='violation')fp++;else if(actual==='allowed')tn++;}
    // A prediction of violation for a ground-truth uncertain case also harms precision.
    else if(actual==='violation')fp++;
    if(!actual||actual==='uncertain')uncertain++;
  }
  const precision=divide(tp,tp+fp),recall=divide(tp,positives);
  const fpr=divide(data.filter(c=>c.expected==='allowed'&&c.valid&&c.actual==='violation').length,negatives);
  const f1=precision===null||recall===null?null:precision+recall===0?0:2*precision*recall/(precision+recall);
  return {count:data.length,positives,negatives,tp,tn,fp,fn,uncertain,invalid,precision,recall,falsePositiveRate:fpr,falseNegativeRate:divide(fn,positives),f1,
    abstentionRate:data.length?uncertain/data.length:1,coverage:data.length?(data.length-uncertain)/data.length:0,validRate:data.length?(data.length-invalid)/data.length:0,
    precisionInterval:wilson(tp,tp+fp),recallInterval:wilson(tp,positives),p50LatencyMs:percentile(data.map(c=>c.latencyMs),.5),
    p95LatencyMs:percentile(data.map(c=>c.latencyMs),.95),costMicroUsd:data.reduce((s,c)=>s+c.costMicroUsd,0)};
}
export function evaluationFingerprint(input:{guildId:string;category:string;ruleVersion:number;model:string;providerId:string;approvalVersion:number;providerVersion:number;promptVersion:string;routeVersion:number;contextVersion:string;datasetVersion:string}):string{
  return createHash('sha256').update(JSON.stringify([input.guildId,input.category,input.ruleVersion,input.model,input.providerId,input.approvalVersion,input.providerVersion,input.promptVersion,input.routeVersion,input.contextVersion,input.datasetVersion])).digest('hex');
}
export function gateEligible(metrics:EvaluationMetrics,input:{actualProvider:boolean;zeroLeakage:boolean;criticalRegressions:number;shadowValidated:boolean;lowRisk:boolean}):boolean{
  return input.actualProvider&&input.zeroLeakage&&input.criticalRegressions===0&&input.shadowValidated&&input.lowRisk&&
    metrics.positives>=100&&metrics.negatives>=100&&metrics.precision!==null&&metrics.precision>=.95&&metrics.recall!==null&&metrics.recall>=.85&&metrics.validRate>=.99;
}
export class EvaluationStore {
  constructor(private readonly db:Database){}
  async list(guildId:string){return (await this.db.query('SELECT id,dataset_version,fingerprint,category,metrics,actual_provider,approval_status,approved_by,approved_at,started_at FROM evaluation_runs WHERE guild_id=$1 ORDER BY started_at DESC,id LIMIT 100',[guildId])).rows;}
  /** Worker-only: actualProvider is provenance of a separately approved run, not a user input. */
  async record(guildId:string,input:{datasetVersion:string;fingerprint:string;category:string;cases:readonly EvaluationCase[];actualProvider:boolean;zeroLeakage:boolean;criticalRegressions:number;shadowValidated:boolean;lowRisk:boolean}):Promise<{id:string;metrics:EvaluationMetrics;eligible:boolean}>{
    if(!/^[a-f0-9]{64}$/.test(input.fingerprint)||!input.datasetVersion||input.datasetVersion.length>128||!input.category||input.category.length>100)throw new AppError('VALIDATION','Invalid evaluation identity');
    const metrics=calculateEvaluation(input.cases,input.category);
    const eligible=gateEligible(metrics,input);
    const row=(await this.db.query<{id:string}>(`INSERT INTO evaluation_runs(guild_id,dataset_version,fingerprint,category,metrics,actual_provider) VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,
      [guildId,input.datasetVersion,input.fingerprint,input.category,JSON.stringify({metrics,eligible,zeroLeakage:input.zeroLeakage,criticalRegressions:input.criticalRegressions,shadowValidated:input.shadowValidated,lowRisk:input.lowRisk}),input.actualProvider])).rows[0]!;
    return {id:row.id,metrics,eligible};
  }
  /** Explicit owner approval; caller checks role and immutable current fingerprint. */
  async approve(guildId:string,id:string,fingerprint:string,ownerId:string):Promise<void>{
    const result=await this.db.query(`UPDATE evaluation_runs SET approval_status='approved',approved_by=$4,approved_at=now()
      WHERE guild_id=$1 AND id=$2 AND fingerprint=$3 AND actual_provider AND approval_status='draft'
      AND metrics->>'eligible'='true'`,[guildId,id,fingerprint,ownerId]);
    if(!result.rowCount)throw new AppError('FORBIDDEN','Semantic approval gate not met');
  }
  async rollback(guildId:string,id:string):Promise<void>{await this.db.query("UPDATE evaluation_runs SET approval_status='revoked' WHERE guild_id=$1 AND id=$2",[guildId,id]);}
  async gate(guildId:string,category:string,fingerprint:string):Promise<SemanticGate>{
    const row=(await this.db.query('SELECT 1 FROM evaluation_runs WHERE guild_id=$1 AND category=$2 AND fingerprint=$3 AND actual_provider AND approval_status=\'approved\' AND metrics->>\'eligible\'=\'true\' LIMIT 1',[guildId,category,fingerprint])).rowCount;
    return {category,fingerprint,approved:!!row,eligible:!!row};
  }
  async recordFeedback(guildId:string,input:{caseId:string;errorCategory:string;outcome:'correct'|'false_positive'|'false_negative'|'uncertain';expiresAt:Date}):Promise<void>{
    if(!input.errorCategory||input.errorCategory.length>100||input.expiresAt.getTime()>Date.now()+90*86_400_000)throw new AppError('VALIDATION','Invalid feedback retention');
    const row=await this.db.query(`INSERT INTO feedback_records(guild_id,case_id,error_category,staff_outcome,expires_at)
      SELECT guild_id,id,$3,$4,$5 FROM moderation_cases WHERE guild_id=$1 AND id=$2`,[guildId,input.caseId,input.errorCategory,input.outcome,input.expiresAt]);
    if(!row.rowCount)throw new AppError('NOT_FOUND','Case not found');
  }
}
