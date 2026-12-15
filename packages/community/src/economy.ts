import { z } from 'zod';
import { AppError, snowflakeSchema, uuidSchema, type Actor } from '@rabbit/contracts';
import { CommunityCore, decodeCursor, encodeCursor, first, keySchema, levelProgress, localDate, MAX_BIGINT, parse, reasonSchema, signedAmountSchema, validateLimit, type LevelRow } from './core';

const levelInput=z.object({guildId:snowflakeSchema,userId:snowflakeSchema,messageId:snowflakeSchema,channelId:snowflakeSchema,eligible:z.boolean()}).strict();
export type AwardXpInput=z.infer<typeof levelInput>;
const levelView=(userId:string,row:Pick<LevelRow,'level'|'xp'|'lifetime_xp'|'version'>,base:number)=>({userId,level:row.level,xp:row.xp,lifetimeXp:row.lifetime_xp,threshold:(BigInt(row.level)*BigInt(base)).toString(),version:row.version});
export type LevelDto=ReturnType<typeof levelView>;
export type BalanceDto={userId:string;balance:string;version:number};
export type AwardXpResult={awarded:boolean;amount:string;duplicate:boolean;level:LevelDto;levelsCrossed:number};

export class CommunityEconomy extends CommunityCore {
  async getLevel(actor:Actor,targetUserId=actor.id):Promise<LevelDto>{
    await this.permit(actor,'levels.read',targetUserId);
    const settings=await this.settings(this.db,actor.guildId,false);
    const row=first((await this.db.query<LevelRow>('SELECT COALESCE(l.level,1) AS level,COALESCE(l.xp,0) AS xp,CASE WHEN l.user_id IS NULL THEN 0 ELSE l.lifetime_xp END AS lifetime_xp,COALESCE(l.version,0) AS version FROM guild_members m LEFT JOIN member_levels l USING(guild_id,user_id) WHERE m.guild_id=$1 AND m.user_id=$2 AND m.status=\'active\'',[actor.guildId,targetUserId])).rows);
    return levelView(targetUserId,row,settings.leveling.thresholdBase);
  }
  async getBalance(actor:Actor,targetUserId=actor.id):Promise<BalanceDto>{
    if(targetUserId!==actor.id)await this.permit(actor,'economy.adjust',targetUserId);
    else await this.permit(actor,'economy.read');
    const row=first((await this.db.query<{balance:string;version:number}>('SELECT COALESCE(w.balance,0) AS balance,COALESCE(w.version,0) AS version FROM guild_members m LEFT JOIN wallets w USING(guild_id,user_id) WHERE m.guild_id=$1 AND m.user_id=$2 AND m.status=\'active\'',[actor.guildId,targetUserId])).rows);
    return {userId:targetUserId,...row};
  }
  async leaderboard(actor:Actor,limit=25,cursor?:string):Promise<{items:(LevelDto&{displayName:string|null})[];nextCursor:string|null}>{
    await this.permit(actor,'levels.read');
    const size=validateLimit(limit);
    const c=decodeCursor(z.object({guildId:snowflakeSchema,level:z.number().int().positive(),xp:z.string().regex(/^\d+$/).max(19),userId:snowflakeSchema}),cursor);
    if(c&&c.guildId!==actor.guildId)throw new AppError('VALIDATION','Cursor guild mismatch');
    const settings=await this.settings(this.db,actor.guildId,false);
    const result=await this.db.query<LevelRow&{user_id:string;display_name:string|null}>(
      'SELECT l.*,m.display_name FROM member_levels l JOIN guild_members m USING(guild_id,user_id) WHERE l.guild_id=$1 AND m.status=\'active\' AND ($2::integer IS NULL OR l.level<$2 OR (l.level=$2 AND (l.xp<$3::bigint OR (l.xp=$3 AND l.user_id>$4)))) ORDER BY l.level DESC,l.xp DESC,l.user_id LIMIT $5',
      [actor.guildId,c?.level??null,c?.xp??null,c?.userId??null,size+1]);
    const page=result.rows.slice(0,size),last=page.at(-1);
    return {items:page.map(row=>({...levelView(row.user_id,row,settings.leveling.thresholdBase),displayName:row.display_name})),nextCursor:result.rows.length>size&&last?encodeCursor({guildId:actor.guildId,level:last.level,xp:last.xp,userId:last.user_id}):null};
  }
  async awardXp(input:AwardXpInput):Promise<AwardXpResult>{
    const value=parse(levelInput,input);
    const actor:Actor={guildId:value.guildId,id:value.userId,kind:'system'};
    return this.db.transaction(async client=>{
      const settings=await this.settings(client,value.guildId);
      await this.members(client,value.guildId,[value.userId]);
      const row=await this.level(client,value.guildId,value.userId);
      const base=settings.leveling.thresholdBase;
      const previous=(await client.query<{awarded:boolean;amount:string}>('SELECT awarded,amount FROM xp_admissions WHERE guild_id=$1 AND user_id=$2 AND source_event_id=$3',[value.guildId,value.userId,value.messageId])).rows[0];
      if(previous)return {awarded:false,amount:'0',duplicate:true,level:levelView(value.userId,row,base),levelsCrossed:0};
      const now=this.clock();
      const cooldown=row.last_award_at===null||now.getTime()-row.last_award_at.getTime()>=settings.leveling.cooldownSeconds*1000;
      const eligible=value.eligible&&settings.features.leveling&&settings.channels.xpEnabled.includes(value.channelId)&&!settings.channels.excluded.includes(value.channelId)&&cooldown;
      const earned=eligible?BigInt(settings.leveling.xpPerMessage):0n;
      await client.query('INSERT INTO xp_admissions(guild_id,user_id,source_event_id,awarded,amount,occurred_at) VALUES($1,$2,$3,$4,$5,$6)',[value.guildId,value.userId,value.messageId,eligible,earned.toString(),now]);
      if(!eligible)return {awarded:false,amount:'0',duplicate:false,level:levelView(value.userId,row,base),levelsCrossed:0};
      const next=levelProgress(row.level,BigInt(row.xp),earned,base);
      const lifetime=row.lifetime_xp===null?null:BigInt(row.lifetime_xp)+earned;
      if(lifetime!==null&&lifetime>MAX_BIGINT)throw new AppError('CONFLICT','Lifetime XP limit exceeded');
      await client.query('UPDATE member_levels SET level=$3,xp=$4,lifetime_xp=$5,last_award_at=$6,version=version+1 WHERE guild_id=$1 AND user_id=$2',[value.guildId,value.userId,next.level,next.xp.toString(),lifetime?.toString()??null,now]);
      await client.query('INSERT INTO xp_transactions(guild_id,user_id,source_event_id,source_type,amount,level_before,level_after,occurred_at) VALUES($1,$2,$3,\'message\',$4,$5,$6,$7)',[value.guildId,value.userId,value.messageId,earned.toString(),row.level,next.level,now]);
      await this.event(client,actor,'community.xp.awarded',value.userId,{userId:value.userId,amount:earned.toString()});
      for(let level=row.level+1;level<=next.level;level++){
        await this.credit(client,actor,value.userId,BigInt(settings.leveling.coinPerLevel),'level reward','level',String(level),`level:${value.userId}:${level}`);
      }
      if(next.level>row.level){
        const configured=settings.roles.rankRewards.filter(r=>r.level<=next.level).sort((a,b)=>b.level-a.level);
        const previousRoles=settings.roles.rankRewards.filter(r=>r.level<=row.level).sort((a,b)=>b.level-a.level);
        const actionId=await this.action(client,actor,'rank.sync',value.userId,`rank.sync:${value.userId}:${row.version+1}`,{level:next.level});
        await this.event(client,actor,'level.increased',value.userId,{userId:value.userId,level:next.level,previousLevel:row.level,roleId:configured[0]?.roleId??null,previousRoleId:previousRoles[0]?.roleId??null,actionId});
      }
      return {awarded:true,amount:earned.toString(),duplicate:false,level:levelView(value.userId,{level:next.level,xp:next.xp.toString(),lifetime_xp:lifetime?.toString()??null,version:row.version+1},base),levelsCrossed:next.level-row.level};
    });
  }
  async adjustLevel(actor:Actor,input:{targetId:string;amount:string;reason:string;idempotencyKey:string}):Promise<LevelDto>{
    const v=parse(z.object({targetId:snowflakeSchema,amount:signedAmountSchema,reason:reasonSchema,idempotencyKey:keySchema}).strict(),input);
    await this.permit(actor,'levels.adjust',v.targetId);
    const delta=BigInt(v.amount);
    if(delta===0n)throw new AppError('VALIDATION','XP adjustment must be nonzero');
    return this.db.transaction(async client=>{
      const settings=await this.settings(client,actor.guildId);
      await this.members(client,actor.guildId,[actor.id,v.targetId]);
      return this.idempotent(client,actor,v.idempotencyKey,'level.adjust',v,async()=>{
        const row=await this.level(client,actor.guildId,v.targetId);
        const next=levelProgress(row.level,BigInt(row.xp),delta,settings.leveling.thresholdBase);
        const lifetime=row.lifetime_xp===null?null:BigInt(row.lifetime_xp)+delta;
        if(lifetime!==null&&(lifetime<0n||lifetime>MAX_BIGINT))throw new AppError('CONFLICT','Lifetime XP limit exceeded');
        await client.query('UPDATE member_levels SET level=$3,xp=$4,lifetime_xp=$5,version=version+1 WHERE guild_id=$1 AND user_id=$2',[actor.guildId,v.targetId,next.level,next.xp.toString(),lifetime?.toString()??null]);
        await client.query('INSERT INTO xp_transactions(guild_id,user_id,source_event_id,source_type,amount,level_before,level_after) VALUES($1,$2,$3,\'adjustment\',$4,$5,$6)',[actor.guildId,v.targetId,`adjust:${actor.id}:${v.idempotencyKey}`,delta.toString(),row.level,next.level]);
        await this.audit(client,actor,'level.adjust','member',v.targetId,v.idempotencyKey,{amount:v.amount,levelBefore:row.level,levelAfter:next.level});
        if(next.level!==row.level){
          const desired=settings.roles.rankRewards.filter(r=>r.level<=next.level).sort((a,b)=>b.level-a.level)[0];
          const prior=settings.roles.rankRewards.filter(r=>r.level<=row.level).sort((a,b)=>b.level-a.level)[0];
          const actionId=await this.action(client,actor,'rank.sync',v.targetId,`rank.sync:${v.targetId}:${row.version+1}`,{level:next.level});
          await this.event(client,actor,'level.increased',v.targetId,{userId:v.targetId,level:next.level,previousLevel:row.level,roleId:desired?.roleId??null,previousRoleId:prior?.roleId??null,actionId});
        }
        return levelView(v.targetId,{level:next.level,xp:next.xp.toString(),lifetime_xp:lifetime?.toString()??null,version:row.version+1},settings.leveling.thresholdBase);
      });
    });
  }
  async adjustCoin(actor:Actor,input:{targetId:string;delta:string;reason:string;idempotencyKey:string}):Promise<{balance:string;applied:boolean}>{
    const v=parse(z.object({targetId:snowflakeSchema,delta:signedAmountSchema,reason:reasonSchema,idempotencyKey:keySchema}).strict(),input);
    if(BigInt(v.delta)===0n)throw new AppError('VALIDATION','Coin adjustment must be nonzero');
    await this.permit(actor,'economy.adjust',v.targetId);
    return this.db.transaction(async client=>{
      const settings=await this.settings(client,actor.guildId);
      if(!settings.features.economy)throw new AppError('FORBIDDEN','Economy disabled');
      await this.members(client,actor.guildId,[actor.id,v.targetId]);
      return this.idempotent(client,actor,v.idempotencyKey,'coin.adjust',v,async()=>{
        const result=await this.credit(client,actor,v.targetId,BigInt(v.delta),v.reason,'adjustment',v.idempotencyKey,`adjust:${actor.id}:${v.idempotencyKey}`);
        await this.audit(client,actor,'coin.adjust','wallet',v.targetId,v.idempotencyKey,{delta:v.delta});
        return result;
      });
    });
  }
  async claimDaily(actor:Actor,input:{idempotencyKey:string}):Promise<{balance:string;amount:string;claimed:boolean;date:string}>{
    const v=parse(z.object({idempotencyKey:keySchema}).strict(),input);
    await this.permit(actor,'economy.read');
    return this.db.transaction(async client=>{
      const settings=await this.settings(client,actor.guildId);
      await this.members(client,actor.guildId,[actor.id]);
      if(!settings.features.economy)throw new AppError('FORBIDDEN','Economy disabled');
      return this.idempotent(client,actor,v.idempotencyKey,'coin.daily',v,async()=>{
        const config=first((await client.query<{daily_reward:string}>('SELECT daily_reward FROM economy_config WHERE guild_id=$1 FOR SHARE',[actor.guildId])).rows);
        const reward=BigInt(config.daily_reward);
        if(reward<=0n)throw new AppError('FORBIDDEN','Daily reward not configured');
        const date=localDate(this.clock(),settings.timezone);
        const wallet=await this.wallet(client,actor.guildId,actor.id);
        const claim=await client.query('INSERT INTO daily_claims(guild_id,user_id,local_day,amount) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING amount',[actor.guildId,actor.id,date,reward.toString()]);
        if(!claim.rowCount)return {balance:wallet.balance,amount:'0',claimed:false,date};
        const result=await this.credit(client,actor,actor.id,reward,'daily reward','daily',date,`daily:${actor.id}:${date}`);
        return {balance:result.balance,amount:reward.toString(),claimed:true,date};
      });
    });
  }
  async purchase(actor:Actor,input:{itemId:string;idempotencyKey:string}):Promise<{itemId:string;balance:string;purchased:boolean}>{
    const v=parse(z.object({itemId:uuidSchema,idempotencyKey:keySchema}).strict(),input);
    await this.permit(actor,'economy.read');
    return this.db.transaction(async client=>{
      const settings=await this.settings(client,actor.guildId);
      await this.members(client,actor.guildId,[actor.id]);
      if(!settings.features.economy)throw new AppError('FORBIDDEN','Economy disabled');
      return this.idempotent(client,actor,v.idempotencyKey,'coin.purchase',v,async()=>{
        const item=first((await client.query<{price:string}>('SELECT price FROM shop_items WHERE guild_id=$1 AND item_id=$2 AND available FOR SHARE',[actor.guildId,v.itemId])).rows,'Shop item unavailable');
        const wallet=await this.wallet(client,actor.guildId,actor.id);
        const owned=await client.query('SELECT 1 FROM inventory WHERE guild_id=$1 AND user_id=$2 AND item_id=$3',[actor.guildId,actor.id,v.itemId]);
        if(owned.rowCount)return {itemId:v.itemId,balance:wallet.balance,purchased:false};
        const result=await this.credit(client,actor,actor.id,-BigInt(item.price),'cosmetic purchase','shop',v.itemId,`purchase:${actor.id}:${v.itemId}`);
        await client.query('INSERT INTO inventory(guild_id,user_id,item_id,quantity) VALUES($1,$2,$3,1)',[actor.guildId,actor.id,v.itemId]);
        await this.audit(client,actor,'shop.purchase','inventory',v.itemId,v.idempotencyKey,{price:item.price});
        return {itemId:v.itemId,balance:result.balance,purchased:true};
      });
    });
  }
  async listShop(actor:Actor):Promise<{itemId:string;name:string;price:string;type:string}[]>{
    await this.permit(actor,'economy.read');
    return (await this.db.query<{itemId:string;name:string;price:string;type:string}>('SELECT item_id AS "itemId",name,price,type FROM shop_items WHERE guild_id=$1 AND available ORDER BY item_id LIMIT 100',[actor.guildId])).rows;
  }
  async listInventory(actor:Actor):Promise<{itemId:string;name:string;quantity:number;type:string}[]>{
    await this.permit(actor,'economy.read');
    return (await this.db.query<{itemId:string;name:string;quantity:number;type:string}>('SELECT i.item_id AS "itemId",s.name,i.quantity,s.type FROM inventory i JOIN shop_items s USING(guild_id,item_id) WHERE i.guild_id=$1 AND i.user_id=$2 ORDER BY i.item_id LIMIT 100',[actor.guildId,actor.id])).rows;
  }
  async listTransactions(actor:Actor,limit=25,cursor?:string){
    await this.permit(actor,'economy.read');
    const size=validateLimit(limit);
    const c=decodeCursor(z.object({guildId:snowflakeSchema,userId:snowflakeSchema,at:z.iso.datetime(),id:uuidSchema}),cursor);
    if(c&&(c.guildId!==actor.guildId||c.userId!==actor.id))throw new AppError('VALIDATION','Cursor scope mismatch');
    const result=await this.db.query<{id:string;delta:string;reason:string;source_type:string;balance_after:string;occurred_at:Date}>('SELECT id,delta,reason,source_type,balance_after,occurred_at FROM coin_transactions WHERE guild_id=$1 AND wallet_user_id=$2 AND ($3::timestamptz IS NULL OR (occurred_at,id)<($3,$4::uuid)) ORDER BY occurred_at DESC,id DESC LIMIT $5',[actor.guildId,actor.id,c?.at??null,c?.id??null,size+1]);
    const rows=result.rows.slice(0,size),last=rows.at(-1);
    return {items:rows.map(r=>({id:r.id,delta:r.delta,reason:r.reason,sourceType:r.source_type,balanceAfter:r.balance_after,occurredAt:r.occurred_at.toISOString()})),nextCursor:result.rows.length>size&&last?encodeCursor({guildId:actor.guildId,userId:actor.id,at:last.occurred_at.toISOString(),id:last.id}):null};
  }
}
