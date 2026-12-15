import { randomUUID } from 'node:crypto';

export interface LocalMessage {
  guildId:string; channelId:string; threadId?:string; userId:string; messageId:string; revision:number;
  text:string; receivedAt:number; bot?:boolean; webhook?:boolean; duplicate?:boolean; excluded?:boolean;
  addressed?:boolean; activeFollowup?:boolean; explicitReport?:boolean;
  flood?:boolean; repeated?:boolean; excessiveMentions?:boolean; prohibitedUrl?:boolean; credibleSevere?:boolean;
}
export interface LocalPolicy { chatEnabled:boolean; moderationMode:'off'|'shadow'|'assist'|'guarded_auto'; xpEnabled:boolean; chatChannel:boolean; moderationChannel:boolean }
export type LocalIntent='balance'|'rank'|'faq'|'report_status'|'memory';
export type ModerationRoute='none'|'deterministic'|'batch'|'urgent';
export interface RouteDecision {
  chat:'drop'|'none'|'local'|'buffer'; moderation:ModerationRoute; xpEligible:boolean;
  intent?:LocalIntent; score:number; reasonCodes:string[];
}
export function normalizeDetection(text:string):string {
  return text.normalize('NFKC').toLocaleLowerCase('vi').replace(/[\u200B-\u200D\uFEFF\u2060]/g,'').replace(/\s+/g,' ').trim();
}
function plain(text:string):string {return normalizeDetection(text).normalize('NFD').replace(/\p{M}/gu,'').replace(/đ/g,'d');}
export function exactIntent(text:string):LocalIntent|undefined {
  const clean=plain(text).replace(/[?!.,]+$/,'');
  if (['/balance','balance','so du cua toi','toi co bao nhieu coin','coin cua toi'].includes(clean)) return 'balance';
  if (['/rank','/level','rank','level cua toi','cap do cua toi','xp cua toi'].includes(clean)) return 'rank';
  if (['/faq','faq','noi quy','luat server','quy tac may chu'].includes(clean)) return 'faq';
  if (['/report status','trang thai bao cao cua toi'].includes(clean)) return 'report_status';
  if (/^\/memory (view|set|edit|delete)(?:\s|$)/.test(clean)) return 'memory';
}
export function moderationRisk(text:string, input:Pick<LocalMessage,'repeated'|'credibleSevere'|'explicitReport'> = {}):{score:number;ambiguous:boolean;urgent:boolean} {
  const value=plain(text);
  // Local signals only. A bare "dm" may mean Direct Message; never a deterministic conviction.
  const keyword=/(?:^|\s)(dm|dmm|dit|fuck|ngu|cho|cut|cuc|stupid|idiot)(?:\s|[!?.,]|$)/.test(value);
  const targeted=/(?:^|\s)(may|m|ban|thang|con|you|u)(?:\s|[!?.,]|$)/.test(value);
  const conflict=/(?:^|\s)(im di|cut di|vo dung|do an hai|khong ai can|shut up|nobody likes)(?:\s|[!?.,]|$)/.test(value);
  const ambiguous=/(?:^|\s)dm(?:\s|[!?.,]|$)/.test(value);
  const benign=/(?:^|\s)(dm toi|dm minh|gui nick|direct message|private message)(?:\s|[!?.,]|$)/.test(value);
  const score=Math.max(0,Math.min(100,30*Number(keyword)+20*Number(targeted)+25*Number(conflict)+15*Number(input.repeated===true)+10*Number(ambiguous)-20*Number(benign)));
  return {score,ambiguous,urgent:input.credibleSevere===true||input.explicitReport===true||score>=70};
}
export function routeMessage(message:LocalMessage,policy:LocalPolicy):RouteDecision {
  if(message.bot||message.webhook||message.duplicate||message.excluded) return {chat:'drop',moderation:'none',xpEligible:false,score:0,reasonCodes:['DROP']};
  const intent=exactIntent(message.text);
  const deterministic=message.flood||message.repeated||message.excessiveMentions||message.prohibitedUrl;
  const risk=moderationRisk(message.text,message);
  let moderation:ModerationRoute='none';
  if(policy.moderationChannel) {
    if(deterministic) moderation='deterministic';
    else if(risk.urgent) moderation='urgent'; // staff triage may operate while semantic mode off
    else if(policy.moderationMode!=='off'&&(risk.score>=25||risk.ambiguous)) moderation='batch';
  }
  const addressed=message.addressed||message.activeFollowup;
  const chat=policy.chatEnabled&&addressed ? intent?'local':'buffer' : 'none';
  const reasonCodes=[chat==='buffer'?'CHAT_TURN':chat==='local'?'EXACT_INTENT':'LOCAL_ACTIVITY'];
  if(moderation!=='none') reasonCodes.push(moderation==='deterministic'?'RULE_MATCH':moderation==='urgent'?'URGENT_REVIEW':'MOD_BATCH');
  return {chat,moderation,xpEligible:policy.xpEnabled&&!deterministic&&!message.text.startsWith('/'),...(chat==='local'&&intent?{intent}:{}),score:risk.score,reasonCodes};
}

export interface ChatFragment {
  guildId:string;channelId:string;threadId?:string;userId:string;messageId:string;revision:number;
  text:string;receivedAt:number;
}
export interface ChatTurn {id:string;conversationId:string;guildId:string;channelId:string;threadId?:string;userId:string;fragments:readonly ChatFragment[];firstAt:number;deadlineAt:number}
interface Session {id:string;startedAt:number;lastAt:number;pending:ChatFragment[];active?:ChatTurn}
const sessionKey=(m:Pick<ChatFragment,'guildId'|'channelId'|'threadId'|'userId'>)=>JSON.stringify([m.guildId,m.channelId,m.threadId??'',m.userId]);
export class ChatTurnBuffer {
  private readonly sessions=new Map<string,Session>();
  constructor(private readonly options:{idleMs?:number;maxWaitMs?:number;maxFragments?:number;maxSessions?:number;sessionIdleMs?:number;sessionMaxMs?:number}={}){}
  private expired(s:Session,now:number){return now-s.lastAt >= (this.options.sessionIdleMs??300_000) || now-s.startedAt >= (this.options.sessionMaxMs??1_800_000);}
  prune(now:number){for(const [key,s] of this.sessions){if(this.expired(s,now))this.sessions.delete(key);else if(s.active&&s.active.deadlineAt<=now)s.active=undefined;}}
  hasActiveSession(fragment:Pick<ChatFragment,'guildId'|'channelId'|'threadId'|'userId'>,now:number,conversationId?:string){
    const s=this.sessions.get(sessionKey(fragment));return !!s&&!this.expired(s,now)&&(!conversationId||s.id===conversationId);
  }
  push(fragment:ChatFragment,now=fragment.receivedAt):boolean {
    this.prune(now);
    if(fragment.text.length===0||fragment.text.length>2000||!Number.isSafeInteger(fragment.revision)||fragment.revision<0||fragment.receivedAt>now||now-fragment.receivedAt>5000)return false;
    const key=sessionKey(fragment);let s=this.sessions.get(key);
    if(!s){if(this.sessions.size>=(this.options.maxSessions??1000))return false;s={id:randomUUID(),startedAt:now,lastAt:now,pending:[]};this.sessions.set(key,s);}
    if(s.pending.some(m=>m.messageId===fragment.messageId)||s.active?.fragments.some(m=>m.messageId===fragment.messageId)||s.pending.length>=(this.options.maxFragments??8))return false;
    s.pending.push({...fragment});s.pending.sort((a,b)=>a.receivedAt-b.receivedAt||a.messageId.localeCompare(b.messageId));s.lastAt=now;
    return true;
  }
  flushDue(now:number):ChatTurn[] {
    this.prune(now);const result:ChatTurn[]=[];
    for(const s of this.sessions.values()){
      const first=s.pending[0],last=s.pending.at(-1);
      if(s.active||!first||!last)continue;
      if(s.pending.length<(this.options.maxFragments??8)&&now-last.receivedAt<(this.options.idleMs??2000)&&now-first.receivedAt<(this.options.maxWaitMs??5000))continue;
      if(now-first.receivedAt>=20_000){s.pending=[];continue;}
      const turn:ChatTurn={id:randomUUID(),conversationId:s.id,guildId:first.guildId,channelId:first.channelId,threadId:first.threadId,userId:first.userId,fragments:s.pending,firstAt:first.receivedAt,deadlineAt:first.receivedAt+20_000};
      s.pending=[];s.active=turn;result.push(turn);
    }
    return result;
  }
  isCurrent(turn:ChatTurn,now:number):boolean {
    const s=this.sessions.get(sessionKey(turn));return !!s&&!this.expired(s,now)&&s.active?.id===turn.id&&turn.deadlineAt>now;
  }
  finish(turn:ChatTurn,now:number):boolean {
    const s=this.sessions.get(sessionKey(turn));
    if(!s||s.active?.id!==turn.id)return false;
    const current=this.isCurrent(turn,now);s.active=undefined;
    if(current)s.lastAt=now;
    return current;
  }
  invalidate(guildId:string,channelId:string,messageId:string,revision?:number):number {
    let invalidated=0;
    for(const s of this.sessions.values()){
      const stale=(m:ChatFragment)=>m.guildId===guildId&&m.channelId===channelId&&m.messageId===messageId&&(revision===undefined||m.revision!==revision);
      const before=s.pending.length;s.pending=s.pending.filter(m=>!stale(m));invalidated+=before-s.pending.length;
      if(s.active?.fragments.some(stale)){s.active=undefined;invalidated++;}
    }
    return invalidated;
  }
  purge(guildId:string,userId?:string){for(const [key] of this.sessions){const [guild,,,user]=JSON.parse(key) as string[];if(guild===guildId&&(!userId||user===userId))this.sessions.delete(key);}}
}

export interface ModerationTarget {guildId:string;channelId:string;threadId?:string;incidentId?:string;messageId:string;revision:number;receivedAt:number;urgent?:boolean}
export interface ModerationBatch {id:string;guildId:string;channelId:string;threadId?:string;targets:readonly ModerationTarget[];urgent:boolean}
interface PendingBatch{targets:ModerationTarget[];firstAt:number}
export class ModerationBatcher {
  private pending=new Map<string,PendingBatch>();
  constructor(private readonly maxGroups=1000){}
  push(t:ModerationTarget,now=t.receivedAt):ModerationBatch|undefined {
    if(t.urgent)return {id:randomUUID(),guildId:t.guildId,channelId:t.channelId,threadId:t.threadId,targets:[t],urgent:true};
    const key=JSON.stringify([t.guildId,t.channelId,t.threadId??'',t.incidentId??'']);
    let group=this.pending.get(key);
    if(!group){if(this.pending.size>=this.maxGroups)throw new Error('Moderation queue full');group={targets:[],firstAt:now};this.pending.set(key,group);}
    const existing=group.targets.findIndex(x=>x.messageId===t.messageId);
    if(existing>=0){if(group.targets[existing]!.revision<t.revision)group.targets[existing]=t;}
    else group.targets.push(t);
    if(group.targets.length>=10){this.pending.delete(key);return this.batch(group);}
  }
  flushDue(now:number):ModerationBatch[]{const out:ModerationBatch[]=[];for(const [key,group] of this.pending)if(now-group.firstAt>=4000){this.pending.delete(key);if(group.targets.length)out.push(this.batch(group));}return out;}
  invalidate(guildId:string,channelId:string,messageId:string,revision?:number){for(const [k,g] of this.pending){g.targets=g.targets.filter(t=>!(t.guildId===guildId&&t.channelId===channelId&&t.messageId===messageId&&(revision===undefined||t.revision!==revision)));if(!g.targets.length)this.pending.delete(k);}}
  private batch(g:PendingBatch):ModerationBatch{const first=g.targets[0]!;return {id:randomUUID(),guildId:first.guildId,channelId:first.channelId,threadId:first.threadId,targets:g.targets,urgent:false};}
}
