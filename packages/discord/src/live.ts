import {Client,GatewayIntentBits,PermissionFlagsBits,ChannelType,Options,Partials,type Guild,type GuildMember,type Role} from 'discord.js';
import {AppError, snowflakeSchema, type GuildSettings} from '@rabbit/contracts';
import {resolveGuildPermissions,assertModerationHierarchy} from '@rabbit/security';
import type {Database} from '@rabbit/database';
import type {BrokerProvider,EvidenceCheck,HierarchyCheck,GuildMembership} from './broker.js';

export function createDiscordClient(options:{messageContent:boolean;guildMembers:boolean}):Client {
  const intents=[GatewayIntentBits.Guilds,GatewayIntentBits.GuildMessages];
  if(options.messageContent)intents.push(GatewayIntentBits.MessageContent);
  if(options.guildMembers)intents.push(GatewayIntentBits.GuildMembers);
  return new Client({intents,partials:[Partials.Message,Partials.Channel],allowedMentions:{parse:[],repliedUser:false},rest:{timeout:8000},
    makeCache:Options.cacheWithLimits({...Options.DefaultMakeCacheSettings,MessageManager:0,PresenceManager:0,ReactionManager:0,ReactionUserManager:0})});
}
export const messageRevision=(message:{editedTimestamp:number|null}):number=>message.editedTimestamp??0;

const privilegedRoleFlags=[
  PermissionFlagsBits.Administrator,PermissionFlagsBits.ManageGuild,PermissionFlagsBits.ManageRoles,
  PermissionFlagsBits.ManageChannels,PermissionFlagsBits.BanMembers,PermissionFlagsBits.KickMembers,
  PermissionFlagsBits.ModerateMembers,PermissionFlagsBits.ManageMessages,PermissionFlagsBits.ManageWebhooks,
  PermissionFlagsBits.ManageThreads,PermissionFlagsBits.MentionEveryone,PermissionFlagsBits.ViewAuditLog,
  PermissionFlagsBits.ManageEvents,PermissionFlagsBits.ManageNicknames,
];
export function isSafeAssignableRole(role:Pick<Role,'managed'|'id'|'permissions'>,guildId:string):boolean {
  return !role.managed&&role.id!==guildId&&!privilegedRoleFlags.some(flag=>role.permissions.has(flag));
}
function missing(error:unknown):boolean {
  if(typeof error!=='object'||error===null||!('code' in error))return false;
  return [10004,10007,10008,10003,50001,50013].includes(Number(error.code));
}
export class DiscordRoleProvider implements BrokerProvider {
  constructor(readonly client:Client,readonly db:Database){}
  async guild(guildId:string):Promise<Guild|null>{
    snowflakeSchema.parse(guildId);
    if(!this.client.isReady()||!this.client.guilds.cache.has(guildId))return null;
    const row=await this.db.query<{active:boolean}>("SELECT active FROM guilds WHERE id=$1 AND NOT EXISTS(SELECT 1 FROM deletion_ledger d WHERE d.guild_id=$1 AND d.scope_kind='guild')",[guildId]);
    if(!row.rows[0]?.active)return null;
    try{
      const guild=await this.client.guilds.fetch({guild:guildId,force:true});
      if(!guild.available)return null;
      await guild.roles.fetch();
      return guild;
    }catch(error){if(missing(error))return null;throw error;}
  }
  async member(guild:Guild,userId:string):Promise<GuildMember|null>{
    snowflakeSchema.parse(userId);
    const erased=await this.db.query("SELECT 1 FROM deletion_ledger WHERE guild_id=$1 AND (scope_kind='guild' OR user_id=$2) LIMIT 1",[guild.id,userId]);
    if(erased.rowCount)return null;
    try {
      const member=await guild.members.fetch({user:userId,force:true,cache:false});
      return member.guild.id===guild.id&&member.id===userId&&!member.user.bot?member:null;
    }catch(error){if(missing(error))return null;throw error;}
  }
  async getMembership(guildId:string,userId:string):Promise<GuildMembership|null>{
    const guild=await this.guild(guildId);
    if(!guild)return null;
    const member=await this.member(guild,userId);
    if(!member)return null;
    const erased=await this.db.query("SELECT 1 FROM deletion_ledger WHERE guild_id=$1 AND (scope_kind='guild' OR user_id=$2) LIMIT 1",[guildId,userId]);
    if(erased.rowCount)return null;
    const roleIds=[...member.roles.cache.keys()];
    const grants=await this.db.query<{role_id:string;permission:string}>(
      'SELECT role_id,permission FROM staff_permissions WHERE guild_id=$1 AND role_id=ANY($2::text[])',[guildId,roleIds]);
    const owner=guild.ownerId===member.id;
    const permissions=resolveGuildPermissions({owner,activeMember:true,roleIds,grants:grants.rows.map(r=>({roleId:r.role_id,permission:r.permission}))});
    return {guildId,userId,name:guild.name.slice(0,100),owner,roleIds,permissions};
  }
  async listGuilds(userId:string):Promise<GuildMembership[]>{
    snowflakeSchema.parse(userId);
    if(!this.client.isReady())throw new AppError('UNAVAILABLE','Discord gateway unavailable');
    const ids=[...this.client.guilds.cache.keys()];
    if(ids.length>100)throw new AppError('UNAVAILABLE','Guild listing limit exceeded');
    const memberships:GuildMembership[]=[];
    // Deliberately bounded: small batches of current REST checks, not member enumeration.
    for(let i=0;i<ids.length;i+=4){
      const results=await Promise.all(ids.slice(i,i+4).map(id=>this.getMembership(id,userId)));
      for(const result of results)if(result)memberships.push(result);
    }
    return memberships;
  }
  async checkEvidence(input:EvidenceCheck):Promise<boolean>{
    const guild=await this.guild(input.guildId);
    if(!guild)return false;
    const member=await this.member(guild,input.userId);
    if(!member)return false;
    const erased=await this.db.query("SELECT 1 FROM deletion_ledger WHERE guild_id=$1 AND (scope_kind='guild' OR user_id=$2) LIMIT 1",[guild.id,input.targetUserId]);
    if(erased.rowCount)return false;
    try {
      const channel=await guild.channels.fetch(input.channelId,{force:true});
      if(!channel||channel.guildId!==input.guildId||!channel.isTextBased()||!('messages' in channel))return false;
      const me=await guild.members.fetchMe({force:true});
      const required=[PermissionFlagsBits.ViewChannel,PermissionFlagsBits.ReadMessageHistory];
      if(!channel.permissionsFor(member)?.has(required)||!channel.permissionsFor(me)?.has(required))return false;
      if(channel.type===ChannelType.PrivateThread){
        // Explicit membership on both sides; a broad moderator grant alone does not authorize disclosure.
        const participants=await Promise.all([channel.members.fetch(member.id),channel.members.fetch(me.id)]);
        if(!participants[0]||!participants[1])return false;
      }
      const message=await channel.messages.fetch({message:input.messageId,force:true,cache:false});
      return message.guildId===input.guildId&&message.channelId===input.channelId&&message.author.id===input.targetUserId&&messageRevision(message)===input.revision;
    }catch(error){if(missing(error))return false;throw error;}
  }
  async checkHierarchy(input:HierarchyCheck):Promise<boolean>{
    const guild=await this.guild(input.guildId);
    if(!guild)return false;
    const [actor,target,bot]=await Promise.all([this.member(guild,input.userId),this.member(guild,input.targetId),guild.members.fetchMe({force:true})]);
    if(!actor||!target)return false;
    try{
      assertModerationHierarchy({actorId:actor.id,targetId:target.id,actorIsOwner:guild.ownerId===actor.id,targetIsOwner:guild.ownerId===target.id,
        actorPosition:actor.roles.highest.position,targetPosition:target.roles.highest.position,botPosition:bot.roles.highest.position,
        botCanAct:bot.permissions.has(PermissionFlagsBits.ManageRoles)&&target.manageable});
      return true;
    }catch{return false;}
  }
  async checkChannel(guildId:string,userId:string,channelId:string):Promise<boolean>{
    const guild=await this.guild(guildId);if(!guild)return false;
    const member=await this.member(guild,userId);if(!member)return false;
    try{
      const channel=await guild.channels.fetch(channelId,{force:true});
      if(!channel||channel.guildId!==guildId||!channel.isTextBased())return false;
      const me=await guild.members.fetchMe({force:true});
      const required=[PermissionFlagsBits.ViewChannel,PermissionFlagsBits.ReadMessageHistory];
      if(!channel.permissionsFor(member)?.has(required)||!channel.permissionsFor(me)?.has(required))return false;
      if(channel.type===ChannelType.PrivateThread){
        const participants=await Promise.all([channel.members.fetch(member.id),channel.members.fetch(me.id)]);
        if(!participants[0]||!participants[1])return false;
      }
      return true;
    }catch(error){if(missing(error))return false;throw error;}
  }
  async checkAssignableRole(guildId:string,actorId:string,roleId:string):Promise<boolean>{
    snowflakeSchema.parse(roleId);
    const guild=await this.guild(guildId);if(!guild)return false;
    const [member,bot,access]=await Promise.all([this.member(guild,actorId),guild.members.fetchMe({force:true}),this.getMembership(guildId,actorId)]);
    const role=guild.roles.cache.get(roleId);
    return Boolean(member&&role&&access&&(access.permissions.includes('guild.permissions')||access.permissions.includes('guild.configure'))&&
      (access.owner||member.permissions.has(PermissionFlagsBits.ManageRoles))&&bot.permissions.has(PermissionFlagsBits.ManageRoles)&&
      isSafeAssignableRole(role,guildId)&&role.comparePositionTo(bot.roles.highest)<0&&
      (access.owner||role.comparePositionTo(member.roles.highest)<0));
  }
}

export interface RankRolePlan {add:string[];remove:string[]}
export function planRankRoles(level:number,configured:GuildSettings['roles']['rankRewards'],current:ReadonlySet<string>):RankRolePlan{
  if(!Number.isSafeInteger(level)||level<1)throw new Error('Invalid level');
  const matches=configured.filter(r=>r.level<=level).sort((a,b)=>b.level-a.level);
  const desired=matches[0]?.roleId;
  const known=new Set(configured.map(r=>r.roleId));
  return {add:desired&&!current.has(desired)?[desired]:[],remove:[...current].filter(id=>known.has(id)&&id!==desired)};
}
export interface RoleState {current:ReadonlySet<string>;allowed:ReadonlySet<string>}
export function planJailApply(state:RoleState,jailRole:string,memberRole:string|null):RankRolePlan{
  if(!state.allowed.has(jailRole)||memberRole===jailRole||memberRole&&state.current.has(memberRole)&&!state.allowed.has(memberRole))throw new AppError('FORBIDDEN','Jail role configuration is not safe');
  return {add:state.current.has(jailRole)?[]:[jailRole],remove:memberRole&&state.current.has(memberRole)?[memberRole]:[]};
}
export function planJailRelease(state:RoleState,jailRole:string,memberRole:string|null,confirmedRemoved:readonly string[]):RankRolePlan{
  if(!state.allowed.has(jailRole)||memberRole===jailRole)throw new AppError('FORBIDDEN','Jail role configuration is not safe');
  // Never restore a role absent from the confirmed removal ledger, or one no longer authorized.
  const add=memberRole&&confirmedRemoved.includes(memberRole)&&state.allowed.has(memberRole)&&!state.current.has(memberRole)?[memberRole]:[];
  return {add,remove:state.current.has(jailRole)?[jailRole]:[]};
}
export class DiscordRoleAdapter {
  constructor(private readonly provider:DiscordRoleProvider){}
  async snapshot(guildId:string,userId:string):Promise<{member:GuildMember;state:RoleState}>{
    const guild=await this.provider.guild(guildId);
    if(!guild)throw new AppError('UNAVAILABLE','Discord guild unavailable');
    const [member,me]=await Promise.all([this.provider.member(guild,userId),guild.members.fetchMe({force:true})]);
    if(!member||guild.ownerId===userId||!member.manageable||!me.permissions.has(PermissionFlagsBits.ManageRoles))throw new AppError('FORBIDDEN','Discord role hierarchy prevents action');
    const staff=await this.provider.db.query<{role_id:string}>('SELECT DISTINCT role_id FROM staff_permissions WHERE guild_id=$1',[guildId]);
    const protectedRoles=new Set(staff.rows.map(row=>row.role_id));
    const allowed=new Set([...guild.roles.cache.values()].filter(role=>role.comparePositionTo(me.roles.highest)<0&&isSafeAssignableRole(role,guildId)&&!protectedRoles.has(role.id)).map(role=>role.id));
    return {member,state:{current:new Set(member.roles.cache.keys()),allowed}};
  }
  async change(guildId:string,userId:string,roleId:string,operation:'add'|'remove',guard:()=>Promise<void>):Promise<boolean>{
    // Re-fetch member and roles before every mutation; never replace the entire role set.
    const {member,state}=await this.snapshot(guildId,userId);
    if(!state.allowed.has(roleId))throw new AppError('FORBIDDEN','Discord role is not safe to change');
    if(operation==='add'&&state.current.has(roleId)||operation==='remove'&&!state.current.has(roleId))return false;
    await guard();
    if(operation==='add')await member.roles.add(roleId,'Rabbit AI reconciliation');
    else await member.roles.remove(roleId,'Rabbit AI reconciliation');
    return true;
  }
}
