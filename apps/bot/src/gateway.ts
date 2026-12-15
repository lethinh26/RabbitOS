import {createHash,randomUUID} from 'node:crypto';
import {ChannelType,PermissionFlagsBits,type Message} from 'discord.js';
import {AppError,type GuildSettings} from '@rabbit/contracts';
import {acquireDataFence,type Database} from '@rabbit/database';
import type {RabbitQueue} from '@rabbit/queue';
import {ChatTurnBuffer,ModerationBatcher,PgAnalysisCache,routeMessage,normalizeDetection,redactSensitive,type ChatTurn,type ModerationBatch} from '@rabbit/intelligence';
import {DiscordRoleProvider,messageRevision,taskSchema,type DiscordAiTask,type SourceRef,type AiBridgeProvider,type ContextRows} from '@rabbit/discord';
import {createCommunity} from './commands.js';

type TaskBinding=Pick<DiscordAiTask,'id'|'guildId'|'revision'>;
type ActiveTask={task:DiscordAiTask;turn?:ChatTurn;finishing:boolean};
const refKey=(r:Pick<SourceRef,'guildId'|'channelId'|'messageId'>)=>[r.guildId,r.channelId,r.messageId].join(':');
export class DiscordGateway implements AiBridgeProvider{
  private readonly chat=new ChatTurnBuffer({maxSessions:100});
  private readonly mod=new ModerationBatcher(100);
  private readonly tasks=new Map<string,ActiveTask>();
  private readonly modRefs=new Map<string,{ref:SourceRef;receivedAt:number}>();
  private readonly seen=new Map<string,number>();
  private readonly activity=new Map<string,{time:number;hash:string;repeat:number}>();
  private readonly community;
  constructor(private readonly roles:DiscordRoleProvider,private readonly db:Database,private readonly queue:RabbitQueue,private readonly aiEnabled:boolean,private readonly reportError:()=>void){
    this.community=createCommunity(db,roles);
  }
  private async publicChannel(guildId:string,channelId:string){
    const guild=await this.roles.guild(guildId);
    const c=await guild?.channels.fetch(channelId,{force:true});
    if(!guild||!c||c.guildId!==guildId||c.type!==ChannelType.GuildText||!c.permissionsFor(guild.roles.everyone)?.has([PermissionFlagsBits.ViewChannel,PermissionFlagsBits.ReadMessageHistory]))return null;
    // Deny if channel has per-role/user view restrictions; @everyone alone is not a sufficient audience proof.
    if(c.permissionOverwrites.cache.some(o=>o.deny.has(PermissionFlagsBits.ViewChannel)||o.deny.has(PermissionFlagsBits.ReadMessageHistory)))return null;
    const me=await guild.members.fetchMe({force:true});
    if(!c.permissionsFor(me)?.has([PermissionFlagsBits.ViewChannel,PermissionFlagsBits.ReadMessageHistory,PermissionFlagsBits.SendMessages]))return null;
    return c;
  }
  private enabled(settings:GuildSettings,t:DiscordAiTask):boolean{
    return !!settings.privacy.noticeVersion&&settings.version===t.configVersion&&!settings.channels.excluded.includes(t.channelId)&&
      (t.kind==='chat'?settings.features.chat&&settings.channels.aiChat.includes(t.channelId):settings.features.moderation!=='off'&&settings.channels.moderationEnabled.includes(t.channelId));
  }
  private lookup(b:TaskBinding):ActiveTask|null{
    const item=this.tasks.get(b.id);
    return item&&item.task.guildId===b.guildId&&item.task.revision===b.revision&&item.task.deadlineAt>Date.now()&&!item.finishing?item:null;
  }
  private async validate(item:ActiveTask,includeText=false):Promise<ContextRows|null>{
    const t=item.task;
    if(!this.aiEnabled||!this.lookup(t)||item.turn&&!this.chat.isCurrent(item.turn,Date.now()))return null;
    const settings=await this.db.getGuildSettings(t.guildId);
    if(!settings||!this.enabled(settings,t))return null;
    const deleted=await this.db.query("SELECT 1 FROM deletion_ledger WHERE guild_id=$1 AND (scope_kind='guild' OR user_id=ANY($2::text[])) LIMIT 1",[t.guildId,[...new Set(t.refs.map(r=>r.authorId))]]);
    if(deleted.rowCount)return null;
    const channel=await this.publicChannel(t.guildId,t.channelId);if(!channel)return null;
    const rows=await Promise.all(t.refs.map(async ref=>{
      const m=await channel.messages.fetch({message:ref.messageId,force:true,cache:false});
      if(m.guildId!==t.guildId||m.channelId!==t.channelId||m.author.id!==ref.authorId||m.author.bot||m.webhookId||messageRevision(m)!==ref.revision)throw new AppError('FORBIDDEN','Source revision changed');
      const member=await this.roles.member(channel.guild,ref.authorId);
      if(!member||!channel.permissionsFor(member)?.has([PermissionFlagsBits.ViewChannel,PermissionFlagsBits.ReadMessageHistory]))throw new AppError('FORBIDDEN','Source member no longer authorized');
      return {messageId:m.id,revision:ref.revision,text:includeText?redactSensitive(m.content).slice(0,2000):''};
    }));
    return this.lookup(t)?rows:null;
  }
  async describe(b:TaskBinding){return this.lookup(b)?.task??null;}
  async authorize(b:TaskBinding){const item=this.lookup(b);if(!item)return false;try{return !!await this.validate(item);}catch{return false;}}
  async load(b:TaskBinding){const item=this.lookup(b);if(!item)throw new AppError('FORBIDDEN','Task unavailable');const rows=await this.validate(item,true);if(!rows)throw new AppError('FORBIDDEN','Context unavailable');return rows;}
  async finish(b:TaskBinding,reply:string|null){
    const item=this.lookup(b);if(!item)return false;
    if(item.task.kind==='moderation'&&reply!==null)return false;
    // Revalidate current revision and audience before any external send.
    const rows=await this.validate(item);if(!rows||!this.lookup(b))return false;
    const c=reply!==null?await this.publicChannel(item.task.guildId,item.task.channelId):null;
    if(!this.lookup(b))return false;
    item.finishing=true;
    try{
      if(reply!==null){if(!c)return false;await c.send({content:reply,allowedMentions:{parse:[],repliedUser:false}});}
      return true;
    }finally{this.tasks.delete(b.id);if(item.turn)this.chat.finish(item.turn,Date.now());}
  }
  private async enqueue(task:DiscordAiTask,turn?:ChatTurn){
    if(this.tasks.size>=100)throw new AppError('RATE_LIMITED','Local context full');
    const t=taskSchema.parse(task);
    this.tasks.set(t.id,{task:t,turn,finishing:false});
    try{await this.queue.enqueue({kind:t.kind==='chat'?'ai.chat':'ai.moderation',guildId:t.guildId,schemaVersion:1,deadline:new Date(t.deadlineAt).toISOString(),requestId:t.id,contextRef:t.id,revision:t.revision},t.urgent?1:5);}
    catch(e){this.tasks.delete(t.id);if(turn)this.chat.finish(turn,Date.now());throw e;}
  }
  private async stageModeration(batch:ModerationBatch){
    const s=await this.db.getGuildSettings(batch.guildId);if(!s)return;
    const refs=batch.targets.map(t=>this.modRefs.get(refKey(t))?.ref).filter((r):r is SourceRef=>!!r);
    if(refs.length!==batch.targets.length||!refs.length)return;
    const t:DiscordAiTask={guildId:batch.guildId,channelId:batch.channelId,id:batch.id,kind:'moderation',userId:refs[0]!.authorId,refs,revision:0,configVersion:s.version,deadlineAt:Date.now()+25_000,urgent:batch.urgent};
    if(this.enabled(s,t))await this.enqueue(t);
  }
  async tick(){
    const now=Date.now();
    for(const [id,item] of this.tasks)if(item.task.deadlineAt<=now){this.tasks.delete(id);if(item.turn)this.chat.invalidate(item.task.guildId,item.task.channelId,item.task.refs[0]!.messageId);}
    for(const [key,expiry] of this.seen)if(expiry<=now)this.seen.delete(key);
    for(const [key,value] of this.activity)if(value.time<now-600_000)this.activity.delete(key);
    for(const [key,value] of this.modRefs)if(value.receivedAt<now-60_000)this.modRefs.delete(key);
    for(const turn of this.chat.flushDue(now)){
      try{
        const s=await this.db.getGuildSettings(turn.guildId);if(!s){this.chat.finish(turn,Date.now());continue;}
        const refs=turn.fragments.map(f=>({guildId:f.guildId,channelId:f.channelId,messageId:f.messageId,revision:f.revision,authorId:f.userId,scope:'public_chat' as const,required:true as const}));
        const t:DiscordAiTask={guildId:turn.guildId,id:turn.id,kind:'chat',channelId:turn.channelId,userId:turn.userId,revision:0,configVersion:s.version,refs,deadlineAt:turn.deadlineAt,urgent:false};
        if(this.enabled(s,t))await this.enqueue(t,turn);else this.chat.finish(turn,Date.now());
      }catch{this.chat.finish(turn,Date.now());this.reportError();}
    }
    for(const b of this.mod.flushDue(now))try{await this.stageModeration(b);}catch{this.reportError();}
  }
  async invalidate(guildId:string,channelId:string,messageId:string,revision?:number){
    this.chat.invalidate(guildId,channelId,messageId,revision);this.mod.invalidate(guildId,channelId,messageId,revision);
    this.modRefs.delete(refKey({guildId,channelId,messageId}));
    for(const [id,item] of this.tasks)if(item.task.guildId===guildId&&item.task.channelId===channelId&&item.task.refs.some(r=>r.messageId===messageId&&(revision===undefined||r.revision!==revision)))this.tasks.delete(id);
    await new PgAnalysisCache(this.db).invalidateSource(guildId,messageId);
  }
  purge(guildId:string,userId?:string){
    this.chat.purge(guildId,userId);
    for(const [id,item] of this.tasks)if(item.task.guildId===guildId&&(!userId||item.task.refs.some(r=>r.authorId===userId)))this.tasks.delete(id);
    for(const [id,item] of this.modRefs)if(item.ref.guildId===guildId&&(!userId||item.ref.authorId===userId)){this.mod.invalidate(guildId,item.ref.channelId,item.ref.messageId);this.modRefs.delete(id);}
    for(const [id] of this.activity)if(id.startsWith(guildId+':')&&(!userId||id===guildId+':'+userId))this.activity.delete(id);
    // The dedupe keys do not carry author IDs; evict the guild slice conservatively.
    for(const [id] of this.seen)if(id.startsWith(guildId+':'))this.seen.delete(id);
  }
  private async triage(ref:SourceRef,settings:GuildSettings,origin:'deterministic'|'semantic'){
    await this.db.transaction(async client=>{
      await acquireDataFence(client,ref.guildId,[ref.authorId]);
      await client.query('SELECT 1 FROM guild_members WHERE guild_id=$1 AND user_id=$2 FOR UPDATE',[ref.guildId,ref.authorId]);
      const existing=await client.query("SELECT 1 FROM incident_evidence_digests WHERE guild_id=$1 AND target_user_id=$2 AND digest=encode(sha256(convert_to($3::text||':'||$4::text,'UTF8')),'hex')",[ref.guildId,ref.authorId,ref.channelId,ref.messageId]);if(existing.rowCount)return;
      const id=randomUUID();
      await client.query("INSERT INTO moderation_cases(guild_id,id,target_user_id,origin,status,channel_id,verdict) VALUES($1,$2,$3,$4,'pending',$5,'uncertain')",[ref.guildId,id,ref.authorId,origin,ref.channelId]);
      await client.query('INSERT INTO incident_evidence_keys(guild_id,target_user_id,channel_id,message_id,case_id) VALUES($1,$2,$3,$4,$5)',[ref.guildId,ref.authorId,ref.channelId,ref.messageId,id]);
      await client.query("INSERT INTO report_evidence(guild_id,case_id,message_id,channel_id,revision,expires_at) VALUES($1,$2,$3,$4,$5,$6)",[ref.guildId,id,ref.messageId,ref.channelId,ref.revision,new Date(Date.now()+settings.privacy.evidenceAfterResolutionDays*86400000)]);
    });
  }
  async message(m:Message){
    if(!m.inGuild()||m.author.bot||m.webhookId||!m.content||!m.member||m.channel.isThread())return;
    const guildId=m.guildId,userId=m.author.id,channelId=m.channelId;
    if((await this.db.query("SELECT 1 FROM deletion_ledger WHERE guild_id=$1 AND (scope_kind='guild' OR user_id=$2) LIMIT 1",[guildId,userId])).rowCount)return;
    const s=await this.db.getGuildSettings(guildId);if(!s||s.channels.excluded.includes(channelId))return;
    const xp=s.features.leveling&&s.channels.xpEnabled.includes(channelId),chat=s.features.chat&&s.channels.aiChat.includes(channelId),mod=s.features.moderation!=='off'&&s.channels.moderationEnabled.includes(channelId);
    const engagement=(await this.db.query<{module:string}>("SELECT module FROM engagement_settings WHERE guild_id=$1 AND enabled AND $2=ANY(channel_ids) AND module IN ('afk','counting')",[guildId,channelId])).rows.map(r=>r.module);
    if(!xp&&!chat&&!mod&&!engagement.length)return;
    const now=Date.now(),seenKey=guildId+':'+m.id;
    if(this.seen.has(seenKey)||this.seen.size>=5000)return;this.seen.set(seenKey,now+600_000);
    const activityKey=guildId+':'+userId,hash=createHash('sha256').update(normalizeDetection(m.content)).digest('hex'),prev=this.activity.get(activityKey);
    if(!prev&&this.activity.size>=5000)return;
    const repeat=prev&&prev.hash===hash&&now-prev.time<60_000?prev.repeat+1:1;
    const flood=!!prev&&now-prev.time<500;
    this.activity.set(activityKey,{time:now,hash,repeat});
    const botId=this.roles.client.user?.id;
    const addressed=!!botId&&m.mentions.users.has(botId),text=botId?m.content.replace(new RegExp('<@!?'+botId+'>','g'),'').trim():m.content;
    const base={guildId,userId,channelId,messageId:m.id,revision:messageRevision(m),text,receivedAt:now,addressed,flood,repeated:repeat>2,excessiveMentions:m.mentions.users.size+m.mentions.roles.size>5};
    const result=routeMessage({...base,activeFollowup:chat&&this.chat.hasActiveSession(base,now)},{chatEnabled:chat,moderationMode:s.features.moderation,xpEnabled:xp,chatChannel:chat,moderationChannel:mod});
    await this.db.upsertMember({guildId,userId,roleIds:[...m.member.roles.cache.keys()],status:'active'});
    if(engagement.includes('counting')&&/^[1-9][0-9]{0,18}$/.test(m.content.trim())){
      try{
        const count=await this.community.countMessage({guildId,userId,channelId,messageId:m.id,value:m.content.trim()});
        if(!count.duplicate)await m.reply({content:count.accepted?'✓ Số tiếp theo: '+count.expected:'Số cần nhập: '+count.expected,allowedMentions:{parse:[],repliedUser:false}});
      }catch{this.reportError();}
    }
    if(engagement.includes('afk')){
      for(const target of [...m.mentions.users.values()].filter(u=>!u.bot&&u.id!==userId).slice(0,3)){
        try{
          const current=await this.roles.getMembership(guildId,target.id);
          if(!current||!await this.roles.checkChannel(guildId,target.id,channelId))continue;
          await this.db.upsertMember({guildId,userId:target.id,roleIds:current.roleIds,status:'active'});
          const afk=await this.community.checkAfkMention({guildId,userId,channelId,messageId:m.id,targetId:target.id});
          if(afk.notify)await m.reply({content:'Một thành viên được nhắc đến hiện đang AFK.',allowedMentions:{parse:[],repliedUser:false}});
        }catch{this.reportError();}
      }
    }
    if(result.xpEligible&&text.trim().length>=3&&!text.startsWith('!')&&!text.startsWith('*')&&repeat===1)await this.community.awardXp({guildId,userId,channelId,messageId:m.id,eligible:true});
    if(result.chat==='local'){
      // Never disclose personal economy/report/memory data to a public channel.
      if(result.intent==='faq')await m.reply({content:'Xem nội quy đã công bố trong dashboard Rabbit AI.',allowedMentions:{parse:[],repliedUser:false}});
      else if(result.intent==='rank'||result.intent==='balance'||result.intent==='report_status'||result.intent==='memory')await m.reply({content:'Hãy sử dụng lệnh Discord hoặc dashboard để xem dữ liệu của bạn riêng tư.',allowedMentions:{parse:[],repliedUser:false}});
    }
    const ref:SourceRef={guildId,channelId,messageId:m.id,revision:base.revision,authorId:userId,scope:'public_chat',required:true};
    if(result.moderation==='deterministic'||result.moderation==='urgent')await this.triage(ref,s,result.moderation==='deterministic'?'deterministic':'semantic');
    if(!this.aiEnabled||!s.privacy.noticeVersion||(result.chat!=='buffer'&&result.moderation!=='batch'&&result.moderation!=='urgent')||!await this.publicChannel(guildId,channelId))return;
    // Store only a bounded reference marker in memory. Fresh text is read by the
    // signed broker on demand, not retained by the local turn buffer.
    if(result.chat==='buffer'&&text.trim())this.chat.push({...base,text:'[message reference]'},now);
    if(result.moderation==='batch'||result.moderation==='urgent'){
      if(this.modRefs.size>=1000)return;this.modRefs.set(refKey(ref),{ref,receivedAt:now});
      const batch=this.mod.push({guildId,channelId,messageId:m.id,revision:base.revision,receivedAt:now,urgent:result.moderation==='urgent'},now);
      if(batch)await this.stageModeration(batch);
    }
  }
}
