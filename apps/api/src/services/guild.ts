import {AppError, guildSettingsSchema, type GuildSettings, type Actor, type Permission} from '@rabbit/contracts';
import {acquireDataFence,type Database} from '@rabbit/database';
import {z} from 'zod';
import {randomUUID} from 'node:crypto';
export type GuildAuthorizer=(actor:Actor,permission:Permission)=>Promise<void>;
type GuildRow={id:string;name:string;active:boolean;locale:'vi'|'en';setup_state:string};
export interface SetupVerifier {verify(guildId:string,settings:GuildSettings):Promise<{ready:boolean;blockers:string[]}>}
const activeFeatures=(s:GuildSettings)=>Object.entries(s.features).some(([k,v])=>k==='moderation'?v!=='off':v===true);
export class GuildService {
  constructor(private readonly db:Database,private readonly authorize:GuildAuthorizer,private readonly setupVerifier?:SetupVerifier){}
  async setup(actor:Actor) {
    await this.authorize(actor,'guild.configure');
    const guild=(await this.db.query<GuildRow>('SELECT id,name,active,locale,setup_state FROM guilds WHERE id=$1 AND active',[actor.guildId])).rows[0];
    if(!guild)throw new AppError('NOT_FOUND','Guild unavailable');
    const settings=await this.db.getGuildSettings(actor.guildId);
    if(!settings)throw new AppError('NOT_FOUND','Guild settings unavailable');
    const checks=this.setupVerifier?await this.setupVerifier.verify(actor.guildId,settings):{ready:false,blockers:['Discord setup verification and owner approval unavailable']};
    return {guildId:guild.id,name:guild.name,status:guild.setup_state,settings,ready:checks.ready,blockers:checks.blockers};
  }
  async settings(actor:Actor) {
    await this.authorize(actor,'guild.configure');
    const settings=await this.db.getGuildSettings(actor.guildId);
    if(!settings)throw new AppError('NOT_FOUND','Guild settings unavailable');
    return settings;
  }
  async updateSettings(actor:Actor,expectedVersion:number,input:unknown) {
    await this.authorize(actor,'guild.configure');
    const settings=guildSettingsSchema.parse(input);
    if(settings.version!==expectedVersion)throw new AppError('CONFLICT','Settings version mismatch');
    const old=await this.db.getGuildSettings(actor.guildId);
    if(!old)throw new AppError('NOT_FOUND','Guild settings unavailable');
    if(old.version!==expectedVersion)throw new AppError('CONFLICT','Settings changed');
    if(activeFeatures(settings)){
      if(!settings.privacy.noticeVersion)throw new AppError('CONFLICT','Privacy notice and owner approval required');
      if(settings.features.moderation==='guarded_auto')throw new AppError('FORBIDDEN','Guarded auto requires separate evaluation approval');
      if(!this.setupVerifier)throw new AppError('UNAVAILABLE','Live setup validation unavailable');
      const check=await this.setupVerifier.verify(actor.guildId,settings);
      if(!check.ready)throw new AppError('CONFLICT','Setup prerequisites not satisfied');
    }
    if((settings.features.leveling&&settings.channels.xpEnabled.length===0)||(settings.features.chat&&settings.channels.aiChat.length===0)||(settings.features.moderation!=='off'&&settings.channels.moderationEnabled.length===0))throw new AppError('VALIDATION','Enabled module requires explicit channel scope');
    // Changes affecting rewards or punishment require explicit approved configuration, not an incidental PATCH.
    if(JSON.stringify(old.leveling)!==JSON.stringify(settings.leveling)||JSON.stringify(old.reports)!==JSON.stringify(settings.reports)||JSON.stringify(old.warnings)!==JSON.stringify(settings.warnings))throw new AppError('FORBIDDEN','Reward and punishment policy requires separate owner approval');
    return this.db.transaction(async client=>{
      await acquireDataFence(client,actor.guildId,[actor.id]);
      const next={...settings,version:expectedVersion+1};
      const updated=await client.query('UPDATE guild_settings SET version=$3,settings=$4::jsonb,updated_at=now() WHERE guild_id=$1 AND version=$2 RETURNING version',[actor.guildId,expectedVersion,next.version,JSON.stringify(next)]);
      if(!updated.rowCount)throw new AppError('CONFLICT','Settings changed');
      await client.query('UPDATE guilds SET locale=$2,updated_at=now() WHERE id=$1',[actor.guildId,next.locale]);
      await client.query('INSERT INTO audit_logs(guild_id,actor_kind,actor_id,action,resource_type,resource_id,request_id,before_after,outcome) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)',[actor.guildId,actor.kind,actor.id,'guild.settings.updated','guild',actor.guildId,randomUUID(),JSON.stringify({fromVersion:expectedVersion,toVersion:next.version}),'success']);
      await client.query('INSERT INTO outbox_events(guild_id,type,entity_id,actor,correlation_id,payload) VALUES($1,$2,$3,$4::jsonb,$5,$6::jsonb)',[actor.guildId,'guild.settings.updated',actor.guildId,JSON.stringify(actor),randomUUID(),JSON.stringify({version:next.version})]);
      return next;
    });
  }
  async overview(actor:Actor,permissions:readonly string[]) {
    await this.authorize(actor,'guild.read');
    const guild=(await this.db.query<GuildRow>('SELECT id,name,active,locale,setup_state FROM guilds WHERE id=$1 AND active',[actor.guildId])).rows[0];
    if(!guild)throw new AppError('NOT_FOUND','Guild unavailable');
    const own=(await this.db.query<{level:number;xp:string;balance:string}>('SELECT COALESCE(l.level,1) AS level,COALESCE(l.xp,0)::text AS xp,COALESCE(w.balance,0)::text AS balance FROM guild_members m LEFT JOIN member_levels l USING(guild_id,user_id) LEFT JOIN wallets w USING(guild_id,user_id) WHERE m.guild_id=$1 AND m.user_id=$2 AND m.status=$3',[actor.guildId,actor.id,'active'])).rows[0];
    const members=permissions.includes('members.read')?(await this.db.query<{count:string}>('SELECT count(*)::text AS count FROM guild_members WHERE guild_id=$1 AND status=$2',[actor.guildId,'active'])).rows[0]?.count??'0':null;
    const activity=permissions.includes('members.read')?(await this.db.query<{count:string}>('SELECT count(*)::text AS count FROM xp_transactions WHERE guild_id=$1 AND occurred_at>=now()-interval \'7 days\'',[actor.guildId])).rows[0]?.count??'0':null;
    const pending=permissions.includes('reports.read')?(await this.db.query<{count:string}>('SELECT count(*)::text AS count FROM reports WHERE guild_id=$1 AND status=ANY($2::text[])',[actor.guildId,['pending','in_review','needs_info']])).rows[0]?.count??'0':null;
    return {guildId:guild.id,name:guild.name,setupState:guild.setup_state,own:own??null,members,activity,pendingReports:pending,activityWindowDays:7};
  }
  async members(actor:Actor,limit:number,cursor?:string) {
    await this.authorize(actor,'members.read');
    const rows=(await this.db.query<{user_id:string;display_name:string|null;status:string}>('SELECT user_id,display_name,status FROM guild_members WHERE guild_id=$1 AND ($2::text IS NULL OR user_id>$2) ORDER BY user_id LIMIT $3',[actor.guildId,cursor??null,limit+1])).rows;
    const items=rows.slice(0,limit).map(x=>({userId:x.user_id,displayName:x.display_name,status:x.status}));
    return {items,nextCursor:rows.length>limit?items.at(-1)?.userId??null:null};
  }
}
const cursorSchema=z.object({at:z.iso.datetime({offset:true}),id:z.string().uuid()}).strict();
export function decodeCursor(cursor:string|undefined):{at:string;id:string}|null {
  if(!cursor)return null;
  try{return cursorSchema.parse(JSON.parse(Buffer.from(cursor,'base64url').toString('utf8')));}catch{throw new AppError('VALIDATION','Invalid cursor');}
}
export function encodeCursor(at:Date|string,id:string):string{return Buffer.from(JSON.stringify({at:new Date(at).toISOString(),id})).toString('base64url');}
