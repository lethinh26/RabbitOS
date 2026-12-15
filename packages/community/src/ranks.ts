import { z } from 'zod';
import { AppError,snowflakeSchema,uuidSchema,type Actor } from '@rabbit/contracts';
import { CommunityMaintenance } from './maintenance';
import { decodeCursor,encodeCursor,first,keySchema,parse,validateLimit } from './core';

const themeSchema=z.enum(['rose','blue','purple','dark']);
const instant=z.iso.datetime({offset:true});
const seasonInput=z.object({name:z.string().trim().min(1).max(100),startsAt:instant,endsAt:instant,idempotencyKey:keySchema}).strict();
type SeasonRow={id:string;name:string;starts_at:Date;ends_at:Date};
const seasonDto=(r:SeasonRow)=>({id:r.id,name:r.name,startsAt:r.starts_at.toISOString(),endsAt:r.ends_at.toISOString()});
const periodSchema=z.enum(['weekly','monthly','season']);
const cursorSchema=z.object({guildId:snowflakeSchema,period:periodSchema,seasonId:uuidSchema.nullable(),startsAt:instant,endsAt:instant,score:z.string().regex(/^[0-9]{1,40}$/),userId:snowflakeSchema}).strict();

export type RankCardSettingsDto={userId:string;template:'classic';theme:z.infer<typeof themeSchema>;pingLevelUp:boolean;version:number};
export class CommunityRanks extends CommunityMaintenance {
  async getRankCardSettings(actor:Actor,targetUserId=actor.id):Promise<RankCardSettingsDto>{
    await this.permit(actor,'levels.read',targetUserId);
    const row=first((await this.db.query<{accent_token:string|null;ping_level_up:boolean|null;version:number|null}>("SELECT r.accent_token,r.ping_level_up,r.version FROM guild_members m LEFT JOIN rank_card_settings r USING(guild_id,user_id) WHERE m.guild_id=$1 AND m.user_id=$2 AND m.status='active'",[actor.guildId,targetUserId])).rows);
    return {userId:targetUserId,template:'classic',theme:themeSchema.safeParse(row.accent_token).data??'rose',pingLevelUp:row.ping_level_up??true,version:row.version??0};
  }
  async updateRankCardSettings(actor:Actor,input:{theme:z.infer<typeof themeSchema>;pingLevelUp:boolean;expectedVersion:number;idempotencyKey:string}):Promise<RankCardSettingsDto>{
    const v=parse(z.object({theme:themeSchema,pingLevelUp:z.boolean(),expectedVersion:z.number().int().nonnegative(),idempotencyKey:keySchema}).strict(),input);
    await this.permit(actor,'levels.read');
    return this.db.transaction(async c=>{
      await this.settings(c,actor.guildId);await this.members(c,actor.guildId,[actor.id]);
      return this.idempotent(c,actor,v.idempotencyKey,'rank.settings.update',v,async()=>{
        const prior=(await c.query<{version:number}>('SELECT version FROM rank_card_settings WHERE guild_id=$1 AND user_id=$2 FOR UPDATE',[actor.guildId,actor.id])).rows[0];
        if((prior?.version??0)!==v.expectedVersion)throw new AppError('CONFLICT','Rank settings changed');
        // Only renderer-supported tokens. No user-provided SVG or arbitrary URL.
        const row=first((await c.query<{version:number}>("INSERT INTO rank_card_settings(guild_id,user_id,template,accent_token,ping_level_up) VALUES($1,$2,'classic',$3,$4) ON CONFLICT(guild_id,user_id) DO UPDATE SET accent_token=EXCLUDED.accent_token,ping_level_up=EXCLUDED.ping_level_up,version=rank_card_settings.version+1 RETURNING version",[actor.guildId,actor.id,v.theme,v.pingLevelUp])).rows);
        await this.audit(c,actor,'rank.settings.update','rank_card',actor.id,v.idempotencyKey,{theme:v.theme,pingLevelUp:v.pingLevelUp,version:row.version});
        return {userId:actor.id,template:'classic',theme:v.theme,pingLevelUp:v.pingLevelUp,version:row.version};
      });
    });
  }
  async createSeason(actor:Actor,input:z.input<typeof seasonInput>){
    const v=parse(seasonInput,input);
    await this.permit(actor,'levels.configure');
    const start=new Date(v.startsAt),end=new Date(v.endsAt);
    if(start>=end||+end-+start>366*86400000)throw new AppError('VALIDATION','Invalid season duration');
    return this.db.transaction(async c=>{
      await this.settings(c,actor.guildId);await this.members(c,actor.guildId,[actor.id]);
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['rabbit:xp-seasons:'+actor.guildId]);
      return this.idempotent(c,actor,v.idempotencyKey,'season.create',v,async()=>{
        if(start<this.clock())throw new AppError('VALIDATION','Season must start in the future');
        const overlap=await c.query('SELECT 1 FROM xp_seasons WHERE guild_id=$1 AND starts_at<$3 AND ends_at>$2 LIMIT 1',[actor.guildId,start,end]);
        if(overlap.rowCount)throw new AppError('CONFLICT','Season overlaps another season');
        const row=first((await c.query<SeasonRow>('INSERT INTO xp_seasons(guild_id,name,starts_at,ends_at,created_by) VALUES($1,$2,$3,$4,$5) RETURNING id,name,starts_at,ends_at',[actor.guildId,v.name,start,end,actor.id])).rows);
        await this.audit(c,actor,'season.create','season',row.id,v.idempotencyKey);
        return seasonDto(row);
      });
    });
  }
  async listSeasons(actor:Actor,limit=25,cursor?:string){
    await this.permit(actor,'levels.read');
    const size=validateLimit(limit),after=decodeCursor(z.object({guildId:snowflakeSchema,at:instant,id:uuidSchema}),cursor);
    if(after&&after.guildId!==actor.guildId)throw new AppError('VALIDATION','Cursor guild mismatch');
    const rows=(await this.db.query<SeasonRow>('SELECT id,name,starts_at,ends_at FROM xp_seasons WHERE guild_id=$1 AND ($2::timestamptz IS NULL OR (starts_at,id)<($2,$3::uuid)) ORDER BY starts_at DESC,id DESC LIMIT $4',[actor.guildId,after?.at??null,after?.id??null,size+1])).rows;
    const page=rows.slice(0,size),last=page.at(-1);
    return {items:page.map(seasonDto),nextCursor:rows.length>size&&last?encodeCursor({guildId:actor.guildId,at:last.starts_at.toISOString(),id:last.id}):null};
  }
  async periodLeaderboard(actor:Actor,input:{period:z.infer<typeof periodSchema>;seasonId?:string;limit?:number;cursor?:string}){
    const v=parse(z.object({period:periodSchema,seasonId:uuidSchema.optional(),limit:z.number().int().min(1).max(100).default(25),cursor:z.string().max(512).optional()}).strict().refine(x=>(x.period==='season')===Boolean(x.seasonId)),input);
    await this.permit(actor,'levels.read');
    const settings=await this.settings(this.db,actor.guildId,false),now=this.clock();
    let start:Date,end:Date;
    if(v.seasonId){
      const season=first((await this.db.query<SeasonRow>('SELECT id,name,starts_at,ends_at FROM xp_seasons WHERE guild_id=$1 AND id=$2',[actor.guildId,v.seasonId])).rows,'Season unavailable');
      start=season.starts_at;end=season.ends_at;
    }else{
      // PostgreSQL calendar truncation is performed in the configured IANA zone,
      // including DST; weeks begin on Monday. Half-open windows never double count.
      const row=first((await this.db.query<{starts_at:Date;ends_at:Date}>("SELECT date_trunc($1,$2::timestamptz AT TIME ZONE $3) AT TIME ZONE $3 AS starts_at,(date_trunc($1,$2::timestamptz AT TIME ZONE $3)+CASE WHEN $1='week' THEN interval '1 week' ELSE interval '1 month' END) AT TIME ZONE $3 AS ends_at",[v.period==='weekly'?'week':'month',now,settings.timezone])).rows);
      start=row.starts_at;end=row.ends_at;
    }
    const scope={guildId:actor.guildId,period:v.period,seasonId:v.seasonId??null,startsAt:start.toISOString(),endsAt:end.toISOString()};
    const after=decodeCursor(cursorSchema,v.cursor);
    if(after&&Object.entries(scope).some(([k,value])=>after[k as keyof typeof scope]!==value))throw new AppError('VALIDATION','Leaderboard cursor period changed');
    // Competition scores count earned XP only. Manual adjustments and imported
    // balances do not inflate a period/season or rewrite lifetime progression.
    const rows=(await this.db.query<{user_id:string;display_name:string|null;score:string}>("WITH scores AS (SELECT t.user_id,sum(t.amount) AS score FROM xp_transactions t JOIN guild_members m USING(guild_id,user_id) WHERE t.guild_id=$1 AND m.status='active' AND t.source_type IN ('message','voice') AND t.amount>0 AND t.occurred_at>=$2 AND t.occurred_at<$3 AND t.occurred_at<=$4 AND NOT EXISTS(SELECT 1 FROM deletion_ledger d WHERE d.guild_id=t.guild_id AND (d.scope_kind='guild' OR d.user_id=t.user_id)) GROUP BY t.user_id) SELECT s.user_id,m.display_name,s.score::text AS score FROM scores s JOIN guild_members m ON m.guild_id=$1 AND m.user_id=s.user_id WHERE ($5::numeric IS NULL OR s.score<$5 OR (s.score=$5 AND s.user_id>$6)) ORDER BY s.score DESC,s.user_id LIMIT $7",[actor.guildId,start,end,now,after?.score??null,after?.userId??null,v.limit+1])).rows;
    const page=rows.slice(0,v.limit),last=page.at(-1);
    return {...scope,items:page.map(r=>({userId:r.user_id,displayName:r.display_name,score:r.score})),nextCursor:rows.length>v.limit&&last?encodeCursor({...scope,score:last.score,userId:last.user_id}):null};
  }
}

