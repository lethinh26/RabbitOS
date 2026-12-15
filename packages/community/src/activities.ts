import { randomInt } from 'node:crypto';
import { z } from 'zod';
import { AppError,snowflakeSchema,type Actor } from '@rabbit/contracts';
import { acquireDataFence,type PoolClient } from '@rabbit/database';
import { CommunityEngagement,type EngagementModule } from './engagement';
import { decodeCursor,encodeCursor,first,keySchema,parse,validateLimit } from './core';

const idSchema=z.string().uuid();
const titleSchema=z.string().trim().min(1).max(150);
const instant=z.string().datetime({offset:true});
const optionsSchema=z.array(z.string().trim().min(1).max(100)).min(2).max(10).refine(items=>new Set(items).size===items.length,'Duplicate options');
const rewardSchema=z.string().regex(/^(0|[1-9][0-9]{0,5})$/).refine(s=>BigInt(s)<=100000n);
const key={idempotencyKey:keySchema};
const channel={channelId:snowflakeSchema};
const eventCreate=z.object({...key,...channel,title:titleSchema,description:z.string().trim().max(1000).default(''),startsAt:instant,capacity:z.number().int().min(1).max(10000)}).strict();
const pollCreate=z.object({...key,...channel,title:titleSchema,options:optionsSchema,closesAt:instant}).strict();
const giveawayCreate=z.object({...key,...channel,title:titleSchema,rewardCoin:rewardSchema.refine(s=>s!=='0'),eligibleRoleId:snowflakeSchema.nullable().optional(),closesAt:instant}).strict();
const triviaCreate=z.object({...key,...channel,question:z.string().trim().min(1).max(500),options:optionsSchema,correctChoice:z.number().int().min(0).max(9),rewardCoin:rewardSchema.default('0'),closesAt:instant}).strict().refine(v=>v.correctChoice<v.options.length);
const ticketCreate=z.object({...key,...channel,subject:titleSchema}).strict();
const confessionCreate=z.object({...key,...channel,content:z.string().trim().min(1).max(2000),consented:z.literal(true)}).strict();
const cursorSchema=z.object({at:instant,id:idSchema});
const activityCursor=cursorSchema.extend({module:z.enum(['event','poll','giveaway','trivia'])});
type EventRow={id:string;channel_id:string;title:string;description:string;starts_at:Date;capacity:number;status:string;version:number};
type PollRow={id:string;channel_id:string;title:string;options:string[];closes_at:Date;status:string;version:number};
type GiveawayRow={id:string;channel_id:string;title:string;reward_coin:string;eligible_role_id:string|null;closes_at:Date;status:string;version:number};
type TriviaRow={id:string;channel_id:string;question:string;options:string[];correct_choice:number;reward_coin:string;expires_at:Date;state:string;version:number};
type TicketRow={id:string;requester_user_id:string;source_channel_id:string;channel_id:string|null;subject:string;status:string;assignee_user_id:string|null;version:number;created_at:Date;expires_at:Date};
type ConfessionRow={id:string;author_user_id:string;channel_id:string;content:string;status:string;version:number;created_at:Date;expires_at:Date};

const eventDto=(r:EventRow)=>({id:r.id,channelId:r.channel_id,title:r.title,description:r.description,startsAt:r.starts_at.toISOString(),capacity:r.capacity,status:r.status,version:r.version});
const pollDto=(r:PollRow)=>({id:r.id,channelId:r.channel_id,title:r.title,options:r.options,closesAt:r.closes_at.toISOString(),status:r.status,version:r.version});
const giveawayDto=(r:GiveawayRow)=>({id:r.id,channelId:r.channel_id,title:r.title,rewardCoin:r.reward_coin,eligibleRoleId:r.eligible_role_id,closesAt:r.closes_at.toISOString(),status:r.status,version:r.version});
const triviaDto=(r:TriviaRow)=>({id:r.id,channelId:r.channel_id,question:r.question,options:r.options,rewardCoin:r.reward_coin,closesAt:r.expires_at.toISOString(),status:r.state,version:r.version});
const ticketDto=(r:TicketRow)=>({id:r.id,requesterId:r.requester_user_id,sourceChannelId:r.source_channel_id,channelId:r.channel_id,subject:r.subject,status:r.status,assigneeId:r.assignee_user_id,version:r.version,createdAt:r.created_at.toISOString(),expiresAt:r.expires_at.toISOString()});
const tableNames={event:'community_events',poll:'community_polls',giveaway:'giveaways',trivia:'minigame_sessions',ticket:'tickets',confession:'confessions'} as const;
type ActivityModule=keyof typeof tableNames;

export class CommunityActivities extends CommunityEngagement {
  private future(value:string):Date {
    const date=new Date(value),delta=+date-+this.clock();
    if(!Number.isFinite(+date)||delta<=0||delta>366*86400000)throw new AppError('VALIDATION','Choose a time within the next year');
    return date;
  }
  private async scoped(actor:Actor,module:ActivityModule,id:string):Promise<string>{
    parse(idSchema,id);
    // Table and column names originate solely from this closed internal mapping.
    const column=module==='ticket'?'source_channel_id':'channel_id';
    const row=first((await this.db.query<{channel_id:string}>('SELECT '+column+' AS channel_id FROM '+tableNames[module]+' WHERE guild_id=$1 AND id=$2',[actor.guildId,id])).rows);
    await this.permitChannel(actor,row.channel_id);
    return row.channel_id;
  }
  private async activityConfig<M extends EngagementModule>(client:PoolClient,actor:Actor,module:M,channelId:string,ids:string[]=[actor.id]){
    const settings=await this.settings(client,actor.guildId);
    if(settings.channels.excluded.includes(channelId))throw new AppError('FORBIDDEN','Channel excluded');
    const members=await this.members(client,actor.guildId,ids);
    const cfg=await this.moduleConfig(client,actor.guildId,module,channelId);
    return {settings,members,cfg};
  }
  private async changed(client:PoolClient,actor:Actor,module:ActivityModule,id:string,operation:string,key:string){
    await this.audit(client,actor,operation,module,id,key);
    // Only public activity IDs go to the generic guild refresh stream.
    if(module!=='ticket'&&module!=='confession')await this.event(client,actor,'engagement.activity.updated',id,{module,activityId:id});
  }
  async createEvent(actor:Actor,input:z.input<typeof eventCreate>){
    const v=parse(eventCreate,input);
    await this.permit(actor,'engagement.manage');await this.permitChannel(actor,v.channelId);
    return this.db.transaction(async c=>{
      await this.activityConfig(c,actor,'event',v.channelId);
      return this.idempotent(c,actor,v.idempotencyKey,'event.create',v,async()=>{
        const row=first((await c.query<EventRow>('INSERT INTO community_events(guild_id,channel_id,title,description,starts_at,capacity,created_by) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *',[actor.guildId,v.channelId,v.title,v.description,this.future(v.startsAt),v.capacity,actor.id])).rows);
        await this.changed(c,actor,'event',row.id,'event.create',v.idempotencyKey);
        return eventDto(row);
      });
    });
  }
  async registerEvent(actor:Actor,input:{eventId:string;reminder:boolean;idempotencyKey:string}){
    const v=parse(z.object({...key,eventId:idSchema,reminder:z.boolean()}).strict(),input);
    await this.permit(actor,'guild.read');const channelId=await this.scoped(actor,'event',v.eventId);
    return this.db.transaction(async c=>{
      const {cfg}=await this.activityConfig(c,actor,'event',channelId);
      return this.idempotent(c,actor,v.idempotencyKey,'event.register',v,async()=>{
        const row=first((await c.query<EventRow>('SELECT * FROM community_events WHERE guild_id=$1 AND id=$2 FOR UPDATE',[actor.guildId,v.eventId])).rows);
        if(row.status!=='scheduled'||+row.starts_at<=+this.clock())throw new AppError('CONFLICT','Event registration is closed');
        const prior=(await c.query('SELECT 1 FROM event_registrations WHERE guild_id=$1 AND event_id=$2 AND user_id=$3',[actor.guildId,row.id,actor.id])).rowCount;
        const count=Number(first((await c.query<{count:string}>('SELECT count(*) FROM event_registrations WHERE guild_id=$1 AND event_id=$2',[actor.guildId,row.id])).rows).count);
        if(!prior&&count>=row.capacity)throw new AppError('CONFLICT','Event is full');
        await c.query('INSERT INTO event_registrations(guild_id,event_id,user_id,reminder) VALUES($1,$2,$3,$4) ON CONFLICT(guild_id,event_id,user_id) DO UPDATE SET reminder=EXCLUDED.reminder',[actor.guildId,row.id,actor.id,v.reminder]);
        if(v.reminder){
          const due=new Date(Math.max(+this.clock(),+row.starts_at-cfg.reminderMinutes*60000));
          // Repeated opt-in cannot duplicate a scheduled/send-attempted reminder.
          // A cancelled, never-attempted action can be replaced by a new version.
          await c.query(`INSERT INTO event_reminders(guild_id,event_id,user_id,due_at) VALUES($1,$2,$3,$4)
            ON CONFLICT(guild_id,event_id,user_id) DO UPDATE SET due_at=EXCLUDED.due_at,version=event_reminders.version+1,status='pending',action_id=NULL,updated_at=now()
            WHERE event_reminders.status='cancelled' AND (event_reminders.action_id IS NULL OR EXISTS(
              SELECT 1 FROM action_executions a WHERE a.guild_id=event_reminders.guild_id AND a.action_id=event_reminders.action_id AND a.status='cancelled' AND a.attempts=0))`,[actor.guildId,row.id,actor.id,due]);
        }else await this.cancelReminders(c,actor.guildId,row.id,actor.id);
        await this.changed(c,actor,'event',row.id,'event.register',v.idempotencyKey);
        return {eventId:row.id,registered:true,reminder:v.reminder,registeredCount:count+(prior?0:1)};
      });
    });
  }
  async cancelEvent(actor:Actor,input:{eventId:string;expectedVersion:number;idempotencyKey:string}){
    const v=parse(z.object({...key,eventId:idSchema,expectedVersion:z.number().int().positive()}).strict(),input);
    await this.permit(actor,'engagement.manage');const channelId=await this.scoped(actor,'event',v.eventId);
    return this.db.transaction(async c=>{
      await this.activityConfig(c,actor,'event',channelId);
      return this.idempotent(c,actor,v.idempotencyKey,'event.cancel',v,async()=>{
        const result=await c.query<EventRow>("UPDATE community_events SET status='cancelled',version=version+1 WHERE guild_id=$1 AND id=$2 AND version=$3 AND status='scheduled' AND starts_at>$4 RETURNING *",[actor.guildId,v.eventId,v.expectedVersion,this.clock()]);
        if(!result.rowCount)throw new AppError('CONFLICT','Event status changed');
        const row=first(result.rows);
        await this.cancelReminders(c,actor.guildId,row.id);
        await this.changed(c,actor,'event',row.id,'event.cancel',v.idempotencyKey);return eventDto(row);
      });
    });
  }
  private async cancelReminders(c:PoolClient,guildId:string,eventId:string,userId?:string){
    // Event row is already locked. Executor must recheck the version/consent
    // before an external send and never retry an ambiguous delivery.
    const rows=await c.query<{action_id:string|null}>(`UPDATE event_reminders SET status='cancelled',version=version+1,updated_at=now()
      WHERE guild_id=$1 AND event_id=$2 AND ($3::text IS NULL OR user_id=$3) AND status IN ('pending','queued') RETURNING action_id`,[guildId,eventId,userId??null]);
    const ids=rows.rows.flatMap(r=>r.action_id?[r.action_id]:[]);
    if(ids.length){
      await c.query("UPDATE action_executions SET status='cancelled',lease_token=NULL,lease_until=NULL,updated_at=now() WHERE guild_id=$1 AND action_id=ANY($2::uuid[]) AND status='requested' AND attempts=0",[guildId,ids]);
      await c.query("UPDATE outbox_events SET status='cancelled',lease_token=NULL,lease_until=NULL WHERE guild_id=$1 AND payload->>'actionId'=ANY($2::text[]) AND status='pending'",[guildId,ids]);
    }
  }
  async reconcileDueEventReminders(limit=100):Promise<number>{
    const size=validateLimit(limit),now=this.clock();
    const due=await this.db.query<{guild_id:string;event_id:string;user_id:string}>(`SELECT r.guild_id,r.event_id,r.user_id FROM event_reminders r
      JOIN guilds g ON g.id=r.guild_id AND g.active
      WHERE r.status='pending' AND r.due_at<=$1 AND NOT EXISTS(SELECT 1 FROM deletion_ledger d WHERE d.guild_id=r.guild_id AND (d.scope_kind='guild' OR d.user_id=r.user_id))
      ORDER BY r.due_at,r.guild_id,r.event_id,r.user_id LIMIT $2`,[now,size]);
    let queued=0;
    for(const snapshot of due.rows){
      try{
        const applied=await this.db.transaction(async c=>{
          const settings=await this.settings(c,snapshot.guild_id);
          const members=await this.members(c,snapshot.guild_id,[snapshot.user_id],true);
          const event=(await c.query<EventRow>('SELECT * FROM community_events WHERE guild_id=$1 AND id=$2 FOR UPDATE',[snapshot.guild_id,snapshot.event_id])).rows[0];
          if(!event)return false;
          const row=(await c.query<{version:number;status:string;due_at:Date;reminder:boolean}>(`SELECT r.version,r.status,r.due_at,e.reminder FROM event_reminders r
            JOIN event_registrations e USING(guild_id,event_id,user_id) WHERE r.guild_id=$1 AND r.event_id=$2 AND r.user_id=$3 FOR UPDATE OF r,e`,[snapshot.guild_id,event.id,snapshot.user_id])).rows[0];
          if(!row||row.status!=='pending'||row.due_at>now)return false;
          let valid=event.status==='scheduled'&&event.starts_at>now&&row.reminder&&members.get(snapshot.user_id)?.status==='active'&&!settings.channels.excluded.includes(event.channel_id);
          if(valid){try{await this.moduleConfig(c,snapshot.guild_id,'event',event.channel_id);}catch(e){if(e instanceof AppError&&e.code==='FORBIDDEN')valid=false;else throw e;}}
          if(!valid){await this.cancelReminders(c,snapshot.guild_id,event.id,snapshot.user_id);return false;}
          const actor:Actor={kind:'system',id:snapshot.user_id,guildId:snapshot.guild_id};
          const actionId=await this.action(c,actor,'event.reminder',snapshot.user_id,'event.reminder:'+event.id+':'+snapshot.user_id+':'+row.version,{eventId:event.id,reminderVersion:row.version});
          await c.query("UPDATE event_reminders SET status='queued',action_id=$4,updated_at=now() WHERE guild_id=$1 AND event_id=$2 AND user_id=$3",[snapshot.guild_id,event.id,snapshot.user_id,actionId]);
          await this.event(c,actor,'engagement.event.reminder.due',event.id,{eventId:event.id,actionId});
          return true;
        });
        if(applied)queued++;
      }catch(e){if(!(e instanceof AppError&&['FORBIDDEN','NOT_FOUND'].includes(e.code)))throw e;}
    }
    return queued;
  }
  async createPoll(actor:Actor,input:z.input<typeof pollCreate>){
    const v=parse(pollCreate,input);await this.permit(actor,'engagement.manage');await this.permitChannel(actor,v.channelId);
    return this.db.transaction(async c=>{
      await this.activityConfig(c,actor,'poll',v.channelId);
      return this.idempotent(c,actor,v.idempotencyKey,'poll.create',v,async()=>{
        const row=first((await c.query<PollRow>('INSERT INTO community_polls(guild_id,channel_id,title,options,closes_at,created_by) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',[actor.guildId,v.channelId,v.title,v.options,this.future(v.closesAt),actor.id])).rows);
        await this.changed(c,actor,'poll',row.id,'poll.create',v.idempotencyKey);
        return pollDto(row);
      });
    });
  }
  async votePoll(actor:Actor,input:{pollId:string;choice:number;idempotencyKey:string}){
    const v=parse(z.object({...key,pollId:idSchema,choice:z.number().int().min(0).max(9)}).strict(),input);await this.permit(actor,'guild.read');const channelId=await this.scoped(actor,'poll',v.pollId);
    return this.db.transaction(async c=>{
      await this.activityConfig(c,actor,'poll',channelId);
      return this.idempotent(c,actor,v.idempotencyKey,'poll.vote',v,async()=>{
        const row=first((await c.query<PollRow>('SELECT * FROM community_polls WHERE guild_id=$1 AND id=$2 FOR UPDATE',[actor.guildId,v.pollId])).rows);
        if(row.status!=='open'||+row.closes_at<=+this.clock())throw new AppError('CONFLICT','Poll is closed');
        if(v.choice>=row.options.length)throw new AppError('VALIDATION','Invalid poll choice');
        const inserted=await c.query('INSERT INTO poll_votes(guild_id,poll_id,user_id,choice) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',[actor.guildId,row.id,actor.id,v.choice]);
        const vote=first((await c.query<{choice:number}>('SELECT choice FROM poll_votes WHERE guild_id=$1 AND poll_id=$2 AND user_id=$3',[actor.guildId,row.id,actor.id])).rows);
        if(vote.choice!==v.choice)throw new AppError('CONFLICT','Vote already recorded');
        if(inserted.rowCount)await this.changed(c,actor,'poll',row.id,'poll.vote',v.idempotencyKey);
        const counts=await c.query<{choice:number;count:string}>('SELECT choice,count(*) FROM poll_votes WHERE guild_id=$1 AND poll_id=$2 GROUP BY choice',[actor.guildId,row.id]);
        return {pollId:row.id,choice:vote.choice,counts:row.options.map((_,i)=>Number(counts.rows.find(r=>r.choice===i)?.count??0))};
      });
    });
  }
  private async giveawayLock(c:PoolClient,guildId:string,id:string){
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['rabbit:giveaway:'+guildId+':'+id]);
  }
  async createGiveaway(actor:Actor,input:z.input<typeof giveawayCreate>){
    const v=parse(giveawayCreate,input);await this.permit(actor,'engagement.manage');await this.permit(actor,'economy.adjust');await this.permitChannel(actor,v.channelId);
    return this.db.transaction(async c=>{
      const {cfg,settings}=await this.activityConfig(c,actor,'giveaway',v.channelId);
      return this.idempotent(c,actor,v.idempotencyKey,'giveaway.create',v,async()=>{
        if(!settings.features.economy||BigInt(v.rewardCoin)>BigInt(cfg.maxCoinReward))throw new AppError('FORBIDDEN','Giveaway reward exceeds enabled limit');
        const row=first((await c.query<GiveawayRow>('INSERT INTO giveaways(guild_id,channel_id,title,reward_coin,eligible_role_id,closes_at,created_by) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *',[actor.guildId,v.channelId,v.title,v.rewardCoin,v.eligibleRoleId??null,this.future(v.closesAt),actor.id])).rows);
        await this.changed(c,actor,'giveaway',row.id,'giveaway.create',v.idempotencyKey);return giveawayDto(row);
      });
    });
  }
  async enterGiveaway(actor:Actor,input:{giveawayId:string;idempotencyKey:string}){
    const v=parse(z.object({...key,giveawayId:idSchema}).strict(),input);await this.permit(actor,'guild.read');const channelId=await this.scoped(actor,'giveaway',v.giveawayId);
    return this.db.transaction(async c=>{
      await this.settings(c,actor.guildId);await this.giveawayLock(c,actor.guildId,v.giveawayId);
      const {members}=await this.activityConfig(c,actor,'giveaway',channelId);
      return this.idempotent(c,actor,v.idempotencyKey,'giveaway.enter',v,async()=>{
        const row=first((await c.query<GiveawayRow>('SELECT * FROM giveaways WHERE guild_id=$1 AND id=$2 FOR UPDATE',[actor.guildId,v.giveawayId])).rows);
        if(row.status!=='open'||+row.closes_at<=+this.clock())throw new AppError('CONFLICT','Giveaway entry is closed');
        if(row.eligible_role_id&&!members.get(actor.id)?.role_ids.includes(row.eligible_role_id))throw new AppError('FORBIDDEN','Required role missing');
        const prior=await c.query('SELECT 1 FROM giveaway_entries WHERE guild_id=$1 AND giveaway_id=$2 AND user_id=$3',[actor.guildId,row.id,actor.id]);
        const count=Number(first((await c.query<{count:string}>('SELECT count(*) FROM giveaway_entries WHERE guild_id=$1 AND giveaway_id=$2',[actor.guildId,row.id])).rows).count);
        if(!prior.rowCount&&count>=10000)throw new AppError('CONFLICT','Giveaway entry limit reached');
        if(!prior.rowCount){await c.query('INSERT INTO giveaway_entries(guild_id,giveaway_id,user_id) VALUES($1,$2,$3)',[actor.guildId,row.id,actor.id]);await this.changed(c,actor,'giveaway',row.id,'giveaway.enter',v.idempotencyKey);}
        return {giveawayId:row.id,entered:true,entryCount:count+(prior.rowCount?0:1)};
      });
    });
  }
  async drawGiveaway(actor:Actor,input:{giveawayId:string;idempotencyKey:string}){
    const v=parse(z.object({...key,giveawayId:idSchema}).strict(),input);await this.permit(actor,'engagement.manage');const channelId=await this.scoped(actor,'giveaway',v.giveawayId);
    return this.db.transaction(async c=>{
      await this.settings(c,actor.guildId);await this.giveawayLock(c,actor.guildId,v.giveawayId);
      await this.activityConfig(c,actor,'giveaway',channelId);
      return this.idempotent(c,actor,v.idempotencyKey,'giveaway.draw',v,async()=>{
        const row=first((await c.query<GiveawayRow>('SELECT * FROM giveaways WHERE guild_id=$1 AND id=$2 FOR UPDATE',[actor.guildId,v.giveawayId])).rows);
        if(row.status==='drawn'||row.status==='empty'){
          const w=(await c.query<{user_id:string;entry_count:number}>('SELECT user_id,entry_count FROM giveaway_winners WHERE guild_id=$1 AND giveaway_id=$2',[actor.guildId,row.id])).rows[0];
          return {giveawayId:row.id,status:row.status,winnerId:w?.user_id??null,entryCount:w?.entry_count??0};
        }
        if(row.status!=='open'||+row.closes_at>+this.clock())throw new AppError('CONFLICT','Giveaway is not ready to draw');
        const entries=(await c.query<{user_id:string}>("SELECT e.user_id FROM giveaway_entries e JOIN guild_members m USING(guild_id,user_id) WHERE e.guild_id=$1 AND e.giveaway_id=$2 AND m.status='active' AND ($3::text IS NULL OR m.role_ids ? $3) AND NOT EXISTS(SELECT 1 FROM deletion_ledger d WHERE d.guild_id=e.guild_id AND d.scope_kind='member' AND d.user_id=e.user_id) ORDER BY e.user_id LIMIT 10000",[actor.guildId,row.id,row.eligible_role_id])).rows;
        // Persist the single uniformly sampled entry and its index; retry cannot redraw.
        const index=entries.length?randomInt(entries.length):-1;
        const winner=entries[index]?.user_id??null;
        if(winner){
          // Fence the winner without locking another member row after the actor row.
          // The entry FK protects the reference, and eligibility is rechecked for claim.
          await acquireDataFence(c,actor.guildId,[winner]);
          const current=await c.query("SELECT 1 FROM guild_members m WHERE guild_id=$1 AND user_id=$2 AND status='active' AND ($3::text IS NULL OR role_ids ? $3)",[actor.guildId,winner,row.eligible_role_id]);
          if(!current.rowCount)throw new AppError('CONFLICT','Entrant changed; retry draw');
          await c.query('INSERT INTO giveaway_winners(guild_id,giveaway_id,user_id,entry_count,draw_index,drawn_at) VALUES($1,$2,$3,$4,$5,$6)',[actor.guildId,row.id,winner,entries.length,index,this.clock()]);
        }
        const status=winner?'drawn':'empty';
        await c.query('UPDATE giveaways SET status=$3,version=version+1 WHERE guild_id=$1 AND id=$2',[actor.guildId,row.id,status]);
        await this.changed(c,actor,'giveaway',row.id,'giveaway.draw',v.idempotencyKey);
        return {giveawayId:row.id,status,winnerId:winner,entryCount:entries.length};
      });
    });
  }
  async claimGiveaway(actor:Actor,input:{giveawayId:string;idempotencyKey:string}){
    const v=parse(z.object({...key,giveawayId:idSchema}).strict(),input);await this.permit(actor,'guild.read');const channelId=await this.scoped(actor,'giveaway',v.giveawayId);
    return this.db.transaction(async c=>{
      await this.settings(c,actor.guildId);await this.giveawayLock(c,actor.guildId,v.giveawayId);
      const {settings,members,cfg}=await this.activityConfig(c,actor,'giveaway',channelId);
      return this.idempotent(c,actor,v.idempotencyKey,'giveaway.claim',v,async()=>{
        const row=first((await c.query<GiveawayRow>('SELECT * FROM giveaways WHERE guild_id=$1 AND id=$2 FOR UPDATE',[actor.guildId,v.giveawayId])).rows);
        if(row.status!=='drawn')throw new AppError('CONFLICT','Giveaway has not been drawn');
        const winner=first((await c.query<{user_id:string;claimed_at:Date|null}>('SELECT user_id,claimed_at FROM giveaway_winners WHERE guild_id=$1 AND giveaway_id=$2 FOR UPDATE',[actor.guildId,row.id])).rows);
        if(winner.user_id!==actor.id)throw new AppError('FORBIDDEN','Only the winner may claim');
        if(winner.claimed_at)return {giveawayId:row.id,claimed:true,applied:false,rewardCoin:row.reward_coin};
        if(!settings.features.economy||BigInt(row.reward_coin)>BigInt(cfg.maxCoinReward)||(row.eligible_role_id&&!members.get(actor.id)?.role_ids.includes(row.eligible_role_id)))throw new AppError('FORBIDDEN','Giveaway reward or eligibility changed');
        const credit=await this.credit(c,actor,actor.id,BigInt(row.reward_coin),'giveaway reward','giveaway',row.id,'giveaway:'+row.id);
        await c.query('UPDATE giveaway_winners SET claimed_at=$3 WHERE guild_id=$1 AND giveaway_id=$2',[actor.guildId,row.id,this.clock()]);
        await this.changed(c,actor,'giveaway',row.id,'giveaway.claim',v.idempotencyKey);
        return {giveawayId:row.id,claimed:true,applied:credit.applied,rewardCoin:row.reward_coin};
      });
    });
  }
  async createTrivia(actor:Actor,input:z.input<typeof triviaCreate>){
    const v=parse(triviaCreate,input);await this.permit(actor,'engagement.manage');if(v.rewardCoin!=='0')await this.permit(actor,'economy.adjust');await this.permitChannel(actor,v.channelId);
    return this.db.transaction(async c=>{
      const {settings,cfg}=await this.activityConfig(c,actor,'trivia',v.channelId);
      return this.idempotent(c,actor,v.idempotencyKey,'trivia.create',v,async()=>{
        if(BigInt(v.rewardCoin)>BigInt(cfg.maxCoinReward)||(v.rewardCoin!=='0'&&!settings.features.economy))throw new AppError('FORBIDDEN','Trivia reward exceeds enabled limit');
        const row=first((await c.query<TriviaRow>("INSERT INTO minigame_sessions(guild_id,channel_id,game,question,options,correct_choice,reward_coin,expires_at,created_by) VALUES($1,$2,'trivia',$3,$4,$5,$6,$7,$8) RETURNING *",[actor.guildId,v.channelId,v.question,v.options,v.correctChoice,v.rewardCoin,this.future(v.closesAt),actor.id])).rows);
        await this.changed(c,actor,'trivia',row.id,'trivia.create',v.idempotencyKey);return triviaDto(row);
      });
    });
  }
  async answerTrivia(actor:Actor,input:{gameId:string;choice:number;idempotencyKey:string}){
    const v=parse(z.object({...key,gameId:idSchema,choice:z.number().int().min(0).max(9)}).strict(),input);await this.permit(actor,'guild.read');const channelId=await this.scoped(actor,'trivia',v.gameId);
    return this.db.transaction(async c=>{
      const {settings,cfg}=await this.activityConfig(c,actor,'trivia',channelId);
      return this.idempotent(c,actor,v.idempotencyKey,'trivia.answer',v,async()=>{
        const row=first((await c.query<TriviaRow>('SELECT * FROM minigame_sessions WHERE guild_id=$1 AND id=$2 FOR UPDATE',[actor.guildId,v.gameId])).rows);
        const prior=(await c.query<{choice:number;correct:boolean;reward_coin:string}>('SELECT choice,correct,reward_coin FROM minigame_answers WHERE guild_id=$1 AND game_id=$2 AND user_id=$3',[actor.guildId,row.id,actor.id])).rows[0];
        if(prior){if(prior.choice!==v.choice)throw new AppError('CONFLICT','Answer already recorded');return {gameId:row.id,correct:prior.correct,rewardCoin:prior.reward_coin,applied:false};}
        if(row.state!=='open'||+row.expires_at<=+this.clock())throw new AppError('CONFLICT','Trivia has ended');
        if(v.choice>=row.options.length)throw new AppError('VALIDATION','Invalid answer');
        const correct=v.choice===row.correct_choice,reward=correct?BigInt(row.reward_coin):0n;
        if(reward>0n&&(!settings.features.economy||reward>BigInt(cfg.maxCoinReward)))throw new AppError('FORBIDDEN','Trivia reward is no longer enabled');
        await c.query('INSERT INTO minigame_answers(guild_id,game_id,user_id,choice,correct,reward_coin) VALUES($1,$2,$3,$4,$5,$6)',[actor.guildId,row.id,actor.id,v.choice,correct,reward.toString()]);
        if(reward>0n)await this.credit(c,actor,actor.id,reward,'trivia reward','trivia',row.id,'trivia:'+row.id+':'+actor.id);
        await this.changed(c,actor,'trivia',row.id,'trivia.answer',v.idempotencyKey);
        return {gameId:row.id,correct,rewardCoin:reward.toString(),applied:reward>0n};
      });
    });
  }
  async openTicket(actor:Actor,input:z.input<typeof ticketCreate>){
    const v=parse(ticketCreate,input);await this.permit(actor,'guild.read');await this.permitChannel(actor,v.channelId);
    return this.db.transaction(async c=>{
      const {cfg,settings}=await this.activityConfig(c,actor,'ticket',v.channelId);
      return this.idempotent(c,actor,v.idempotencyKey,'ticket.open',v,async()=>{
        if(!settings.roles.staff.length)throw new AppError('CONFLICT','Ticket staff roles not configured');
        const prior=(await c.query<TicketRow>("SELECT * FROM tickets WHERE guild_id=$1 AND requester_user_id=$2 AND status<>'closed' FOR UPDATE",[actor.guildId,actor.id])).rows[0];
        if(prior)throw new AppError('CONFLICT','An active ticket already exists');
        const expires=new Date(+this.clock()+cfg.retentionDays*86400000);
        const row=first((await c.query<TicketRow>('INSERT INTO tickets(guild_id,requester_user_id,source_channel_id,subject,expires_at) VALUES($1,$2,$3,$4,$5) RETURNING *',[actor.guildId,actor.id,v.channelId,v.subject,expires])).rows);
        const actionId=await this.action(c,actor,'ticket.open',actor.id,'ticket.open:'+row.id,{ticketId:row.id});
        await this.event(c,actor,'engagement.ticket.requested',row.id,{ticketId:row.id,actionId});
        await this.changed(c,actor,'ticket',row.id,'ticket.open',v.idempotencyKey);
        return {...ticketDto(row),actionId};
      });
    });
  }
  private async ticketAccess(actor:Actor,id:string){
    const row=first((await this.db.query<TicketRow>('SELECT * FROM tickets WHERE guild_id=$1 AND id=$2',[actor.guildId,id])).rows);
    if(row.expires_at<=this.clock())throw new AppError('NOT_FOUND','Ticket unavailable');
    const staff=await this.hasPermission(actor,'engagement.manage');
    if(!staff&&row.requester_user_id!==actor.id)throw new AppError('NOT_FOUND','Ticket unavailable');
    // Never expose private ticket details solely on the basis of the public source channel.
    await this.permitChannel(actor,row.channel_id??row.source_channel_id);
    return {row,staff};
  }
  async assignTicket(actor:Actor,input:{ticketId:string;expectedVersion:number;idempotencyKey:string}){
    const v=parse(z.object({...key,ticketId:idSchema,expectedVersion:z.number().int().positive()}).strict(),input);await this.permit(actor,'engagement.manage');
    const {row:snapshot}=await this.ticketAccess(actor,v.ticketId);
    return this.db.transaction(async c=>{
      await this.activityConfig(c,actor,'ticket',snapshot.source_channel_id,[actor.id,snapshot.requester_user_id]);
      return this.idempotent(c,actor,v.idempotencyKey,'ticket.assign',v,async()=>{
        const result=await c.query<TicketRow>("UPDATE tickets SET assignee_user_id=$3,status='assigned',version=version+1,updated_at=$5 WHERE guild_id=$1 AND id=$2 AND version=$4 AND status IN ('open','assigned') AND channel_id IS NOT NULL RETURNING *",[actor.guildId,v.ticketId,actor.id,v.expectedVersion,this.clock()]);
        if(!result.rowCount)throw new AppError('CONFLICT','Ticket status changed or channel not ready');
        const row=first(result.rows);await this.changed(c,actor,'ticket',row.id,'ticket.assign',v.idempotencyKey);return ticketDto(row);
      });
    });
  }
  async closeTicket(actor:Actor,input:{ticketId:string;expectedVersion:number;idempotencyKey:string}){
    const v=parse(z.object({...key,ticketId:idSchema,expectedVersion:z.number().int().positive()}).strict(),input);await this.permit(actor,'guild.read');
    const {row:snapshot}=await this.ticketAccess(actor,v.ticketId);
    return this.db.transaction(async c=>{
      await this.settings(c,actor.guildId);await this.members(c,actor.guildId,[actor.id,snapshot.requester_user_id],true);
      return this.idempotent(c,actor,v.idempotencyKey,'ticket.close',v,async()=>{
        const result=await c.query<TicketRow>("UPDATE tickets SET status='close_requested',version=version+1,updated_at=$4 WHERE guild_id=$1 AND id=$2 AND version=$3 AND status IN ('open','assigned','failed_review') AND channel_id IS NOT NULL RETURNING *",[actor.guildId,v.ticketId,v.expectedVersion,this.clock()]);
        if(!result.rowCount)throw new AppError('CONFLICT','Ticket status changed or channel not ready');
        const row=first(result.rows),actionId=await this.action(c,actor,'ticket.close',row.requester_user_id,'ticket.close:'+row.id+':'+row.version,{ticketId:row.id});
        await this.event(c,actor,'engagement.ticket.close_requested',row.id,{ticketId:row.id,actionId});
        await this.changed(c,actor,'ticket',row.id,'ticket.close',v.idempotencyKey);return {...ticketDto(row),actionId};
      });
    });
  }
  async listTickets(actor:Actor,limit=25,cursor?:string){
    await this.permit(actor,'guild.read');const staff=await this.hasPermission(actor,'engagement.manage'),size=validateLimit(limit),after=decodeCursor(cursorSchema,cursor);
    const rows=(await this.db.query<TicketRow>("SELECT * FROM tickets t WHERE guild_id=$1 AND ($2::boolean OR requester_user_id=$3) AND expires_at>$4 AND NOT EXISTS(SELECT 1 FROM deletion_ledger d WHERE d.guild_id=t.guild_id AND d.scope_kind='member' AND d.user_id=t.requester_user_id) AND ($5::timestamptz IS NULL OR (created_at,id)<($5,$6::uuid)) ORDER BY created_at DESC,id DESC LIMIT $7",[actor.guildId,staff,actor.id,this.clock(),after?.at??null,after?.id??null,size+1])).rows;
    const page=rows.slice(0,size),items=[];
    for(const row of page)try{await this.permitChannel(actor,row.channel_id??row.source_channel_id);items.push(ticketDto(row));}catch(error){if(!(error instanceof AppError&&error.code==='FORBIDDEN'))throw error;}
    const last=page.at(-1);return {items,nextCursor:rows.length>size&&last?encodeCursor({at:last.created_at.toISOString(),id:last.id}):null};
  }
  async submitConfession(actor:Actor,input:z.input<typeof confessionCreate>){
    const v=parse(confessionCreate,input);await this.permit(actor,'guild.read');await this.permitChannel(actor,v.channelId);
    return this.db.transaction(async c=>{
      const {settings,cfg}=await this.activityConfig(c,actor,'confession',v.channelId);
      return this.idempotent(c,actor,v.idempotencyKey,'confession.submit',v,async()=>{
        if(!settings.privacy.noticeVersion)throw new AppError('FORBIDDEN','Privacy notice required');
        const row=first((await c.query<ConfessionRow>('INSERT INTO confessions(guild_id,author_user_id,channel_id,content,expires_at) VALUES($1,$2,$3,$4,$5) RETURNING *',[actor.guildId,actor.id,v.channelId,v.content,new Date(+this.clock()+cfg.retentionDays*86400000)])).rows);
        await this.changed(c,actor,'confession',row.id,'confession.submit',v.idempotencyKey);
        return {id:row.id,status:row.status,version:row.version};
      });
    });
  }
  async reviewConfession(actor:Actor,input:{confessionId:string;outcome:'approve'|'reject';expectedVersion:number;idempotencyKey:string}){
    const v=parse(z.object({...key,confessionId:idSchema,outcome:z.enum(['approve','reject']),expectedVersion:z.number().int().positive()}).strict(),input);await this.permit(actor,'engagement.manage');
    const snapshot=first((await this.db.query<ConfessionRow>('SELECT * FROM confessions WHERE guild_id=$1 AND id=$2',[actor.guildId,v.confessionId])).rows);
    await this.permitChannel(actor,snapshot.channel_id);
    if(snapshot.author_user_id===actor.id)throw new AppError('FORBIDDEN','Independent reviewer required');
    return this.db.transaction(async c=>{
      await this.activityConfig(c,actor,'confession',snapshot.channel_id,[actor.id,snapshot.author_user_id]);
      return this.idempotent(c,actor,v.idempotencyKey,'confession.review',v,async()=>{
        const status=v.outcome==='approve'?'approved':'rejected';
        const result=await c.query<ConfessionRow>("UPDATE confessions SET status=$3,reviewer_id=$4,version=version+1 WHERE guild_id=$1 AND id=$2 AND version=$5 AND status='pending' AND expires_at>$6 RETURNING *",[actor.guildId,v.confessionId,status,actor.id,v.expectedVersion,this.clock()]);
        if(!result.rowCount)throw new AppError('CONFLICT','Confession changed or expired');
        const row=first(result.rows);let actionId:string|undefined;
        if(status==='approved'){
          actionId=await this.action(c,actor,'confession.publish',row.channel_id,'confession.publish:'+row.id,{confessionId:row.id});
          await this.event(c,actor,'engagement.confession.approved',row.id,{confessionId:row.id,actionId});
        }
        await this.changed(c,actor,'confession',row.id,'confession.review',v.idempotencyKey);
        return {id:row.id,status:row.status,version:row.version,actionId};
      });
    });
  }
  async listConfessions(actor:Actor,limit=25,cursor?:string){
    await this.permit(actor,'guild.read');const staff=await this.hasPermission(actor,'engagement.manage'),size=validateLimit(limit),after=decodeCursor(cursorSchema,cursor);
    const rows=(await this.db.query<ConfessionRow>("SELECT * FROM confessions t WHERE guild_id=$1 AND ($2::boolean OR author_user_id=$3) AND expires_at>$4 AND NOT EXISTS(SELECT 1 FROM deletion_ledger d WHERE d.guild_id=t.guild_id AND d.scope_kind='member' AND d.user_id=t.author_user_id) AND ($5::timestamptz IS NULL OR (created_at,id)<($5,$6::uuid)) ORDER BY created_at DESC,id DESC LIMIT $7",[actor.guildId,staff,actor.id,this.clock(),after?.at??null,after?.id??null,size+1])).rows;
    const page=rows.slice(0,size),items=[];
    for(const row of page)try{await this.permitChannel(actor,row.channel_id);items.push({id:row.id,channelId:row.channel_id,content:row.content,status:row.status,version:row.version,createdAt:row.created_at.toISOString(),expiresAt:row.expires_at.toISOString()});}catch(error){if(!(error instanceof AppError&&error.code==='FORBIDDEN'))throw error;}
    const last=page.at(-1);return {items,nextCursor:rows.length>size&&last?encodeCursor({at:last.created_at.toISOString(),id:last.id}):null};
  }
  async listActivities(actor:Actor,limit=25,cursor?:string,channelId?:string){
    await this.permit(actor,'guild.read');if(channelId)await this.permitChannel(actor,channelId);
    const size=validateLimit(limit),after=decodeCursor(activityCursor,cursor);
    const rows=(await this.db.query<{module:'event'|'poll'|'giveaway'|'trivia';id:string;channel_id:string;title:string;status:string;created_at:Date;deadline:Date;version:number;options:string[]|null;reward_coin:string|null;capacity:number|null}>("SELECT * FROM (SELECT 'event'::text AS module,id,channel_id,title,status,created_at,starts_at AS deadline,version,NULL::text[] AS options,NULL::bigint AS reward_coin,capacity FROM community_events WHERE guild_id=$1 UNION ALL SELECT 'poll',id,channel_id,title,status,created_at,closes_at,version,options,NULL,NULL FROM community_polls WHERE guild_id=$1 UNION ALL SELECT 'giveaway',id,channel_id,title,status,created_at,closes_at,version,NULL,reward_coin,NULL FROM giveaways WHERE guild_id=$1 UNION ALL SELECT 'trivia',id,channel_id,question,state,created_at,expires_at,version,options,reward_coin,NULL FROM minigame_sessions WHERE guild_id=$1) a WHERE ($2::text IS NULL OR channel_id=$2) AND ($3::timestamptz IS NULL OR (created_at,id,module)<($3,$4::uuid,$5::text)) ORDER BY created_at DESC,id DESC,module DESC LIMIT $6",[actor.guildId,channelId??null,after?.at??null,after?.id??null,after?.module??null,size+1])).rows;
    const page=rows.slice(0,size),items=[];
    for(const row of page)try{
      if(!channelId)await this.permitChannel(actor,row.channel_id);
      const expired=+row.deadline<=+this.clock(),status=expired&&row.status==='open'&&row.module!=='giveaway'?'closed':row.status;
      items.push({id:row.id,module:row.module,channelId:row.channel_id,title:row.title,status,createdAt:row.created_at.toISOString(),deadline:row.deadline.toISOString(),version:row.version,options:row.options,rewardCoin:row.reward_coin,capacity:row.capacity});
    }catch(error){if(!(error instanceof AppError&&error.code==='FORBIDDEN'))throw error;}
    const last=page.at(-1);return {items,nextCursor:rows.length>size&&last?encodeCursor({at:last.created_at.toISOString(),id:last.id,module:last.module}):null};
  }
}

