import {createHash} from 'node:crypto';
import {ChannelType,PermissionFlagsBits,OverwriteType,type GuildTextBasedChannel,type TextChannel} from 'discord.js';
import {z} from 'zod';
import {AppError,snowflakeSchema,uuidSchema} from '@rabbit/contracts';
import {acquireDataFence} from '@rabbit/database';
import {PgActionStore,type ActionBinding,type ActionClaim} from './executor.js';
import {DiscordRoleProvider} from './live.js';

const welcomeSchema=z.object({channelId:snowflakeSchema,settingsVersion:z.number().int().positive()}).strict();
const ticketSchema=z.object({ticketId:uuidSchema}).strict();
const confessionSchema=z.object({confessionId:uuidSchema}).strict();
const reminderSchema=z.object({eventId:uuidSchema,reminderVersion:z.number().int().positive()}).strict();
const levelupSchema=z.object({eventId:uuidSchema,level:z.number().int().positive(),previousLevel:z.number().int().positive()}).strict();
type LevelupRender=(input:{displayName:string;level:number;xp:string;threshold:string;theme:'rose'|'blue'|'purple'|'dark'})=>Promise<Buffer>;
type Ticket={id:string;requester_user_id:string;source_channel_id:string;channel_id:string|null;status:string;version:number;expires_at:Date;retention_purged_at:Date|null};
type Confession={id:string;author_user_id:string;channel_id:string;content:string;status:string;reviewer_id:string|null;version:number;expires_at:Date};
type ModuleRow={enabled:boolean;channel_ids:string[];config:unknown;version:number};
export class EngagementActionExecutor {
  constructor(private readonly store:PgActionStore,private readonly roles:DiscordRoleProvider,private readonly renderLevelup?:LevelupRender){}
  private async config(a:ActionClaim,module:string,channelId:string):Promise<ModuleRow>{
    await this.store.guard(a);const settings=await this.store.db.getGuildSettings(a.guildId);
    const r=(await this.store.db.query<ModuleRow>('SELECT enabled,channel_ids,config,version FROM engagement_settings WHERE guild_id=$1 AND module=$2',[a.guildId,module])).rows[0];
    if(!settings||!r?.enabled||!r.channel_ids.includes(channelId)||settings.channels.excluded.includes(channelId))throw new AppError('FORBIDDEN','Engagement unavailable');
    return r;
  }
  private async actor(a:ActionClaim,permission:'guild.read'|'engagement.manage',channelId:string){
    if(a.actor.kind==='system')throw new AppError('FORBIDDEN','Human actor required');
    const m=await this.roles.getMembership(a.guildId,a.actor.id);
    if(!m?.permissions.includes(permission)||!await this.roles.checkChannel(a.guildId,a.actor.id,channelId))throw new AppError('FORBIDDEN','Current actor permission missing');
  }
  private async channel(a:ActionClaim,id:string):Promise<GuildTextBasedChannel>{
    const g=await this.roles.guild(a.guildId);const ch=await g?.channels.fetch(id,{force:true});
    if(!g||!ch||ch.guildId!==a.guildId||ch.type!==ChannelType.GuildText)throw new AppError('FORBIDDEN','Destination unavailable');
    const me=await g.members.fetchMe({force:true});
    if(!ch.permissionsFor(me)?.has([PermissionFlagsBits.ViewChannel,PermissionFlagsBits.SendMessages]))throw new AppError('FORBIDDEN','Bot lacks destination permissions');
    return ch;
  }
  private nonce(a:ActionClaim){return createHash('sha256').update(a.guildId+':'+a.actionId).digest('hex').slice(0,24);}
  private async welcome(a:ActionClaim):Promise<string>{
    if(a.actor.kind!=='system'||a.actor.id!==a.target||a.attempt!==1)throw new AppError('CONFLICT','Welcome requires review');
    const d=welcomeSchema.parse(a.desired),r=await this.config(a,'welcome',d.channelId);
    if(r.version!==d.settingsVersion||!await this.roles.getMembership(a.guildId,a.target))throw new AppError('FORBIDDEN','Welcome configuration changed');
    const cfg=z.object({template:z.string().min(1).max(500)}).strict().parse(r.config);
    const c=await this.channel(a,d.channelId);await this.store.guard(a);
    const fresh=await this.config(a,'welcome',d.channelId);if(fresh.version!==d.settingsVersion)throw new AppError('CONFLICT','Welcome configuration changed');
    // Do not enable mentions or interpolate arbitrary member metadata.
    return (await c.send({content:cfg.template.replaceAll('{member}','thành viên mới'),nonce:this.nonce(a),enforceNonce:true,allowedMentions:{parse:[]}})).id;
  }
  private async ticket(a:ActionClaim):Promise<string>{
    const {ticketId}=ticketSchema.parse(a.desired);
    const row=(await this.store.db.query<Ticket>('SELECT * FROM tickets WHERE guild_id=$1 AND id=$2 AND requester_user_id=$3',[a.guildId,ticketId,a.target])).rows[0];
    if(!row)throw new AppError('NOT_FOUND','Ticket unavailable');
    const g=await this.roles.guild(a.guildId);if(!g)throw new AppError('FORBIDDEN','Guild unavailable');
    const me=await g.members.fetchMe({force:true});
    if(!me.permissions.has(PermissionFlagsBits.ManageChannels))throw new AppError('FORBIDDEN','Bot cannot manage channels');
    const marker='rabbit-ticket:'+ticketId;
    if(a.type==='ticket.open'){
      if(a.actor.id!==row.requester_user_id||row.expires_at<=new Date()||!['requested','open'].includes(row.status))throw new AppError('CONFLICT','Ticket changed');
      await this.actor(a,'guild.read',row.source_channel_id);
      const cfg=await this.config(a,'ticket',row.source_channel_id);
      const {categoryId}=z.object({categoryId:snowflakeSchema,retentionDays:z.number().int().min(1).max(30)}).strict().parse(cfg.config);
      const category=await g.channels.fetch(categoryId,{force:true});
      if(!category||category.type!==ChannelType.GuildCategory||category.guildId!==a.guildId)throw new AppError('FORBIDDEN','Ticket category unavailable');
      const settings=await this.store.db.getGuildSettings(a.guildId);if(!settings?.roles.staff.length)throw new AppError('FORBIDDEN','Ticket staff roles missing');
      const access=[PermissionFlagsBits.ViewChannel,PermissionFlagsBits.SendMessages,PermissionFlagsBits.ReadMessageHistory];
      const staff=settings.roles.staff.filter(id=>id!==g.id&&g.roles.cache.has(id));
      if(staff.length!==settings.roles.staff.length)throw new AppError('FORBIDDEN','Ticket staff role unavailable');
      const expected:{id:string;type:OverwriteType;allow?:bigint[];deny?:bigint[]}[]=[
        {id:g.id,type:OverwriteType.Role,deny:access},
        ...staff.map(id=>({id,type:OverwriteType.Role,allow:access})),
        {id:row.requester_user_id,type:OverwriteType.Member,allow:access},
        {id:me.id,type:OverwriteType.Member,allow:[...access,PermissionFlagsBits.ManageChannels]}
      ];
      const existing=[...(await g.channels.fetch()).values()].filter((c):c is TextChannel=>!!c&&c.type===ChannelType.GuildText&&c.topic===marker);
      if(existing.length>1)throw new AppError('CONFLICT','Ambiguous ticket channel');
      let ch=existing[0];
      const exact=(c:TextChannel)=>{
        if(c.parentId!==categoryId||c.topic!==marker||c.permissionOverwrites.cache.size!==expected.length)return false;
        return expected.every(x=>{const p=c.permissionOverwrites.cache.get(x.id);return p?.type===x.type&&p.allow.bitfield===(x.allow??[]).reduce((a,b)=>a|b,0n)&&p.deny.bitfield===(x.deny??[]).reduce((a,b)=>a|b,0n);});
      };
      await this.store.guard(a);const current=await this.config(a,'ticket',row.source_channel_id);
      const latest=await this.store.db.getGuildSettings(a.guildId);
      if(current.version!==cfg.version||latest?.version!==settings.version)throw new AppError('CONFLICT','Ticket policy changed');
      if(!ch){
        if(a.attempt>1)throw new AppError('CONFLICT','Prior ticket creation outcome uncertain');
        ch=await g.channels.create({name:'ticket-'+ticketId.slice(0,8),type:ChannelType.GuildText,parent:categoryId,topic:marker,permissionOverwrites:expected,reason:'Rabbit AI ticket'});
      }
      if(!exact(ch))throw new AppError('FORBIDDEN','Ticket channel ACL requires review');
      const update=await this.store.db.query("UPDATE tickets SET channel_id=$3,status='open',version=version+1,updated_at=now() WHERE guild_id=$1 AND id=$2 AND status IN ('requested','open') AND (channel_id IS NULL OR channel_id=$3) AND EXISTS(SELECT 1 FROM action_executions WHERE guild_id=$1 AND action_id=$4 AND lease_token=$5 AND status='executing' AND lease_until>now())",[a.guildId,ticketId,ch.id,a.actionId,a.token]);
      if(!update.rowCount)throw new AppError('CONFLICT','Ticket state changed');
      return ch.id;
    }
    if(row.status==='closed'&&row.channel_id)return row.channel_id;
    if(row.status!=='close_requested'||!row.channel_id)throw new AppError('CONFLICT','Ticket closure unavailable');
    const ch=await g.channels.fetch(row.channel_id,{force:true});
    if(!ch||ch.type!==ChannelType.GuildText||ch.topic!==marker)throw new AppError('FORBIDDEN','Ticket channel ownership mismatch');
    const denied=ch.permissionOverwrites.cache.get(row.requester_user_id)?.deny.has([PermissionFlagsBits.ViewChannel,PermissionFlagsBits.SendMessages,PermissionFlagsBits.ReadMessageHistory]);
    // Reconcile a completed close after a lost response, when the requester
    // can no longer read the ticket by design.
    await this.actor(a,a.actor.id===row.requester_user_id?'guild.read':'engagement.manage',denied&&a.attempt>1?row.source_channel_id:row.channel_id);
    await this.store.guard(a);
    // Archive by revoking requester access; never delete a channel or its evidence.
    if(!denied)await ch.permissionOverwrites.edit(row.requester_user_id,{ViewChannel:false,SendMessages:false,ReadMessageHistory:false},{reason:'Rabbit AI ticket closed'});
    const updated=await this.store.db.query("UPDATE tickets SET status='closed',closed_at=now(),version=version+1,updated_at=now() WHERE guild_id=$1 AND id=$2 AND status='close_requested' AND EXISTS(SELECT 1 FROM action_executions WHERE guild_id=$1 AND action_id=$3 AND lease_token=$4 AND status='executing' AND lease_until>now())",[a.guildId,ticketId,a.actionId,a.token]);
    if(!updated.rowCount)throw new AppError('CONFLICT','Ticket state changed');
    return ch.id;
  }
  private async confession(a:ActionClaim):Promise<string>{
    const {confessionId}=confessionSchema.parse(a.desired);
    if(a.attempt!==1)throw new AppError('CONFLICT','Confession publication requires review');
    const row=(await this.store.db.query<Confession>("SELECT * FROM confessions WHERE guild_id=$1 AND id=$2 AND channel_id=$3 AND status='approved' AND expires_at>now()",[a.guildId,confessionId,a.target])).rows[0];
    if(!row||row.reviewer_id!==a.actor.id||row.author_user_id===a.actor.id)throw new AppError('FORBIDDEN','Approval invalid');
    await this.actor(a,'engagement.manage',row.channel_id);await this.config(a,'confession',row.channel_id);
    const s=await this.store.db.getGuildSettings(a.guildId);if(!s?.privacy.noticeVersion)throw new AppError('FORBIDDEN','Privacy notice missing');
    const c=await this.channel(a,row.channel_id);await this.store.guard(a);
    const active=await this.store.db.query("SELECT 1 FROM confessions WHERE guild_id=$1 AND id=$2 AND version=$3 AND status='approved' AND expires_at>now() AND NOT EXISTS(SELECT 1 FROM deletion_ledger WHERE guild_id=$1 AND (scope_kind='guild' OR user_id=$4))",[a.guildId,confessionId,row.version,row.author_user_id]);
    if(!active.rowCount)throw new AppError('FORBIDDEN','Confession changed');
    const m=await c.send({content:row.content.slice(0,2000),nonce:this.nonce(a),enforceNonce:true,allowedMentions:{parse:[]}});
    const updated=await this.store.db.query("UPDATE confessions SET status='published',version=version+1 WHERE guild_id=$1 AND id=$2 AND version=$3 AND status='approved' AND EXISTS(SELECT 1 FROM action_executions WHERE guild_id=$1 AND action_id=$4 AND lease_token=$5 AND status='executing' AND lease_until>now())",[a.guildId,confessionId,row.version,a.actionId,a.token]);
    if(!updated.rowCount)throw new AppError('CONFLICT','Publication receipt unavailable');
    return m.id;
  }
  private async reminder(a:ActionClaim):Promise<{status:'applied'|'reconciled'|'cancelled'|'unknown';ref?:string}>{
    const d=reminderSchema.parse(a.desired);
    if(a.actor.kind!=='system'||a.actor.id!==a.target)throw new AppError('FORBIDDEN','Invalid reminder actor');
    const snapshot=(await this.store.db.query<{channel_id:string;status:string;version:number;action_id:string}>(`SELECT e.channel_id,r.status,r.version,r.action_id FROM event_reminders r
      JOIN community_events e ON e.guild_id=r.guild_id AND e.id=r.event_id
      WHERE r.guild_id=$1 AND r.event_id=$2 AND r.user_id=$3`,[a.guildId,d.eventId,a.target])).rows[0];
    if(!snapshot||snapshot.version!==d.reminderVersion||snapshot.action_id!==a.actionId||snapshot.status==='cancelled')return {status:'cancelled'};
    if(snapshot.status==='sent')return {status:'reconciled'};
    if(snapshot.status!=='queued'||a.attempt!==1)return {status:'unknown'};
    const guild=await this.roles.guild(a.guildId);
    const member=guild?await this.roles.member(guild,a.target):null;
    const permitted=member&&await this.roles.checkChannel(a.guildId,a.target,snapshot.channel_id);
    if(!permitted)return {status:'cancelled'};
    await this.store.guard(a);
    // Serialize consent/cancellation with the send. The durable attempt is
    // already recorded; a crash after external delivery cannot trigger a replay.
    return this.store.db.transaction(async c=>{
      await acquireDataFence(c,a.guildId,[a.target]);
      const cfg=(await c.query<{version:number;settings:{channels:{excluded:string[]}}}>('SELECT version,settings FROM guild_settings WHERE guild_id=$1 FOR SHARE',[a.guildId])).rows[0];
      const mod=(await c.query<{enabled:boolean;channel_ids:string[]}>("SELECT enabled,channel_ids FROM engagement_settings WHERE guild_id=$1 AND module='event' FOR SHARE",[a.guildId])).rows[0];
      const active=await c.query("SELECT 1 FROM guild_members WHERE guild_id=$1 AND user_id=$2 AND status='active' FOR UPDATE",[a.guildId,a.target]);
      const event=(await c.query<{channel_id:string;title:string;starts_at:Date;status:string}>('SELECT channel_id,title,starts_at,status FROM community_events WHERE guild_id=$1 AND id=$2 FOR UPDATE',[a.guildId,d.eventId])).rows[0];
      const row=(await c.query<{version:number;status:string;action_id:string;due_at:Date;reminder:boolean}>(`SELECT r.version,r.status,r.action_id,r.due_at,reg.reminder FROM event_reminders r JOIN event_registrations reg USING(guild_id,event_id,user_id)
        WHERE r.guild_id=$1 AND r.event_id=$2 AND r.user_id=$3 FOR UPDATE OF r,reg`,[a.guildId,d.eventId,a.target])).rows[0];
      if(!cfg||!mod?.enabled||!active.rowCount||!event||event.status!=='scheduled'||event.starts_at<=new Date()||event.channel_id!==snapshot.channel_id||
        cfg.settings.channels.excluded.includes(event.channel_id)||!mod.channel_ids.includes(event.channel_id)||
        !row||row.status!=='queued'||row.version!==d.reminderVersion||row.action_id!==a.actionId||!row.reminder||row.due_at>new Date())return {status:'cancelled'} as const;
      const lease=await c.query("SELECT 1 FROM action_executions WHERE guild_id=$1 AND action_id=$2 AND lease_token=$3 AND status='executing' AND lease_until>clock_timestamp()+interval '15 seconds' FOR UPDATE",[a.guildId,a.actionId,a.token]);
      if(!lease.rowCount)return {status:'unknown'} as const;
      const message=await member.send({content:'Nhắc lịch Rabbit AI: '+event.title.slice(0,150)+' — '+event.starts_at.toISOString()+' (UTC).',nonce:this.nonce(a),enforceNonce:true,allowedMentions:{parse:[]}});
      await c.query("UPDATE event_reminders SET status='sent',sent_at=now(),updated_at=now() WHERE guild_id=$1 AND event_id=$2 AND user_id=$3 AND version=$4 AND action_id=$5",[a.guildId,d.eventId,a.target,d.reminderVersion,a.actionId]);
      return {status:'applied',ref:message.id} as const;
    });
  }
  private async finishReminder(a:ActionClaim,status:'cancelled'|'failed'){
    const d=reminderSchema.safeParse(a.desired);if(!d.success)return;
    await this.store.db.query(`UPDATE event_reminders r SET status=$6,updated_at=now() WHERE guild_id=$1 AND event_id=$2 AND user_id=$3 AND version=$4 AND action_id=$5 AND status='queued'
      AND EXISTS(SELECT 1 FROM action_executions a WHERE a.guild_id=r.guild_id AND a.action_id=r.action_id AND a.lease_token=$7 AND a.status='executing' AND a.lease_until>now())`,
      [a.guildId,d.data.eventId,a.target,d.data.reminderVersion,a.actionId,status,a.token]);
  }
  private async purgeTicket(a:ActionClaim):Promise<string>{
    const {ticketId}=ticketSchema.parse(a.desired);
    if(a.actor.kind!=='system'||a.actor.id!==a.target)throw new AppError('FORBIDDEN','Invalid ticket purge actor');
    const row=(await this.store.db.query<Ticket>("SELECT * FROM tickets WHERE guild_id=$1 AND id=$2 AND requester_user_id=$3 AND expires_at<=now() AND subject='[retention expired]'",[a.guildId,ticketId,a.target])).rows[0];
    if(!row?.channel_id)throw new AppError('NOT_FOUND','Expired ticket unavailable');
    if(row.retention_purged_at)return row.channel_id;
    const g=await this.roles.guild(a.guildId);if(!g)throw new AppError('FORBIDDEN','Guild unavailable');
    const me=await g.members.fetchMe({force:true});
    if(!me.permissions.has(PermissionFlagsBits.ManageChannels))throw new AppError('FORBIDDEN','Bot cannot manage channels');
    let ch;
    try{ch=await g.channels.fetch(row.channel_id,{force:true});}
    catch(e){if(typeof e==='object'&&e!==null&&'code'in e&&Number(e.code)===10003)ch=null;else throw e;}
    // Only an exact guild/channel/topic binding is eligible. A missing
    // channel (Discord 10003) is a reconciled successful deletion.
    if(ch&&(ch.guildId!==a.guildId||ch.type!==ChannelType.GuildText||ch.topic!=='rabbit-ticket:'+ticketId))throw new AppError('FORBIDDEN','Ticket channel ownership mismatch');
    await this.store.guard(a);
    const current=await this.store.db.query("SELECT 1 FROM tickets WHERE guild_id=$1 AND id=$2 AND channel_id=$3 AND requester_user_id=$4 AND expires_at<=now() AND subject='[retention expired]' AND retention_purged_at IS NULL",[a.guildId,ticketId,row.channel_id,a.target]);
    if(!current.rowCount)throw new AppError('CONFLICT','Ticket retention state changed');
    if(ch)await ch.delete('Rabbit AI configured ticket retention');
    const confirmed=await this.store.db.query("UPDATE tickets SET retention_purged_at=now(),updated_at=now() WHERE guild_id=$1 AND id=$2 AND channel_id=$3 AND expires_at<=now() AND EXISTS(SELECT 1 FROM action_executions WHERE guild_id=$1 AND action_id=$4 AND lease_token=$5 AND status='executing' AND lease_until>now())",[a.guildId,ticketId,row.channel_id,a.actionId,a.token]);
    if(!confirmed.rowCount)throw new AppError('CONFLICT','Ticket deletion receipt unavailable');
    return row.channel_id;
  }
  private async levelup(a:ActionClaim):Promise<{status:'applied'|'cancelled'|'unknown';ref?:string}>{
    if(a.actor.kind!=='system'||a.actor.id!==a.target||!this.renderLevelup||a.attempt!==1)return {status:'unknown'};
    const d=levelupSchema.parse(a.desired);if(d.level<=d.previousLevel)return {status:'cancelled'};
    const state=async()=>{
      await this.store.guard(a);
      const s=await this.store.db.getGuildSettings(a.guildId),channelId=s?.channels.levelUp;
      if(!s?.features.leveling||!channelId||s.channels.excluded.includes(channelId))return null;
      const row=(await this.store.db.query<{level:number;xp:string;accent_token:string|null;ping_level_up:boolean|null;version:number|null}>(`SELECT l.level,l.xp,r.accent_token,r.ping_level_up,r.version FROM member_levels l JOIN guild_members m USING(guild_id,user_id)
        LEFT JOIN rank_card_settings r USING(guild_id,user_id) WHERE l.guild_id=$1 AND l.user_id=$2 AND m.status='active' AND l.level=$3
        AND EXISTS(SELECT 1 FROM outbox_events e WHERE e.guild_id=l.guild_id AND e.event_id=$4 AND e.type='level.increased' AND e.entity_id=l.user_id AND e.payload->>'level'=l.level::text)`,[a.guildId,a.target,d.level,d.eventId])).rows[0];
      if(!row||!await this.roles.checkChannel(a.guildId,a.target,channelId))return null;
      return {s,channelId,row};
    };
    const before=await state();if(!before)return {status:'cancelled'};
    const g=await this.roles.guild(a.guildId),m=g?await this.roles.member(g,a.target):null;if(!m)return {status:'cancelled'};
    const theme=z.enum(['rose','blue','purple','dark']).safeParse(before.row.accent_token).data??'rose';
    const png=await this.renderLevelup({displayName:m.displayName.slice(0,200),level:d.level,xp:before.row.xp,threshold:(BigInt(d.level)*BigInt(before.s.leveling.thresholdBase)).toString(),theme});
    const c=await this.channel(a,before.channelId),after=await state();
    if(!after||after.s.version!==before.s.version||after.row.version!==before.row.version||after.row.xp!==before.row.xp)return {status:'cancelled'};
    const ping=after.row.ping_level_up??true;
    const msg=await c.send({content:(ping?'<@'+a.target+'> ':'')+'Chúc mừng đạt cấp '+d.level+'!',files:[{attachment:png,name:'rabbit-level-up.png'}],
      nonce:this.nonce(a),enforceNonce:true,allowedMentions:{parse:[],users:ping?[a.target]:[]}});
    return {status:'applied',ref:msg.id};
  }
  async processOne(binding?:ActionBinding):Promise<boolean>{
    const a=await this.store.claim(['welcome.send','ticket.open','ticket.close','confession.publish','event.reminder','ticket.purge','levelup.notify'],binding);if(!a)return false;
    try{
      if(a.type==='event.reminder'){
        const result=await this.reminder(a);
        if(result.status==='cancelled'||result.status==='unknown')await this.finishReminder(a,result.status==='cancelled'?'cancelled':'failed');
        await this.store.finish(a,result.status,result.ref);return true;
      }
      if(a.type==='levelup.notify'){const result=await this.levelup(a);await this.store.finish(a,result.status,result.ref);return true;}
      const ref=a.type==='welcome.send'?await this.welcome(a):a.type==='confession.publish'?await this.confession(a):a.type==='ticket.purge'?await this.purgeTicket(a):await this.ticket(a);
      await this.store.finish(a,a.attempt>1?'reconciled':'applied',ref);
    }catch(error){
      if(['ticket.open','ticket.close','ticket.purge'].includes(a.type)&&a.attempt<3&&!(error instanceof AppError)&&!(error instanceof z.ZodError)){
        await this.store.finish(a,'requested');return true;
      }
      // Discord writes may have succeeded before a network failure. Do not resend or invent receipts.
      try{
        if(a.type==='event.reminder')await this.finishReminder(a,'failed');
        else if(a.type==='ticket.open'||a.type==='ticket.close'){
          const d=ticketSchema.safeParse(a.desired);if(d.success)await this.store.db.query("UPDATE tickets SET status='failed_review',version=version+1,updated_at=now() WHERE guild_id=$1 AND id=$2 AND status IN ('requested','close_requested') AND EXISTS(SELECT 1 FROM action_executions WHERE guild_id=$1 AND action_id=$3 AND lease_token=$4 AND status='executing' AND lease_until>now())",[a.guildId,d.data.ticketId,a.actionId,a.token]);
        }else if(a.type==='confession.publish'){
          const d=confessionSchema.safeParse(a.desired);if(d.success)await this.store.db.query("UPDATE confessions SET status='failed_review',version=version+1 WHERE guild_id=$1 AND id=$2 AND status='approved' AND EXISTS(SELECT 1 FROM action_executions WHERE guild_id=$1 AND action_id=$3 AND lease_token=$4 AND status='executing' AND lease_until>now())",[a.guildId,d.data.confessionId,a.actionId,a.token]);
        }
      }finally{await this.store.finish(a,'unknown');}
    }
    return true;
  }
}
