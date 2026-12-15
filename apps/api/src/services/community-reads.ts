import {type Actor, type Permission} from '@rabbit/contracts';
import type {Database} from '@rabbit/database';
import {decodeCursor,encodeCursor} from './guild.js';
type Authorize=(actor:Actor,permission:Permission,target?:string)=>Promise<void>;
export class CommunityReads {
  constructor(private readonly db:Database,private readonly authorize:Authorize,private readonly verifyChannel?:(a:Actor,c:string)=>Promise<void>,private readonly verifyEvidence?:(a:Actor,t:string,refs:{channelId:string;messageId:string;revision:number}[])=>Promise<void>){}
  async transactions(actor:Actor,limit:number,cursor?:string){
    await this.authorize(actor,'economy.read');
    const c=decodeCursor(cursor);
    const rows=(await this.db.query<{id:string;delta:string;reason:string;source_type:string;balance_after:string;occurred_at:Date}>('SELECT id,delta::text,reason,source_type,balance_after::text,occurred_at FROM coin_transactions WHERE guild_id=$1 AND wallet_user_id=$2 AND ($3::timestamptz IS NULL OR (occurred_at,id)<($3::timestamptz,$4::uuid)) ORDER BY occurred_at DESC,id DESC LIMIT $5',[actor.guildId,actor.id,c?.at??null,c?.id??null,limit+1])).rows;
    const items=rows.slice(0,limit).map(r=>({id:r.id,delta:r.delta,reason:r.reason,sourceType:r.source_type,balanceAfter:r.balance_after,occurredAt:r.occurred_at.toISOString()}));
    const last=rows.slice(0,limit).at(-1);return {items,nextCursor:rows.length>limit&&last?encodeCursor(last.occurred_at,last.id):null};
  }
  async shop(actor:Actor,limit:number){
    await this.authorize(actor,'economy.read');
    const rows=(await this.db.query<{item_id:string;name:string;price:string;type:string}>('SELECT item_id,name,price::text,type FROM shop_items WHERE guild_id=$1 AND available ORDER BY item_id LIMIT $2',[actor.guildId,limit])).rows;
    return rows.map(r=>({itemId:r.item_id,name:r.name,price:r.price,type:r.type}));
  }
  async inventory(actor:Actor,limit:number){
    await this.authorize(actor,'economy.read');
    const rows=(await this.db.query<{item_id:string;name:string;type:string;quantity:number}>('SELECT i.item_id,s.name,s.type,i.quantity FROM inventory i JOIN shop_items s ON s.guild_id=i.guild_id AND s.item_id=i.item_id WHERE i.guild_id=$1 AND i.user_id=$2 ORDER BY i.item_id LIMIT $3',[actor.guildId,actor.id,limit])).rows;
    return rows.map(r=>({itemId:r.item_id,name:r.name,type:r.type,quantity:r.quantity}));
  }
  async warnings(actor:Actor,target:string,staff:boolean,limit:number){
    await this.authorize(actor,staff?'warnings.read':'guild.read',target);
    const rows=(await this.db.query<{id:string;rule_id:string;status:string;expires_at:Date|null;created_at:Date}>('SELECT id,rule_id,status,expires_at,created_at FROM warnings WHERE guild_id=$1 AND user_id=$2 ORDER BY created_at DESC,id DESC LIMIT $3',[actor.guildId,target,limit])).rows;
    return rows.map(r=>({id:r.id,ruleId:r.rule_id,status:r.status,expiresAt:r.expires_at?.toISOString()??null,createdAt:r.created_at.toISOString()}));
  }
  async jails(actor:Actor,limit:number){
    await this.authorize(actor,'jail.write');
    const rows=(await this.db.query<{id:string;user_id:string;status:string;release_due_at:Date|null;starts_at:Date}>('SELECT id,user_id,status,release_due_at,starts_at FROM jail_records WHERE guild_id=$1 ORDER BY starts_at DESC,id DESC LIMIT $2',[actor.guildId,limit])).rows;
    return rows.map(r=>({id:r.id,userId:r.user_id,status:r.status,releaseDueAt:r.release_due_at?.toISOString()??null,startsAt:r.starts_at.toISOString()}));
  }
  async appeals(actor:Actor,staff:boolean,limit:number){
    await this.authorize(actor,staff?'appeals.review':'guild.read');
    const rows=(await this.db.query<{id:string;report_id:string;state:string;created_at:Date;resolved_at:Date|null}>('SELECT id,report_id,state,created_at,resolved_at FROM appeals WHERE guild_id=$1 AND ($2::boolean OR appellant_user_id=$3) ORDER BY created_at DESC,id DESC LIMIT $4',[actor.guildId,staff,actor.id,limit])).rows;
    return rows.map(r=>({id:r.id,reportId:r.report_id,state:r.state,createdAt:r.created_at.toISOString(),resolvedAt:r.resolved_at?.toISOString()??null}));
  }
  async cases(actor:Actor,limit:number){
    await this.authorize(actor,'reports.read');
    const rows=(await this.db.query<{id:string;target_user_id:string;channel_id:string|null;origin:string;status:string;severity:string|null;rule_id:string|null;verdict:string|null;version:number;created_at:Date}>('SELECT id,target_user_id,channel_id,origin,status,severity,rule_id,verdict,version,created_at FROM moderation_cases WHERE guild_id=$1 ORDER BY created_at DESC,id DESC LIMIT $2',[actor.guildId,limit])).rows;
    let evidenceAllowed=false;try{await this.authorize(actor,'evidence.read');evidenceAllowed=true;}catch{/* evidence permission is separate */}
    const result=[];
    for(const r of rows){
      if(!r.channel_id||!this.verifyChannel)continue;
      try{await this.verifyChannel(actor,r.channel_id);}catch{continue;}
      let evidenceRefs:{channelId:string;messageId:string;revision:number}[]=[];
      if(evidenceAllowed&&this.verifyEvidence){
        const refs=(await this.db.query<{channel_id:string;message_id:string;revision:number}>("SELECT DISTINCT ON (channel_id,message_id) channel_id,message_id,revision FROM report_evidence WHERE guild_id=$1 AND case_id=$2 AND evidence_type='message' AND (expires_at IS NULL OR expires_at>now()) ORDER BY channel_id,message_id,revision DESC LIMIT 10",[actor.guildId,r.id])).rows.map(e=>({channelId:e.channel_id,messageId:e.message_id,revision:Number(e.revision)}));
        try{if(refs.length){await this.verifyEvidence(actor,r.target_user_id,refs);evidenceRefs=refs;}}catch{/* stale or inaccessible evidence remains hidden */}
      }
      result.push({id:r.id,targetId:r.target_user_id,origin:r.origin,status:r.status,severity:r.severity,ruleId:r.rule_id,verdict:r.verdict,version:r.version,createdAt:r.created_at.toISOString(),evidenceRefs});
    }
    return result;
  }
  async audit(actor:Actor,limit:number,cursor?:string){
    await this.authorize(actor,'audit.read');
    const c=decodeCursor(cursor);
    const rows=(await this.db.query<{id:string;actor_kind:string;actor_id:string;action:string;resource_type:string;resource_id:string;request_id:string;outcome:string;at:Date}>('SELECT id,actor_kind,actor_id,action,resource_type,resource_id,request_id,outcome,at FROM audit_logs WHERE guild_id=$1 AND ($2::timestamptz IS NULL OR (at,id)<($2::timestamptz,$3::uuid)) ORDER BY at DESC,id DESC LIMIT $4',[actor.guildId,c?.at??null,c?.id??null,limit+1])).rows;
    const items=rows.slice(0,limit).map(r=>({id:r.id,actorKind:r.actor_kind,actorId:r.actor_id,action:r.action,resourceType:r.resource_type,resourceId:r.resource_id,requestId:r.request_id,outcome:r.outcome,at:r.at.toISOString()}));
    const last=rows.slice(0,limit).at(-1);return {items,nextCursor:rows.length>limit&&last?encodeCursor(last.at,last.id):null};
  }
}
