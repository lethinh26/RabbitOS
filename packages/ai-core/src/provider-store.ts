import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Database } from '@rabbit/database';
import { AiError, type ProviderConfig, type ProviderRegistry, type RequestScope } from './types.js';
import { providerEndpoint } from './transport.js';

const scopes = z.enum(['synthetic','public_chat','private_chat','case_evidence','knowledge','preferences']);
const approvalSchema = z.object({ scopes:z.array(scopes).min(1).max(6), region:z.string().min(1).max(100),
  retentionHours:z.number().int().min(0).max(720), noTraining:z.literal(true), approvedBy:z.string().min(1).max(128), evidenceRef:z.string().min(1).max(256) }).strict();
export type ProviderApproval = z.infer<typeof approvalSchema>;
const draftSchema = z.object({ name:z.string().min(1).max(100),baseUrl:z.url().max(1024),approvedHost:z.string().min(1).max(253),
  credential:z.string().min(1).max(8192).refine(v=>!/[\r\n]/.test(v)) }).strict();
export type ProviderDraft = z.infer<typeof draftSchema>;
const modelSchema=z.object({remoteModelId:z.string().min(1).max(128),tier:z.enum(['FAST','BALANCED','ADVANCED']),
  capabilities:z.object({jsonSchema:z.boolean(),jsonMode:z.boolean(),tools:z.boolean(),vision:z.boolean(),embeddings:z.boolean(),stream:z.boolean().optional()}).strict(),
  contextLimit:z.number().int().min(1).max(10_000_000),outputLimit:z.number().int().min(1).max(10_000_000),
  inputPriceMicroUsdPerMillion:z.number().int().min(0).max(1_000_000_000_000),outputPriceMicroUsdPerMillion:z.number().int().min(0).max(1_000_000_000_000),
  concurrency:z.number().int().min(1).max(4),rpm:z.number().int().min(1).max(1_000_000),tpm:z.number().int().min(1).max(100_000_000),
  embeddingDimensions:z.number().int().min(1).max(8192).optional(),enabled:z.boolean().default(false)}).strict();
export type ProviderModelDraft = z.input<typeof modelSchema>;
export type Keyring = ReadonlyMap<number,Buffer>;
interface Ciphertext { ciphertext:Buffer;nonce:Buffer;tag:Buffer;key_version:number }
const aad = (guild:string,id:string,keyVersion:number)=>Buffer.from(JSON.stringify(['rabbit-ai-provider',guild,id,keyVersion]));
function getKey(keyring:Keyring, version:number):Buffer {
  const key=keyring.get(version); if(!key||key.byteLength!==32) throw new AiError('SECURITY'); return key;
}
export function encryptProviderKey(keyring:Keyring,keyVersion:number,guildId:string,id:string,credential:string):Ciphertext {
  const nonce=randomBytes(12), cipher=createCipheriv('aes-256-gcm',getKey(keyring,keyVersion),nonce);
  cipher.setAAD(aad(guildId,id,keyVersion));
  return {ciphertext:Buffer.concat([cipher.update(credential,'utf8'),cipher.final()]),nonce,tag:cipher.getAuthTag(),key_version:keyVersion};
}
export function decryptProviderKey(keyring:Keyring,guildId:string,id:string,row:Ciphertext):string {
  try {
    const cipher=createDecipheriv('aes-256-gcm',getKey(keyring,row.key_version),row.nonce);
    cipher.setAAD(aad(guildId,id,row.key_version));cipher.setAuthTag(row.tag);
    return Buffer.concat([cipher.update(row.ciphertext),cipher.final()]).toString('utf8');
  } catch { throw new AiError('SECURITY'); }
}
/** Provider management use cases. Caller MUST authorize guild/owner and audit config mutation. Credentials never returned. */
export class ProviderAdminStore {
  constructor(private readonly db: Database,private readonly keyring:Keyring,private readonly keyVersion:number) {}
  async list(guildId:string) {
    return (await this.db.query('SELECT id,name,base_url,enabled,config_version,approval_version,approval,key_last4,created_at,updated_at FROM ai_providers WHERE guild_id=$1 ORDER BY created_at,id LIMIT 100',[guildId])).rows;
  }
  async createDraft(guildId:string,input:ProviderDraft):Promise<string> {
    const draft=draftSchema.parse(input), id=randomUUID();
    providerEndpoint({baseUrl:draft.baseUrl,approvedHost:draft.approvedHost} as ProviderConfig,'chat/completions');
    const secret=encryptProviderKey(this.keyring,this.keyVersion,guildId,id,draft.credential);
    await this.db.query(`INSERT INTO ai_providers(guild_id,id,name,base_url,approved_host,ciphertext,nonce,tag,key_version,key_last4)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [guildId,id,draft.name,draft.baseUrl,draft.approvedHost,secret.ciphertext,secret.nonce,secret.tag,secret.key_version,draft.credential.slice(-4)]);
    return id;
  }
  async replaceCredential(guildId:string,id:string,expectedVersion:number,credential:string):Promise<void> {
    if(!credential||credential.length>8192||/[\r\n]/.test(credential)) throw new AiError('SECURITY');
    const secret=encryptProviderKey(this.keyring,this.keyVersion,guildId,id,credential);
    const result=await this.db.query(`UPDATE ai_providers SET ciphertext=$4,nonce=$5,tag=$6,key_version=$7,key_last4=$8,
      enabled=false,approval=NULL,config_version=config_version+1,updated_at=now() WHERE guild_id=$1 AND id=$2 AND config_version=$3`,
      [guildId,id,expectedVersion,secret.ciphertext,secret.nonce,secret.tag,secret.key_version,credential.slice(-4)]);
    if(!result.rowCount) throw new AiError('FORBIDDEN');
  }
  async approve(guildId:string,id:string,expectedVersion:number,input:ProviderApproval):Promise<void> {
    const approval=approvalSchema.parse(input);
    const result=await this.db.query(`UPDATE ai_providers SET approval=$4,approval_version=approval_version+1,
      config_version=config_version+1,enabled=true,updated_at=now() WHERE guild_id=$1 AND id=$2 AND config_version=$3`,
      [guildId,id,expectedVersion,approval]);
    if(!result.rowCount) throw new AiError('FORBIDDEN');
  }
  async disable(guildId:string,id:string,expectedVersion:number):Promise<void> {
    const result=await this.db.query('UPDATE ai_providers SET enabled=false,config_version=config_version+1,updated_at=now() WHERE guild_id=$1 AND id=$2 AND config_version=$3',[guildId,id,expectedVersion]);
    if(!result.rowCount) throw new AiError('FORBIDDEN');
  }
  async addModel(guildId:string,providerId:string,input:ProviderModelDraft):Promise<string> {
    const m=modelSchema.parse(input), id=randomUUID();
    await this.db.query(`INSERT INTO ai_models(guild_id,id,provider_id,remote_model_id,tier,capabilities,context_limit,output_limit,
      input_price_micro_usd_per_million,output_price_micro_usd_per_million,concurrency,rpm,tpm,embedding_dimensions,enabled)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [guildId,id,providerId,m.remoteModelId,m.tier,m.capabilities,m.contextLimit,m.outputLimit,m.inputPriceMicroUsdPerMillion,m.outputPriceMicroUsdPerMillion,m.concurrency,m.rpm,m.tpm,m.embeddingDimensions??null,m.enabled]);
    return id;
  }
  async setRoute(guildId:string,task:RequestScope['task'],priority:number,modelId:string,configVersion:number,enabled:boolean):Promise<void> {
    if(!Number.isInteger(priority)||priority<0||priority>100||!Number.isInteger(configVersion)||configVersion<1)throw new AiError('FORBIDDEN');
    await this.db.query(`INSERT INTO ai_routes(guild_id,task_type,priority,model_id,config_version,enabled) VALUES($1,$2,$3,$4,$5,$6)
      ON CONFLICT(guild_id,task_type,priority) DO UPDATE SET model_id=excluded.model_id,config_version=excluded.config_version,enabled=excluded.enabled`,
      [guildId,task,priority,modelId,configVersion,enabled]);
  }
}
interface RegistryRow extends Ciphertext {
  guild_id:string;provider_id:string;model_id:string;base_url:string;approved_host:string;enabled:boolean;approval_version:number;config_version:number;approval:unknown;
  remote_model_id:string;tier:ProviderConfig['tier'];capabilities:ProviderConfig['capabilities'];context_limit:number;output_limit:number;
  input_price_micro_usd_per_million:string;output_price_micro_usd_per_million:string;price_version:number;model_version:number;
  concurrency:number;rpm:number;tpm:number;embedding_dimensions:number|null;
}
type RoutedProvider=ProviderConfig&{modelId:string;modelVersion:number;routeConfigVersion:number};
export class PostgresProviderRegistry implements ProviderRegistry {
  constructor(private readonly db:Database,private readonly keyring:Keyring,private readonly enabled:boolean) {}
  async list(r:RequestScope):Promise<RoutedProvider[]> {
    if(!this.enabled)return [];
    const rows=(await this.db.query<RegistryRow>(`SELECT p.guild_id,p.id provider_id,p.base_url,p.approved_host,p.enabled,p.approval_version,
      p.config_version,p.approval,p.ciphertext,p.nonce,p.tag,p.key_version,m.id model_id,m.remote_model_id,m.tier,m.capabilities,
      m.context_limit,m.output_limit,m.input_price_micro_usd_per_million,m.output_price_micro_usd_per_million,m.price_version,
      m.version model_version,m.concurrency,m.rpm,m.tpm,m.embedding_dimensions
      FROM ai_routes rt JOIN ai_models m ON (m.guild_id,m.id)=(rt.guild_id,rt.model_id)
      JOIN ai_providers p ON (p.guild_id,p.id)=(m.guild_id,m.provider_id)
      JOIN guilds g ON g.id=rt.guild_id JOIN guild_settings gs ON gs.guild_id=g.id
      WHERE rt.guild_id=$1 AND rt.task_type=$2 AND rt.config_version=$3 AND gs.version=$3 AND rt.enabled AND m.enabled AND p.enabled AND g.active
      ORDER BY rt.priority LIMIT 20`,[r.guildId,r.task,r.configVersion])).rows;
    const result:RoutedProvider[]=[];
    for(const row of rows) {
      const approval=approvalSchema.safeParse(row.approval);
      if(!approval.success||!r.scopes.every(s=>approval.data.scopes.includes(s)))continue;
      result.push({guildId:row.guild_id,id:row.provider_id,modelId:row.model_id,modelVersion:row.model_version,routeConfigVersion:r.configVersion,
        model:row.remote_model_id,tier:row.tier,baseUrl:row.base_url,credential:decryptProviderKey(this.keyring,row.guild_id,row.provider_id,row),
        enabled:row.enabled,approvalVersion:row.approval_version,configVersion:row.config_version,priceVersion:row.price_version,
        approvedHost:row.approved_host,approvedScopes:approval.data.scopes,capabilities:row.capabilities,contextLimit:row.context_limit,outputLimit:row.output_limit,
        inputPriceMicroUsdPerMillion:Number(row.input_price_micro_usd_per_million),outputPriceMicroUsdPerMillion:Number(row.output_price_micro_usd_per_million),
        concurrency:row.concurrency,rpm:row.rpm,tpm:row.tpm,...(row.embedding_dimensions===null?{}:{embeddingDimensions:row.embedding_dimensions})});
    }
    return result;
  }
  async isCurrent(provider:ProviderConfig,request:RequestScope):Promise<boolean> {
    if(!this.enabled||provider.guildId!==request.guildId)return false;
    const p=provider as RoutedProvider;
    if(!p.modelId||p.routeConfigVersion!==request.configVersion)return false;
    const found=(await this.db.query<{approval:unknown}>(`SELECT p.approval FROM ai_routes rt JOIN ai_models m ON (m.guild_id,m.id)=(rt.guild_id,rt.model_id)
      JOIN ai_providers p ON (p.guild_id,p.id)=(m.guild_id,m.provider_id) JOIN guilds g ON g.id=rt.guild_id JOIN guild_settings gs ON gs.guild_id=g.id
      WHERE rt.guild_id=$1 AND rt.task_type=$2 AND rt.config_version=$3 AND gs.version=$3 AND p.id=$4 AND p.config_version=$5
      AND p.approval_version=$6 AND m.id=$7 AND m.version=$8 AND m.price_version=$9 AND rt.enabled AND m.enabled AND p.enabled AND g.active`,
      [request.guildId,request.task,request.configVersion,p.id,p.configVersion,p.approvalVersion,p.modelId,p.modelVersion,p.priceVersion])).rows[0];
    const approval=approvalSchema.safeParse(found?.approval);
    return approval.success&&request.scopes.every(s=>approval.data.scopes.includes(s));
  }
  async disable(provider:ProviderConfig):Promise<void> {
    await this.db.query('UPDATE ai_providers SET enabled=false,config_version=config_version+1,updated_at=now() WHERE guild_id=$1 AND id=$2 AND config_version=$3',[provider.guildId,provider.id,provider.configVersion]);
  }
}
