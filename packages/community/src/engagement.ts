import { z } from 'zod';
import { AppError, snowflakeSchema, type Actor } from '@rabbit/contracts';
import type { PoolClient } from '@rabbit/database';
import { CommunityModeration } from './moderation';
import { first,keySchema,MAX_BIGINT,parse } from './core';

export const engagementModules=['afk','counting','welcome','interaction','event','poll','giveaway','ticket','trivia','confession'] as const;
export type EngagementModule=typeof engagementModules[number];
const moduleSchema=z.enum(engagementModules);
const configSchemas={
  afk:z.object({cooldownSeconds:z.number().int().min(30).max(3600).default(60)}).strict(),
  counting:z.object({alternateUsers:z.boolean().default(true)}).strict(),
  welcome:z.object({template:z.string().trim().min(1).max(500)}).strict(),
  interaction:z.object({cooldownSeconds:z.number().int().min(5).max(3600).default(15)}).strict(),
  event:z.object({reminderMinutes:z.number().int().min(1).max(1440).default(15)}).strict(),
  poll:z.object({}).strict(),
  giveaway:z.object({maxCoinReward:z.number().int().min(0).max(100000).default(0)}).strict(),
  ticket:z.object({categoryId:snowflakeSchema,retentionDays:z.number().int().min(1).max(30).default(30)}).strict(),
  trivia:z.object({maxCoinReward:z.number().int().min(0).max(100000).default(0)}).strict(),
  confession:z.object({retentionDays:z.number().int().min(1).max(30).default(7)}).strict(),
};
type ConfigByModule={ [M in EngagementModule]:z.infer<(typeof configSchemas)[M]> };
type SettingRow={module:EngagementModule;enabled:boolean;channel_ids:string[];config:unknown;version:number};
const channels=z.array(snowflakeSchema).max(100).refine(ids=>new Set(ids).size===ids.length,'Duplicate channel');
const configureInput=z.object({module:moduleSchema,enabled:z.boolean(),channelIds:channels,config:z.record(z.string(),z.unknown()),expectedVersion:z.number().int().nonnegative().optional(),idempotencyKey:keySchema}).strict();
const eventInput=z.object({guildId:snowflakeSchema,channelId:snowflakeSchema,userId:snowflakeSchema,messageId:snowflakeSchema}).strict();
// Discord snowflakes encode creation time. Reject stale gateway deliveries
// before looking up a receipt so physical receipt expiry cannot allow replay.
const DISCORD_EPOCH=1420070400000n;
const MAX_GATEWAY_AGE=86400000;
function freshGatewayEvent(now:Date,at:number):void{
  if(!Number.isSafeInteger(at)||at<+now-MAX_GATEWAY_AGE||at>+now+300000)
    throw new AppError('CONFLICT','Stale gateway event');
}
function messageTime(messageId:string):number{return Number((BigInt(messageId)>>22n)+DISCORD_EPOCH);}
function config<M extends EngagementModule>(module:M,value:unknown):ConfigByModule[M] {
  return parse(configSchemas[module] as unknown as z.ZodType<ConfigByModule[M]>,value);
}

export class CommunityEngagement extends CommunityModeration {
  protected async moduleConfig<M extends EngagementModule>(client:PoolClient,guildId:string,module:M,channelId?:string):Promise<ConfigByModule[M]>{
    const row=(await client.query<SettingRow>('SELECT module,enabled,channel_ids,config,version FROM engagement_settings WHERE guild_id=$1 AND module=$2 FOR SHARE',[guildId,module])).rows[0];
    if(!row?.enabled||!row.channel_ids.length||(channelId!==undefined&&!row.channel_ids.includes(channelId)))throw new AppError('FORBIDDEN','Engagement module disabled for this channel');
    return config(module,row.config);
  }
  async listEngagement(actor:Actor){
    await this.permit(actor,'guild.read');
    const canConfigure=await this.hasPermission(actor,'engagement.manage');
    const rows=(await this.db.query<SettingRow>('SELECT module,enabled,channel_ids,config,version FROM engagement_settings WHERE guild_id=$1',[actor.guildId])).rows;
    return engagementModules.map(module=>{
      const row=rows.find(r=>r.module===module);
      return {module,enabled:row?.enabled??false,version:row?.version??0,...(canConfigure?{channelIds:row?.channel_ids??[],config:row?.config??{}}:{})};
    });
  }
  async configureEngagement(actor:Actor,input:z.input<typeof configureInput>){
    const v=parse(configureInput,input);
    await this.permit(actor,'engagement.manage');
    const settingsConfig=v.enabled?config(v.module,v.config):v.config;
    if(v.enabled&&!v.channelIds.length)throw new AppError('VALIDATION','Enabled modules need a channel scope');
    if(v.enabled&&['welcome','confession'].includes(v.module)&&v.channelIds.length!==1)throw new AppError('VALIDATION','Select exactly one output channel');
    if(v.enabled)for(const channelId of v.channelIds)await this.permitChannel(actor,channelId);
    if(v.enabled&&v.module==='ticket')await this.permitChannel(actor,(settingsConfig as ConfigByModule['ticket']).categoryId);
    return this.db.transaction(async client=>{
      const settings=await this.settings(client,actor.guildId);
      await this.members(client,actor.guildId,[actor.id]);
      return this.idempotent(client,actor,v.idempotencyKey,'engagement.configure',v,async()=>{
        if(v.enabled&&v.channelIds.some(id=>settings.channels.excluded.includes(id)))throw new AppError('FORBIDDEN','Channel is excluded');
        if(v.enabled&&v.module==='confession'&&!settings.privacy.noticeVersion)throw new AppError('CONFLICT','Confession requires an approved privacy notice');
        if(v.enabled&&v.module==='ticket'&&!settings.roles.staff.length)throw new AppError('CONFLICT','Ticket staff roles not configured');
        const prior=(await client.query<{version:number}>('SELECT version FROM engagement_settings WHERE guild_id=$1 AND module=$2 FOR UPDATE',[actor.guildId,v.module])).rows[0];
        if(v.expectedVersion!==undefined&&(prior?.version??0)!==v.expectedVersion)throw new AppError('CONFLICT','Engagement settings changed');
        const row=first((await client.query<SettingRow>('INSERT INTO engagement_settings(guild_id,module,enabled,channel_ids,config) VALUES($1,$2,$3,$4,$5) ON CONFLICT(guild_id,module) DO UPDATE SET enabled=EXCLUDED.enabled,channel_ids=EXCLUDED.channel_ids,config=EXCLUDED.config,version=engagement_settings.version+1,updated_at=now() RETURNING *',[actor.guildId,v.module,v.enabled,v.channelIds,settingsConfig])).rows);
        await this.audit(client,actor,'engagement.configure','engagement',v.module,v.idempotencyKey,{enabled:v.enabled,version:row.version});
        await this.event(client,actor,'guild.settings.updated',actor.guildId,{module:v.module,version:row.version});
        return {module:row.module,enabled:row.enabled,channelIds:row.channel_ids,config:row.config,version:row.version};
      });
    });
  }
  private async receipt<T extends object>(client:PoolClient,guildId:string,module:string,sourceId:string):Promise<T|null>{
    return (await client.query<{result:T}>('SELECT result FROM engagement_receipts WHERE guild_id=$1 AND module=$2 AND source_id=$3',[guildId,module,sourceId])).rows[0]?.result??null;
  }
  private async saveReceipt(client:PoolClient,guildId:string,userId:string,module:string,sourceId:string,result:object):Promise<void>{
    await client.query('INSERT INTO engagement_receipts(guild_id,user_id,module,source_id,result,created_at) VALUES($1,$2,$3,$4,$5,$6)',[guildId,userId,module,sourceId,result,this.clock()]);
  }
  async setAfk(actor:Actor,input:{enabled:boolean;channelId:string;idempotencyKey:string}){
    const v=parse(z.object({enabled:z.boolean(),channelId:snowflakeSchema,idempotencyKey:keySchema}).strict(),input);
    await this.permit(actor,'guild.read');await this.permitChannel(actor,v.channelId);
    return this.db.transaction(async client=>{
      await this.settings(client,actor.guildId);await this.members(client,actor.guildId,[actor.id]);
      return this.idempotent(client,actor,v.idempotencyKey,'afk.set',v,async()=>{
        // A member can clear AFK even if the module has subsequently been disabled.
        if(v.enabled){
          await this.moduleConfig(client,actor.guildId,'afk',v.channelId);
          await client.query('INSERT INTO afk_states(guild_id,user_id,set_at) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[actor.guildId,actor.id,this.clock()]);
        }else await client.query('DELETE FROM afk_states WHERE guild_id=$1 AND user_id=$2',[actor.guildId,actor.id]);
        await this.audit(client,actor,'afk.set','member',actor.id,v.idempotencyKey,{enabled:v.enabled});
        return {enabled:v.enabled};
      });
    });
  }
  async checkAfkMention(input:z.input<typeof eventInput>&{targetId:string}):Promise<{notify:boolean;duplicate:boolean}>{
    const v=parse(eventInput.extend({targetId:snowflakeSchema}),input);
    freshGatewayEvent(this.clock(),messageTime(v.messageId));
    if(v.userId===v.targetId)return {notify:false,duplicate:false};
    return this.db.transaction(async client=>{
      const settings=await this.settings(client,v.guildId);
      if(settings.channels.excluded.includes(v.channelId))return {notify:false,duplicate:false};
      await this.members(client,v.guildId,[v.userId,v.targetId]);
      const source=v.messageId+':'+v.targetId;
      const previous=await this.receipt<{notify:boolean}>(client,v.guildId,'afk',source);
      if(previous)return {notify:false,duplicate:true};
      const cfg=await this.moduleConfig(client,v.guildId,'afk',v.channelId);
      const active=await client.query('SELECT 1 FROM afk_states WHERE guild_id=$1 AND user_id=$2',[v.guildId,v.targetId]);
      let notify=false;
      if(active.rowCount){
        const now=this.clock();
        const updated=await client.query('INSERT INTO afk_notices(guild_id,target_user_id,channel_id,last_notified_at) VALUES($1,$2,$3,$4) ON CONFLICT(guild_id,target_user_id,channel_id) DO UPDATE SET last_notified_at=EXCLUDED.last_notified_at WHERE afk_notices.last_notified_at<=$5 RETURNING target_user_id',[v.guildId,v.targetId,v.channelId,now,new Date(+now-cfg.cooldownSeconds*1000)]);
        notify=Boolean(updated.rowCount);
      }
      await this.saveReceipt(client,v.guildId,v.userId,'afk',source,{notify});
      return {notify,duplicate:false};
    });
  }
  async countMessage(input:z.input<typeof eventInput>&{value:string}):Promise<{accepted:boolean;expected:string;reason:string|null;duplicate:boolean}>{
    const v=parse(eventInput.extend({value:z.string().regex(/^[1-9][0-9]{0,18}$/).refine(s=>BigInt(s)<=MAX_BIGINT)}),input);
    freshGatewayEvent(this.clock(),messageTime(v.messageId));
    return this.db.transaction(async client=>{
      const settings=await this.settings(client,v.guildId);
      await this.members(client,v.guildId,[v.userId]);
      if(settings.channels.excluded.includes(v.channelId))throw new AppError('FORBIDDEN','Counting channel excluded');
      const cfg=await this.moduleConfig(client,v.guildId,'counting',v.channelId);
      await client.query('INSERT INTO counting_state(guild_id,channel_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[v.guildId,v.channelId]);
      const row=first((await client.query<{next_value:string;last_user_id:string|null}>('SELECT next_value,last_user_id FROM counting_state WHERE guild_id=$1 AND channel_id=$2 FOR UPDATE',[v.guildId,v.channelId])).rows);
      const prior=await this.receipt<{accepted:boolean;expected:string;reason:string|null}>(client,v.guildId,'counting',v.messageId);
      if(prior)return {...prior,duplicate:true};
      const reason=v.value!==row.next_value?'wrong_number':cfg.alternateUsers&&row.last_user_id===v.userId?'same_user':BigInt(row.next_value)===MAX_BIGINT?'limit_reached':null;
      const result={accepted:reason===null,expected:reason===null?(BigInt(row.next_value)+1n).toString():row.next_value,reason};
      if(result.accepted)await client.query('UPDATE counting_state SET next_value=$3,last_user_id=$4,version=version+1 WHERE guild_id=$1 AND channel_id=$2',[v.guildId,v.channelId,result.expected,v.userId]);
      await this.saveReceipt(client,v.guildId,v.userId,'counting',v.messageId,result);
      return {...result,duplicate:false};
    });
  }
  async welcome(input:{guildId:string;userId:string;eventId:string}):Promise<{channelId:string;actionId:string;duplicate:boolean}>{
    const v=parse(z.object({guildId:snowflakeSchema,userId:snowflakeSchema,eventId:keySchema}).strict(),input);
    const joined=/^join:([1-9][0-9]{0,19}):(\d{1,16})$/.exec(v.eventId);
    if(!joined||joined[1]!==v.userId)throw new AppError('VALIDATION','Invalid member join event reference');
    freshGatewayEvent(this.clock(),Number(joined[2]));
    const actor:Actor={guildId:v.guildId,id:v.userId,kind:'system'};
    return this.db.transaction(async client=>{
      const settings=await this.settings(client,v.guildId);await this.members(client,v.guildId,[v.userId]);
      await this.moduleConfig(client,v.guildId,'welcome');
      const row=first((await client.query<SettingRow>('SELECT * FROM engagement_settings WHERE guild_id=$1 AND module=\'welcome\' FOR SHARE',[v.guildId])).rows);
      const channelId=row.channel_ids[0];
      if(!channelId||settings.channels.excluded.includes(channelId))throw new AppError('FORBIDDEN','Welcome channel unavailable');
      const prior=await this.receipt<{channelId:string;actionId:string}>(client,v.guildId,'welcome',v.eventId);
      if(prior)return {...prior,duplicate:true};
      const actionId=await this.action(client,actor,'welcome.send',v.userId,`welcome:${v.eventId}`,{channelId,settingsVersion:row.version});
      const result={channelId,actionId};
      await this.event(client,actor,'engagement.welcome.requested',v.userId,{userId:v.userId,channelId,actionId,version:row.version});
      await this.saveReceipt(client,v.guildId,v.userId,'welcome',v.eventId,result);
      return {...result,duplicate:false};
    });
  }
  async setInteractionOptOut(actor:Actor,input:{enabled:boolean;idempotencyKey:string}){
    const v=parse(z.object({enabled:z.boolean(),idempotencyKey:keySchema}).strict(),input);
    await this.permit(actor,'guild.read');
    return this.db.transaction(async client=>{
      await this.settings(client,actor.guildId);await this.members(client,actor.guildId,[actor.id]);
      return this.idempotent(client,actor,v.idempotencyKey,'interaction.optout',v,async()=>{
        await client.query('INSERT INTO interaction_preferences(guild_id,user_id,opt_out) VALUES($1,$2,$3) ON CONFLICT(guild_id,user_id) DO UPDATE SET opt_out=EXCLUDED.opt_out',[actor.guildId,actor.id,v.enabled]);
        await this.audit(client,actor,'interaction.optout','member',actor.id,v.idempotencyKey,{enabled:v.enabled});
        return {optOut:v.enabled};
      });
    });
  }
  async requestInteraction(actor:Actor,input:{channelId:string;targetId:string;kind:'hug'|'pet'|'avatar';idempotencyKey:string}){
    const v=parse(z.object({channelId:snowflakeSchema,targetId:snowflakeSchema,kind:z.enum(['hug','pet','avatar']),idempotencyKey:keySchema}).strict(),input);
    await this.permit(actor,'guild.read',v.targetId);await this.permitChannel(actor,v.channelId);
    if(actor.id===v.targetId&&v.kind!=='avatar')throw new AppError('VALIDATION','Choose another member');
    return this.db.transaction(async client=>{
      const settings=await this.settings(client,actor.guildId);
      await this.members(client,actor.guildId,[actor.id,v.targetId]);
      if(settings.channels.excluded.includes(v.channelId))throw new AppError('FORBIDDEN','Channel excluded');
      const cfg=await this.moduleConfig(client,actor.guildId,'interaction',v.channelId);
      return this.idempotent(client,actor,v.idempotencyKey,'interaction.request',v,async()=>{
        const target=(await client.query<{opt_out:boolean}>('SELECT opt_out FROM interaction_preferences WHERE guild_id=$1 AND user_id=$2',[actor.guildId,v.targetId])).rows[0];
        if(target?.opt_out)throw new AppError('FORBIDDEN','Member opted out of interactions');
        const now=this.clock();
        await client.query('INSERT INTO interaction_preferences(guild_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[actor.guildId,actor.id]);
        const updated=await client.query('UPDATE interaction_preferences SET last_interaction_at=$3 WHERE guild_id=$1 AND user_id=$2 AND (last_interaction_at IS NULL OR last_interaction_at<=$4) RETURNING user_id',[actor.guildId,actor.id,now,new Date(+now-cfg.cooldownSeconds*1000)]);
        if(!updated.rowCount)throw new AppError('RATE_LIMITED','Interaction cooldown',cfg.cooldownSeconds);
        await this.audit(client,actor,'interaction.request','member',v.targetId,v.idempotencyKey,{kind:v.kind});
        // The interaction adapter renders the known action and disables mass mentions.
        return {kind:v.kind,targetId:v.targetId,actorId:actor.id};
      });
    });
  }
}
