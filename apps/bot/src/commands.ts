import {SlashCommandBuilder,ContextMenuCommandBuilder,ApplicationCommandType,ModalBuilder,ActionRowBuilder,TextInputBuilder,TextInputStyle,MessageFlags,type SlashCommandOptionsOnlyBuilder,type Interaction,type ChatInputCommandInteraction,type Message} from 'discord.js';
import {randomUUID} from 'node:crypto';
import {AppError,type Actor,type Permission} from '@rabbit/contracts';
import {CommunityService,type EvidenceRef} from '@rabbit/community';
import type {Database} from '@rabbit/database';
import {DiscordRoleProvider,messageRevision} from '@rabbit/discord';
import {renderRankCard} from '@rabbit/renderer';

const simple=(name:string,description:string)=>new SlashCommandBuilder().setName(name).setDescription(description);
const text=(b:SlashCommandBuilder|SlashCommandOptionsOnlyBuilder,name:string,desc:string,max=2000)=>b.addStringOption(o=>o.setName(name).setDescription(desc).setMaxLength(max).setRequired(true));
const target=(b:SlashCommandBuilder)=>b.addUserOption(o=>o.setName('member').setDescription('Thành viên').setRequired(true));
export const commands=[
  simple('rank','Xem cấp độ và XP'),simple('level','Xem cấp độ và XP'),simple('leaderboard','Bảng xếp hạng'),simple('balance','Xem số dư Rabbit Coin'),
  simple('daily','Nhận thưởng hàng ngày'),simple('shop','Danh sách vật phẩm'),simple('inventory','Kho vật phẩm'),
  text(simple('buy','Mua vật phẩm bằng Rabbit Coin'),'item','Mã vật phẩm',128),
  simple('reports','Danh sách báo cáo của bạn'),text(simple('report-status','Xem trạng thái báo cáo'),'id','Mã báo cáo',128),
  text(simple('analyze-case','Yêu cầu phân tích AI riêng tư'),'id','Mã vụ việc',128),
  text(text(target(simple('report','Báo cáo tin nhắn')),'evidence','Liên kết tin nhắn',256),'reason','Lý do'),
  text(text(text(target(simple('warn','Cảnh cáo có bằng chứng')),'evidence','Liên kết tin nhắn',256),'rule','Mã quy tắc',128),'reason','Lý do'),
  simple('warnlist','Xem cảnh cáo của bạn'),text(text(simple('delwarn','Thu hồi cảnh cáo'),'id','Mã cảnh cáo',128),'reason','Lý do'),
  text(target(simple('jail','Yêu cầu jail có thời hạn')).addIntegerOption(o=>o.setName('minutes').setDescription('Thời hạn (phút)').setRequired(true).addChoices(...[5,15,30,60,120,300,720,1440,2880,10080].map(n=>({name:String(n),value:n})))),'reason','Lý do'),
  text(text(simple('unjail','Yêu cầu giải phóng jail'),'id','Mã jail',128),'reason','Lý do'),
  text(text(simple('appeal','Gửi kháng nghị'),'id','Mã báo cáo',128),'reason','Lý do'),
  simple('appeals','Danh sách kháng nghị'),simple('dashboard','Mở Rabbit AI dashboard'),
  simple('afk','Cập nhật trạng thái AFK').addBooleanOption(o=>o.setName('enabled').setDescription('Bật hoặc tắt AFK').setRequired(true)),
  simple('interaction-optout','Tùy chọn tương tác').addBooleanOption(o=>o.setName('enabled').setDescription('Từ chối tương tác').setRequired(true)),
  target(simple('hug','Gửi một cái ôm')),target(simple('pet','Tương tác pet')),target(simple('avatar','Xem thông tin avatar')),
  text(simple('ticket','Mở ticket hỗ trợ'),'subject','Chủ đề',150),
  simple('tickets','Xem ticket của bạn'),
  text(simple('ticket-close','Đóng ticket'),'id','Mã ticket',128).addIntegerOption(o=>o.setName('version').setDescription('Phiên bản ticket').setMinValue(1).setRequired(true)),
  text(simple('confession','Gửi confession để duyệt'),'content','Nội dung').addBooleanOption(o=>o.setName('consent').setDescription('Đồng ý gửi nội dung để staff duyệt').setRequired(true)),
  text(simple('event-join','Đăng ký sự kiện'),'id','Mã sự kiện',128).addBooleanOption(o=>o.setName('reminder').setDescription('Đồng ý nhắc lịch').setRequired(true)),
  text(simple('poll-vote','Bình chọn'),'id','Mã bình chọn',128).addIntegerOption(o=>o.setName('choice').setDescription('Chỉ số lựa chọn (từ 0)').setMinValue(0).setMaxValue(9).setRequired(true)),
  text(simple('giveaway-enter','Tham gia giveaway'),'id','Mã giveaway',128),text(simple('giveaway-claim','Nhận thưởng giveaway'),'id','Mã giveaway',128),
  text(simple('trivia-answer','Trả lời câu hỏi'),'id','Mã trò chơi',128).addIntegerOption(o=>o.setName('choice').setDescription('Chỉ số đáp án (từ 0)').setMinValue(0).setMaxValue(9).setRequired(true)),
  simple('activities','Xem sự kiện và trò chơi'),
  new ContextMenuCommandBuilder().setName('Báo cáo tin nhắn').setType(ApplicationCommandType.Message)
].map(c=>c.toJSON());

export function createCommunity(db:Database,roles:DiscordRoleProvider){
  return new CommunityService(db,async(actor,permission,targetId)=>{
    const m=await roles.getMembership(actor.guildId,actor.id);
    if(!m||!m.permissions.includes(permission))throw new AppError('FORBIDDEN','Không có quyền');
    if(targetId&&targetId!==actor.id&&['warnings.write','jail.write','reports.review','levels.adjust','economy.adjust','appeals.review'].includes(permission)&&!await roles.checkHierarchy({guildId:actor.guildId,userId:actor.id,targetId}))throw new AppError('FORBIDDEN','Không đủ quyền theo thứ bậc Discord');
    if(targetId&&targetId!==actor.id&&!await roles.getMembership(actor.guildId,targetId))throw new AppError('NOT_FOUND','Thành viên không tồn tại');
  },async(actor,targetId,refs)=>{
    for(const r of refs)if(!await roles.checkEvidence({guildId:actor.guildId,userId:actor.id,targetUserId:targetId,...r}))throw new AppError('FORBIDDEN','Không thể xác minh bằng chứng');
  },async(actor,ruleId)=>{
    const r=(await db.query<{version:number;rules:unknown[]}>("SELECT version,rules FROM rule_versions WHERE guild_id=$1 AND status='active'",[actor.guildId])).rows[0];
    if(!r||!r.rules.some(x=>x&&typeof x==='object'&&'id'in x&&x.id===ruleId&&'enabled'in x&&x.enabled===true))throw new AppError('CONFLICT','Quy tắc chưa được kích hoạt');return r.version;
  },undefined,async(actor,channelId)=>{if(!await roles.checkChannel(actor.guildId,actor.id,channelId))throw new AppError('FORBIDDEN','Không thể truy cập kênh');});
}
export async function actorFor(roles:DiscordRoleProvider,db:Database,guildId:string,userId:string,permission?:Permission):Promise<Actor>{
  const member=await roles.getMembership(guildId,userId);
  if(!member||permission&&!member.permissions.includes(permission))throw new AppError('FORBIDDEN','Không có quyền');
  await db.upsertMember({guildId,userId,roleIds:member.roleIds,status:'active'});
  return {guildId,id:userId,kind:member.owner?'owner':member.permissions.includes('guild.configure')?'admin':member.permissions.includes('reports.review')?'staff':'member'};
}
async function evidenceFromLink(roles:DiscordRoleProvider,actor:Actor,targetId:string,link:string):Promise<EvidenceRef>{
  const p=/^https:\/\/discord(?:app)?\.com\/channels\/([1-9]\d{0,19})\/([1-9]\d{0,19})\/([1-9]\d{0,19})$/.exec(link);
  if(!p||p[1]!==actor.guildId)throw new AppError('VALIDATION','Liên kết không thuộc máy chủ hiện tại');
  const guild=await roles.guild(actor.guildId);const channel=await guild?.channels.fetch(p[2]!,{force:true});
  if(!channel?.isTextBased()||!('messages'in channel))throw new AppError('FORBIDDEN','Không thể truy cập tin nhắn');
  const m=await channel.messages.fetch({message:p[3]!,cache:false,force:true});
  const ref={channelId:m.channelId,messageId:m.id,revision:messageRevision(m)};
  if(!await roles.checkEvidence({guildId:actor.guildId,userId:actor.id,targetUserId:targetId,...ref}))throw new AppError('FORBIDDEN','Không thể xác minh bằng chứng');
  return ref;
}
const summary=(value:unknown)=>JSON.stringify(value,null,2).slice(0,1700);
const safeError=(e:unknown)=>e instanceof AppError&&e.code==='FORBIDDEN'?'Bạn không có quyền thực hiện thao tác này.':e instanceof AppError&&e.code==='NOT_FOUND'?'Không tìm thấy dữ liệu.':e instanceof AppError&&e.code==='CONFLICT'?'Trạng thái đã thay đổi hoặc thao tác không hợp lệ.':e instanceof AppError&&e.code==='VALIDATION'?'Dữ liệu không hợp lệ.':'Không thể thực hiện lúc này. Vui lòng thử lại.';
export class DiscordCommands {
  private readonly pending=new Map<string,{guildId:string;userId:string;targetId:string;ref:EvidenceRef;expiresAt:number}>();
  constructor(private readonly db:Database,private readonly roles:DiscordRoleProvider,private readonly community:CommunityService,private readonly baseUrl:string,
    private readonly reportTasks?:{submit(i:ChatInputCommandInteraction):Promise<void>}){}
  purge(guildId:string,userId?:string){
    for(const [id,p] of this.pending)if(p.guildId===guildId&&(!userId||p.userId===userId||p.targetId===userId))this.pending.delete(id);
  }
  async handle(i:Interaction):Promise<void>{
    if(!i.inGuild()||i.user.bot||!i.guildId)return;
    if((await this.db.query("SELECT 1 FROM deletion_ledger WHERE guild_id=$1 AND (scope_kind='guild' OR user_id=$2) LIMIT 1",[i.guildId,i.user.id])).rowCount)return;
    if(i.isMessageContextMenuCommand()&&i.commandName==='Báo cáo tin nhắn'){
      for(const [id,p] of this.pending)if(p.expiresAt<=Date.now())this.pending.delete(id);
      const m=i.targetMessage as Message;
      if(this.pending.size>=500||m.guildId!==i.guildId||m.author.bot){await i.reply({content:'Không thể báo cáo tin nhắn này.',flags:MessageFlags.Ephemeral});return;}
      if((await this.db.query("SELECT 1 FROM deletion_ledger WHERE guild_id=$1 AND (scope_kind='guild' OR user_id=$2) LIMIT 1",[i.guildId,m.author.id])).rowCount)return;
      const id=randomUUID();this.pending.set(id,{guildId:i.guildId,userId:i.user.id,targetId:m.author.id,ref:{channelId:m.channelId,messageId:m.id,revision:messageRevision(m)},expiresAt:Date.now()+300000});
      const field=new TextInputBuilder().setCustomId('reason').setLabel('Lý do báo cáo').setStyle(TextInputStyle.Paragraph).setMaxLength(2000).setRequired(true);
      await i.showModal(new ModalBuilder().setCustomId('rabbit-report:'+id).setTitle('Báo cáo tin nhắn').addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(field)));return;
    }
    if(i.isModalSubmit()&&i.customId.startsWith('rabbit-report:')){
      await i.deferReply({flags:MessageFlags.Ephemeral});
      try{
        const id=i.customId.slice(14),p=this.pending.get(id);
        if(!p||p.expiresAt<=Date.now()||p.userId!==i.user.id||p.guildId!==i.guildId)throw new AppError('FORBIDDEN','Phiên đã hết hạn');
        this.pending.delete(id);
        const actor=await actorFor(this.roles,this.db,p.guildId,p.userId,'reports.create');await actorFor(this.roles,this.db,p.guildId,p.targetId);
        const r=await this.community.createReport(actor,{targetId:p.targetId,evidenceRefs:[p.ref],reason:i.fields.getTextInputValue('reason'),idempotencyKey:'discord:'+i.id});
        await i.editReply({content:'Đã tiếp nhận báo cáo '+r.id,allowedMentions:{parse:[]}});
      }catch(e){await i.editReply(safeError(e));}return;
    }
    if(!i.isChatInputCommand())return;
    await i.deferReply({flags:MessageFlags.Ephemeral});
    if(i.commandName==='analyze-case'){
      try{if(!this.reportTasks)throw new AppError('UNAVAILABLE','AI unavailable');await this.reportTasks.submit(i);}
      catch(e){await i.editReply(safeError(e));}
      return;
    }
    if(i.commandName==='rank'){
      try{
        const actor=await actorFor(this.roles,this.db,i.guildId,i.user.id,'levels.read');
        const level=await this.community.getLevel(actor);
        const rankSettings=await this.community.getRankCardSettings(actor);
        const png=await renderRankCard({displayName:i.user.displayName.slice(0,200),level:level.level,xp:level.xp,threshold:level.threshold,theme:rankSettings.theme});
        // Rendering can take time; do not return a card after membership or permissions are revoked.
        if(!(await this.roles.getMembership(actor.guildId,actor.id))?.permissions.includes('levels.read'))throw new AppError('FORBIDDEN','Không có quyền');
        await i.editReply({content:'Thẻ cấp độ của bạn',files:[{attachment:png,name:'rabbit-rank.png'}],allowedMentions:{parse:[]}});
      }catch(e){await i.editReply(safeError(e));}
      return;
    }
    try{await i.editReply({content:(await this.execute(i)).slice(0,1900),allowedMentions:{parse:[]}});}
    catch(e){await i.editReply(safeError(e));}
  }
  private async execute(i:ChatInputCommandInteraction):Promise<string>{
    if(!i.guildId)throw new AppError('FORBIDDEN','Guild required');
    const a=await actorFor(this.roles,this.db,i.guildId,i.user.id),o=i.options,c=this.community,key='discord:'+i.id;
    const id=()=>o.getString('id',true),reason=()=>o.getString('reason',true);
    const selected=async()=>{const user=o.getUser('member',true);await actorFor(this.roles,this.db,a.guildId,user.id);return user.id;};
    switch(i.commandName){
      case 'rank':case 'level':return summary(await c.getLevel(a));
      case 'leaderboard':return summary((await c.leaderboard(a,10)).items);
      case 'balance':return (await c.getBalance(a)).balance+' Rabbit Coin';
      case 'daily':return summary(await c.claimDaily(a,{idempotencyKey:key}));
      case 'shop':return summary(await c.listShop(a));
      case 'inventory':return summary(await c.listInventory(a));
      case 'buy':return summary(await c.purchase(a,{itemId:o.getString('item',true),idempotencyKey:key}));
      case 'reports':return summary((await c.listReports(a,10)).items);
      case 'report-status':return summary(await c.getReport(a,id()));
      case 'report':case 'warn':{
        const targetId=await selected(),ref=await evidenceFromLink(this.roles,a,targetId,o.getString('evidence',true));
        if(i.commandName==='report')return summary(await c.createReport(a,{targetId,reason:reason(),evidenceRefs:[ref],idempotencyKey:key}));
        return summary(await c.warn(a,{targetId,reason:reason(),ruleId:o.getString('rule',true),evidenceRefs:[ref],idempotencyKey:key}));
      }
      case 'warnlist':return summary(await c.listWarnings(a));
      case 'delwarn':return summary(await c.revokeWarning(a,{warningId:id(),reason:reason(),idempotencyKey:key}));
      case 'jail':return summary(await c.requestJail(a,{targetId:await selected(),durationMinutes:o.getInteger('minutes',true),reason:reason(),idempotencyKey:key}));
      case 'unjail':return summary(await c.releaseJail(a,{jailId:id(),reason:reason(),idempotencyKey:key}));
      case 'appeal':return summary(await c.createAppeal(a,{reportId:id(),reason:reason(),idempotencyKey:key}));
      case 'appeals':return summary(await c.listAppeals(a));
      case 'afk':return summary(await c.setAfk(a,{enabled:o.getBoolean('enabled',true),channelId:i.channelId,idempotencyKey:key}));
      case 'interaction-optout':return summary(await c.setInteractionOptOut(a,{enabled:o.getBoolean('enabled',true),idempotencyKey:key}));
      case 'hug':case 'pet':case 'avatar':{
        const targetId=await selected();await c.requestInteraction(a,{channelId:i.channelId,targetId,kind:i.commandName,idempotencyKey:key});
        if(i.commandName==='avatar')return o.getUser('member',true).displayAvatarURL({size:256});
        return i.commandName==='hug'?'🐰 Gửi một cái ôm tới thành viên đã chọn!':'🐰 Gửi lời chào thân thiện tới thành viên đã chọn!';
      }
      case 'ticket':return summary(await c.openTicket(a,{channelId:i.channelId,subject:o.getString('subject',true),idempotencyKey:key}));
      case 'tickets':return summary(await c.listTickets(a,10));
      case 'ticket-close':return summary(await c.closeTicket(a,{ticketId:id(),expectedVersion:o.getInteger('version',true),idempotencyKey:key}));
      case 'confession':{
        if(!o.getBoolean('consent',true))throw new AppError('FORBIDDEN','Cần sự đồng ý');
        return summary(await c.submitConfession(a,{channelId:i.channelId,content:o.getString('content',true),consented:true,idempotencyKey:key}));
      }
      case 'event-join':return summary(await c.registerEvent(a,{eventId:id(),reminder:o.getBoolean('reminder',true),idempotencyKey:key}));
      case 'poll-vote':return summary(await c.votePoll(a,{pollId:id(),choice:o.getInteger('choice',true),idempotencyKey:key}));
      case 'giveaway-enter':return summary(await c.enterGiveaway(a,{giveawayId:id(),idempotencyKey:key}));
      case 'giveaway-claim':return summary(await c.claimGiveaway(a,{giveawayId:id(),idempotencyKey:key}));
      case 'trivia-answer':return summary(await c.answerTrivia(a,{gameId:id(),choice:o.getInteger('choice',true),idempotencyKey:key}));
      case 'activities':return summary(await c.listActivities(a,10,undefined,i.channelId));
      case 'dashboard':return this.baseUrl;
      default:throw new AppError('VALIDATION','Unknown command');
    }
  }
}
