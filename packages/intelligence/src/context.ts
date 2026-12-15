import { createHash } from 'node:crypto';
import { AiError, type DataScope } from '@rabbit/ai-core';

export interface ContextRef { guildId:string;channelId:string;threadId?:string;messageId:string;revision:number;authorId:string;scope:'public_chat'|'private_chat'|'case_evidence';linked?:boolean;required?:boolean }
export interface Destination {guildId:string;channelId:string;threadId?:string;userId:string;visibility:'public'|'channel'|'staff'|'ephemeral'}
export interface ContextPort {
  /** Checks the full current source audience against the destination audience, not just the requester's permissions. */
  canReadAndDisclose(ref:ContextRef,destination:Destination):Promise<boolean>;
  load(ref:ContextRef):Promise<{text:string;revision:number}|null>;
  isCurrent(ref:ContextRef):Promise<boolean>;
}
export interface ScopedContext {messages:{id:string;revision:number;speaker:string;text:string}[];refs:ContextRef[];scopes:DataScope[];fingerprint:string;authorize:()=>Promise<boolean>;destination?:Destination}
export function redactSensitive(value:string):string {
  return value.replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,'[redacted email]')
    .replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{12,}\b/g,'[redacted credential]')
    .replace(/\b(?:mfa\.[A-Za-z0-9_-]{20,}|[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{20,})\b/g,'[redacted credential]')
    .replace(/\b(?:authorization|api[_ -]?key|password|token)\s*[:=]\s*\S+/gi,'[redacted credential]')
    .replace(/\b(?:\+?\d[\d\s.-]{8,}\d)\b/g,'[redacted number]');
}
export class ContextBuilder {
  constructor(private readonly port:ContextPort){}
  async build(destination:Destination,refs:readonly ContextRef[],options:{maxBytes?:number;maxMessages?:number;authorizeRequest:()=>Promise<boolean>}):Promise<ScopedContext>{
    const limit=Math.min(25,Math.max(1,options.maxMessages??25)),byteLimit=Math.min(30_000,Math.max(1,options.maxBytes??6000));
    const included:ContextRef[]=[],messages:ScopedContext['messages']=[],labels=new Map<string,string>(),seen=new Set<string>();
    let bytes=0;
    if(!await options.authorizeRequest())throw new AiError('FORBIDDEN');
    const ordered=[...refs.filter(r=>r.required),...refs.filter(r=>!r.required)].slice(0,100);
    for(const ref of ordered){
      const same=ref.channelId===destination.channelId&&(ref.threadId??'')===(destination.threadId??'');
      const key=JSON.stringify([ref.guildId,ref.channelId,ref.threadId,ref.messageId]);
      if(seen.has(key))continue;seen.add(key);
      if(ref.guildId!==destination.guildId||(!same&&!ref.linked)||!await this.port.canReadAndDisclose(ref,destination)){
        if(ref.required)throw new AiError('FORBIDDEN');continue;
      }
      const row=await this.port.load(ref);
      if(!row||row.revision!==ref.revision||!await this.port.isCurrent(ref)||!await this.port.canReadAndDisclose(ref,destination)){if(ref.required)throw new AiError('FORBIDDEN');continue;}
      const text=redactSensitive(row.text).slice(0,4000);
      const size=Buffer.byteLength(text,'utf8');
      if(messages.length>=limit||bytes+size>byteLimit){if(ref.required)throw new AiError('BUDGET');continue;}
      bytes+=size;if(!labels.has(ref.authorId))labels.set(ref.authorId,'speaker-'+(labels.size+1));
      included.push({...ref});messages.push({id:ref.messageId,revision:ref.revision,speaker:labels.get(ref.authorId)!,text});
    }
    if(refs.some(ref=>ref.required&&!included.some(i=>i.guildId===ref.guildId&&i.channelId===ref.channelId&&i.messageId===ref.messageId&&i.revision===ref.revision)))throw new AiError('FORBIDDEN');
    const authorize=async()=>await options.authorizeRequest()&&
      (await Promise.all(included.map(async ref=>await this.port.canReadAndDisclose(ref,destination)&&await this.port.isCurrent(ref)))).every(Boolean);
    if(!await authorize())throw new AiError('FORBIDDEN');
    return {messages,refs:included,scopes:[...new Set(included.map(r=>r.scope))],destination:{...destination},
      fingerprint:createHash('sha256').update(JSON.stringify([destination,included.map(r=>[r.guildId,r.channelId,r.threadId,r.messageId,r.revision,r.scope])])).digest('hex'),authorize};
  }
}
