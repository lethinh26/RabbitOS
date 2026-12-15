import { createHash } from 'node:crypto';
import { z } from 'zod';
import { acquireDataFence, type Database } from '@rabbit/database';
import { AppError } from '@rabbit/contracts';
import { ruleSchema, type Rule } from './model-contracts.js';
const rulesSchema=z.array(ruleSchema).max(100).refine(r=>new Set(r.map(x=>x.id)).size===r.length,'Duplicate rule ID');
const personaBase=z.object({
  displayName:z.string().min(1).max(80),description:z.string().max(500),locale:z.enum(['vi','en']),
  style:z.enum(['casual','professional','playful','brief']),friendliness:z.number().int().min(0).max(100),humor:z.number().int().min(0).max(100),
  proactivity:z.number().int().min(0).max(100),strictness:z.number().int().min(0).max(100),emoji:z.boolean(),formOfAddress:z.string().max(100),
  catchphrases:z.array(z.string().max(100)).max(10),maxResponseLength:z.number().int().min(50).max(2000),
  allowedTopics:z.array(z.string().min(1).max(100)).max(30),operatingHours:z.string().max(100),
}).strict();
export const personalitySchema=personaBase.extend({channelOverrides:z.record(z.string().min(1).max(128),personaBase.partial()).refine(v=>Object.keys(v).length<=100,'Too many channel overrides')}).strict();
export type Personality=z.infer<typeof personalitySchema>;
export const defaultPersonality:Personality={displayName:'Rabbit AI',description:'Trợ lý cộng đồng',locale:'vi',style:'casual',friendliness:85,humor:70,proactivity:35,strictness:60,emoji:true,formOfAddress:'bạn',catchphrases:[],maxResponseLength:1000,allowedTopics:[],operatingHours:'',channelOverrides:{}};
type ConfigType='rules'|'personality';
type VersionState='draft'|'active'|'archived';
type Row={version:number;status:VersionState;data:unknown;created_by:string;created_at:Date};
function spec(kind:ConfigType){return kind==='rules'?{table:'rule_versions',column:'rules',schema:rulesSchema}:{table:'personalities',column:'settings',schema:personalitySchema};}
export class VersionedConfigStore {
  constructor(private readonly db:Database){}
  async list(guildId:string,kind:ConfigType):Promise<Row[]>{
    const s=spec(kind);
    return (await this.db.query<Row>(`SELECT version,status,${s.column} data,created_by,created_at FROM ${s.table} WHERE guild_id=$1 ORDER BY version DESC LIMIT 100`,[guildId])).rows;
  }
  async activeRules(guildId:string):Promise<{version:number;rules:Rule[]}|null>{
    const row=(await this.db.query<{version:number;rules:unknown}>("SELECT version,rules FROM rule_versions WHERE guild_id=$1 AND status='active'",[guildId])).rows[0];
    return row?{version:row.version,rules:rulesSchema.parse(row.rules)}:null;
  }
  async activePersonality(guildId:string,channelId?:string):Promise<{version:number;settings:Personality}|null>{
    const row=(await this.db.query<{version:number;settings:unknown}>("SELECT version,settings FROM personalities WHERE guild_id=$1 AND status='active'",[guildId])).rows[0];
    if(!row)return null;
    const settings=personalitySchema.parse(row.settings);
    return {version:row.version,settings:channelId&&settings.channelOverrides[channelId]?personalitySchema.parse({...settings,...settings.channelOverrides[channelId]}):settings};
  }
  async createDraft(guildId:string,kind:ConfigType,actorId:string,data:unknown,expectedActiveVersion:number|null):Promise<{version:number}>{
    const s=spec(kind),value=s.schema.parse(data);
    return this.db.transaction(async client=>{
      await acquireDataFence(client,guildId,[actorId]);
      const g=await client.query('SELECT 1 FROM guilds WHERE id=$1 AND active FOR UPDATE',[guildId]);if(!g.rowCount)throw new AppError('NOT_FOUND','Guild unavailable');
      const active=(await client.query<{version:number}>(`SELECT version FROM ${s.table} WHERE guild_id=$1 AND status='active'`,[guildId])).rows[0]?.version??null;
      if(active!==expectedActiveVersion)throw new AppError('CONFLICT','Active configuration changed');
      const version=(await client.query<{version:number}>(`SELECT coalesce(max(version),0)+1 version FROM ${s.table} WHERE guild_id=$1`,[guildId])).rows[0]!.version;
      await client.query(`INSERT INTO ${s.table}(guild_id,version,status,${s.column},created_by) VALUES($1,$2,'draft',$3,$4)`,[guildId,version,JSON.stringify(value),actorId]);
      return {version};
    });
  }
  /** Immutable drafts/archived versions can be previewed and explicitly published or rolled back. */
  async publish(guildId:string,kind:ConfigType,version:number,expectedActiveVersion:number|null):Promise<{version:number}>{
    const s=spec(kind);
    return this.db.transaction(async client=>{
      await acquireDataFence(client,guildId);
      const g=await client.query('SELECT 1 FROM guilds WHERE id=$1 AND active FOR UPDATE',[guildId]);if(!g.rowCount)throw new AppError('NOT_FOUND','Guild unavailable');
      const active=(await client.query<{version:number}>(`SELECT version FROM ${s.table} WHERE guild_id=$1 AND status='active'`,[guildId])).rows[0]?.version??null;
      if(active!==expectedActiveVersion)throw new AppError('CONFLICT','Active configuration changed');
      const row=(await client.query<{data:unknown}>(`SELECT ${s.column} data FROM ${s.table} WHERE guild_id=$1 AND version=$2`,[guildId,version])).rows[0];
      if(!row)throw new AppError('NOT_FOUND','Configuration not found');s.schema.parse(row.data);
      if(active===version)return {version};
      await client.query(`UPDATE ${s.table} SET status='archived' WHERE guild_id=$1 AND status='active'`,[guildId]);
      await client.query(`UPDATE ${s.table} SET status='active' WHERE guild_id=$1 AND version=$2`,[guildId,version]);
      // Rule/prompt/model changes invalidate old semantic approvals. Personality
      // strictness is intentionally not part of rule enforcement.
      if(kind==='rules')await client.query("UPDATE evaluation_runs SET approval_status='revoked' WHERE guild_id=$1 AND approval_status='approved'",[guildId]);
      return {version};
    });
  }
  rollback(guildId:string,kind:ConfigType,version:number,expectedActiveVersion:number|null){return this.publish(guildId,kind,version,expectedActiveVersion);}
  async previewPersonality(guildId:string,version:number):Promise<{simulated:true;reply:string;settings:Personality}>{
    const row=(await this.db.query<{settings:unknown}>('SELECT settings FROM personalities WHERE guild_id=$1 AND version=$2',[guildId,version])).rows[0];
    if(!row)throw new AppError('NOT_FOUND','Personality version not found');
    const p=personalitySchema.parse(row.settings);
    const messages=p.locale==='vi'?{casual:'Chào bạn! Mình là Rabbit AI.',professional:'Xin chào. Tôi có thể giúp gì cho bạn?',playful:'Chào bạn, Rabbit AI đây!',brief:'Chào bạn!'}:{casual:'Hi! I am Rabbit AI.',professional:'Hello. How can I help?',playful:'Rabbit AI here! Hello!',brief:'Hello!'};
    return {simulated:true,reply:messages[p.style]+(p.emoji&&p.style==='playful'?' 🐇':''),settings:p};
  }
  async listPrompts(guildId:string,task:string){return (await this.db.query('SELECT task,version,status,hash,created_at FROM prompt_versions WHERE guild_id=$1 AND task=$2 ORDER BY version DESC LIMIT 100',[guildId,task])).rows;}
  async createPrompt(guildId:string,task:string,template:string):Promise<{version:number;hash:string}>{
    if(!['chat','moderation','report','summary','admin','evaluation'].includes(task)||!template.trim()||template.length>10_000)throw new AppError('VALIDATION','Invalid prompt');
    const hash=createHash('sha256').update(template).digest('hex');
    return this.db.transaction(async client=>{
      await acquireDataFence(client,guildId);
      const g=await client.query('SELECT 1 FROM guilds WHERE id=$1 AND active FOR UPDATE',[guildId]);if(!g.rowCount)throw new AppError('NOT_FOUND','Guild unavailable');
      const version=(await client.query<{version:number}>('SELECT coalesce(max(version),0)+1 version FROM prompt_versions WHERE guild_id=$1 AND task=$2',[guildId,task])).rows[0]!.version;
      await client.query("INSERT INTO prompt_versions(guild_id,task,version,template,hash,status) VALUES($1,$2,$3,$4,$5,'draft')",[guildId,task,version,template,hash]);
      return {version,hash};
    });
  }
}
