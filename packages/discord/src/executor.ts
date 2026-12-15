import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {AppError,actorKindSchema,snowflakeSchema,uuidSchema,type GuildSettings} from '@rabbit/contracts';
import type {Database,QueryResultRow} from '@rabbit/database';
import type {DiscordRoleProvider,RoleState} from './live.js';
import {planRankRoles,planJailApply,planJailRelease} from './live.js';

const actorShape=z.object({kind:actorKindSchema,id:snowflakeSchema,guildId:snowflakeSchema.optional()});
const rankShape=z.object({level:z.number().int().positive()}).strict();
const jailShape=z.object({jailId:uuidSchema,jailRoleId:snowflakeSchema.optional(),memberRoleId:snowflakeSchema.nullable().optional(),
  configVersion:z.number().int().positive().optional(),pendingRemoval:snowflakeSchema.optional()}).strict();
type JailDesired=z.infer<typeof jailShape>;
export type ActionType='rank.sync'|'jail.apply'|'jail.release'|'welcome.send'|'ticket.open'|'ticket.close'|'confession.publish'|'event.reminder'|'ticket.purge'|'levelup.notify';
export interface ActionBinding {guildId:string;actionId:string}
interface ActionRow extends QueryResultRow {
  guild_id:string;action_id:string;action_type:ActionType;target:string;desired_state:unknown;actor:unknown;attempts:number;lease_token:string;
}
export interface ActionClaim {
  guildId:string;actionId:string;type:ActionType;target:string;desired:unknown;actor:z.infer<typeof actorShape>;attempt:number;token:string;
}
type TerminalStatus='applied'|'reconciled'|'cancelled'|'failed'|'unknown'|'requested';
class StaleAction extends Error {}
class ReviewRequired extends Error {}

export class PgActionStore {
  constructor(readonly db:Database){}
  async claim(types:readonly ActionType[]=['rank.sync','jail.apply','jail.release'],binding?:ActionBinding):Promise<ActionClaim|null>{
    const token=randomUUID();
    const result=await this.db.transaction(async client=>{
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['rabbit:discord:claim']);
      return client.query<ActionRow>(`WITH due AS (
      SELECT a.guild_id,a.action_id FROM action_executions a JOIN guilds g ON g.id=a.guild_id AND g.active
      WHERE a.action_type=ANY($2::text[]) AND ($3::text IS NULL OR a.guild_id=$3) AND ($4::uuid IS NULL OR a.action_id=$4) AND
      (a.status='requested' AND (a.attempts=0 OR a.updated_at<=now()-interval '5 seconds') OR a.status='executing' AND a.lease_until<=now())
      AND NOT EXISTS(SELECT 1 FROM deletion_ledger d WHERE d.guild_id=a.guild_id AND (d.scope_kind='guild' OR d.user_id IN (a.target,a.actor->>'id')))
      AND NOT EXISTS(SELECT 1 FROM action_executions running WHERE running.guild_id=a.guild_id AND running.target=a.target
        AND running.status='executing' AND running.lease_until>now())
      ORDER BY CASE WHEN a.action_type='jail.release' THEN 0 ELSE 1 END,a.created_at,a.action_id
      LIMIT 1 FOR UPDATE OF a SKIP LOCKED
    ) UPDATE action_executions a SET status='executing',attempts=a.attempts+1,lease_token=$1,lease_until=now()+interval '90 seconds',updated_at=now()
      FROM due WHERE a.guild_id=due.guild_id AND a.action_id=due.action_id RETURNING a.*`,[token,types,binding?.guildId??null,binding?.actionId??null]);
    });
    const row=result.rows[0];if(!row)return null;
    const actor=actorShape.safeParse(row.actor);
    if(!actor.success||actor.data.guildId&&actor.data.guildId!==row.guild_id||!snowflakeSchema.safeParse(row.target).success){
      await this.db.query(`UPDATE action_executions SET status='failed',lease_token=NULL,lease_until=NULL,updated_at=now()
        WHERE guild_id=$1 AND action_id=$2 AND lease_token=$3`,[row.guild_id,row.action_id,token]);
      return null;
    }
    return {guildId:row.guild_id,actionId:row.action_id,type:row.action_type,target:row.target,desired:row.desired_state,actor:actor.data,attempt:row.attempts,token};
  }
  async guard(a:ActionClaim):Promise<void>{
    const r=await this.db.query(`SELECT 1 FROM action_executions a JOIN guilds g ON g.id=a.guild_id AND g.active
      WHERE a.guild_id=$1 AND a.action_id=$2 AND a.target=$3 AND a.status='executing' AND a.lease_token=$4 AND a.lease_until>now()
      AND NOT EXISTS(SELECT 1 FROM deletion_ledger d WHERE d.guild_id=a.guild_id AND (d.scope_kind='guild' OR d.user_id IN (a.target,a.actor->>'id')))`,
      [a.guildId,a.actionId,a.target,a.token]);
    if(!r.rowCount)throw new StaleAction('Action lease or tenant revoked');
  }
  async pin(a:ActionClaim,desired:JailDesired):Promise<void>{
    const r=await this.db.query(`UPDATE action_executions SET desired_state=$5::jsonb,updated_at=now()
      WHERE guild_id=$1 AND action_id=$2 AND target=$3 AND lease_token=$4 AND status='executing' AND lease_until>now()`,
      [a.guildId,a.actionId,a.target,a.token,JSON.stringify(jailShape.parse(desired))]);
    if(!r.rowCount)throw new StaleAction('Action lease lost');
    a.desired=desired;
  }
  async finish(a:ActionClaim,status:TerminalStatus,reference?:string):Promise<boolean>{
    return this.db.transaction(async client=>{
      const r=await client.query(`UPDATE action_executions SET status=$5,external_result_ref=$6,lease_until=NULL,lease_token=NULL,updated_at=now()
        WHERE guild_id=$1 AND action_id=$2 AND target=$3 AND lease_token=$4 AND status='executing' AND lease_until>now()`,
        [a.guildId,a.actionId,a.target,a.token,status,reference??null]);
      if(!r.rowCount)return false;
      await client.query(`INSERT INTO audit_logs(guild_id,actor_kind,actor_id,action,resource_type,resource_id,request_id,outcome)
        VALUES($1,$2,$3,$4,'discord.action',$5,$5,$6)`,[a.guildId,a.actor.kind,a.actor.id,a.type,a.actionId,status]);
      return true;
    });
  }
}
interface JailRow extends QueryResultRow {
  id:string;status:string;user_id:string;trigger_warning_id:string|null;release_due_at:Date|string|null;changed_roles:unknown;version:number;
}
export interface RoleExecutorPort {
  snapshot(guildId:string,userId:string):Promise<{state:RoleState}>;
  change(guildId:string,userId:string,roleId:string,operation:'add'|'remove',guard:()=>Promise<void>):Promise<boolean>;
}
export class DesiredRoleExecutor {
  constructor(private readonly store:PgActionStore,private readonly roles:RoleExecutorPort,
    private readonly auth:Pick<DiscordRoleProvider,'getMembership'|'checkHierarchy'>){}
  private async settings(a:ActionClaim):Promise<GuildSettings>{
    const s=await this.store.db.getGuildSettings(a.guildId);
    if(!s)throw new StaleAction('Guild no longer configured');
    return s;
  }
  private async jail(a:ActionClaim,id:string):Promise<JailRow>{
    const result=await this.store.db.query<JailRow>('SELECT * FROM jail_records WHERE guild_id=$1 AND id=$2 AND user_id=$3',[a.guildId,id,a.target]);
    if(!result.rows[0])throw new StaleAction('Jail record no longer exists');
    return result.rows[0];
  }
  private async authorize(a:ActionClaim,jail?:JailRow):Promise<void>{
    await this.store.guard(a);
    if(a.actor.kind==='system'){
      if(a.type==='rank.sync'||a.type==='jail.release'||a.type==='jail.apply'&&jail?.trigger_warning_id)return;
      throw new AppError('FORBIDDEN','System cannot request arbitrary punishment');
    }
    const actor=await this.auth.getMembership(a.guildId,a.actor.id);
    if(!actor||actor.guildId!==a.guildId||actor.userId!==a.actor.id||
      !(a.type==='rank.sync'?actor.permissions.includes('levels.adjust'):actor.permissions.includes('jail.write')||
        a.type==='jail.apply'&&jail?.trigger_warning_id&&(actor.permissions.includes('warnings.write')||actor.permissions.includes('reports.review'))||
        a.type==='jail.release'&&(actor.permissions.includes('warnings.write')||actor.permissions.includes('appeals.review')))||
      !await this.auth.checkHierarchy({guildId:a.guildId,userId:a.actor.id,targetId:a.target}))throw new AppError('FORBIDDEN','Current actor cannot change roles');
  }
  private async rank(a:ActionClaim):Promise<void>{
    rankShape.parse(a.desired);await this.authorize(a);
    const settings=await this.settings(a);
    if(!settings.features.leveling)throw new StaleAction('Leveling disabled');
    const r=await this.store.db.query<{level:number}>('SELECT level FROM member_levels WHERE guild_id=$1 AND user_id=$2',[a.guildId,a.target]);
    const level=r.rows[0]?.level;if(!level)throw new StaleAction('Level unavailable');
    const {state}=await this.roles.snapshot(a.guildId,a.target);
    const rankRoles=settings.roles.rankRewards;
    const protectedRoles=new Set([...settings.roles.staff,settings.roles.member,settings.roles.jail]);
    if(rankRoles.some(role=>protectedRoles.has(role.roleId)))throw new ReviewRequired('Rank role overlaps a protected role');
    const plan=planRankRoles(level,rankRoles,state.current);
    const guard=async()=>{
      await this.authorize(a);
      const latest=await this.settings(a);
      const current=await this.store.db.query<{level:number}>('SELECT level FROM member_levels WHERE guild_id=$1 AND user_id=$2',[a.guildId,a.target]);
      if(!latest.features.leveling||latest.version!==settings.version||current.rows[0]?.level!==level)throw new ReviewRequired('Rank desired state changed; reconcile latest');
    };
    for(const role of plan.add)await this.roles.change(a.guildId,a.target,role,'add',guard);
    for(const role of plan.remove)await this.roles.change(a.guildId,a.target,role,'remove',guard);
    await guard();
    const latest=await this.roles.snapshot(a.guildId,a.target);
    const rest=planRankRoles(level,rankRoles,latest.state.current);
    if(rest.add.length||rest.remove.length)throw new Error('Rank role still pending');
  }
  private async assertJailState(a:ActionClaim,desired:JailDesired,settings:GuildSettings):Promise<JailRow>{
    const jail=await this.jail(a,desired.jailId);
    await this.authorize(a,jail);
    const current=await this.settings(a);
    if(current.version!==settings.version||current.roles.jail!==settings.roles.jail||current.roles.member!==settings.roles.member)throw new ReviewRequired('Jail policy changed during execution');
    if(a.type==='jail.apply'&&(jail.status==='release_requested'||jail.status==='released'||jail.release_due_at!==null&&new Date(jail.release_due_at).getTime()<=Date.now()))throw new StaleAction('Jail no longer active');
    if(a.type==='jail.release'&&jail.status!=='release_requested')throw new StaleAction('Jail release not requested');
    return jail;
  }
  private async markRemoved(a:ActionClaim,id:string,roleId:string):Promise<void>{
    const r=await this.store.db.query(`UPDATE jail_records j SET changed_roles=CASE WHEN j.changed_roles ? $5 THEN j.changed_roles ELSE j.changed_roles||jsonb_build_array($5::text) END,updated_at=now()
      WHERE j.guild_id=$1 AND j.id=$2 AND j.user_id=$3 AND EXISTS(SELECT 1 FROM action_executions a WHERE a.guild_id=j.guild_id AND a.action_id=$4 AND a.lease_token=$6 AND a.status='executing' AND a.lease_until>now())`,
      [a.guildId,id,a.target,a.actionId,roleId,a.token]);
    if(!r.rowCount)throw new ReviewRequired('Role removal receipt could not be persisted');
  }
  private async markJail(a:ActionClaim,id:string,status:'applying'|'active'|'released'|'failed_review'):Promise<void>{
    const allowed=status==='released'?['release_requested']:status==='failed_review'?['requested','applying','active','release_requested','failed_review']:['requested','applying','active','failed_review'];
    const r=await this.store.db.query(`UPDATE jail_records j SET status=$5,version=j.version+1,updated_at=now(),released_at=CASE WHEN $5='released' THEN now() ELSE released_at END
      WHERE j.guild_id=$1 AND j.id=$2 AND j.user_id=$3 AND j.status=ANY($7::text[]) AND EXISTS(SELECT 1 FROM action_executions a WHERE a.guild_id=j.guild_id AND a.action_id=$4 AND a.lease_token=$6 AND a.status='executing' AND a.lease_until>now())`,
      [a.guildId,id,a.target,a.actionId,status,a.token,allowed]);
    if(!r.rowCount)throw new StaleAction('Jail state changed');
  }
  private async jailAction(a:ActionClaim):Promise<void>{
    let desired=jailShape.parse(a.desired);
    const settings=await this.settings(a);
    const jailRole=settings.roles.jail,memberRole=settings.roles.member;
    if(!jailRole||jailRole===memberRole||settings.roles.staff.includes(jailRole)||memberRole&&settings.roles.staff.includes(memberRole))throw new ReviewRequired('Jail configuration not safe');
    if(desired.jailRoleId&&desired.jailRoleId!==jailRole||desired.memberRoleId!==undefined&&desired.memberRoleId!==memberRole||desired.configVersion!==undefined&&desired.configVersion!==settings.version)throw new ReviewRequired('Jail configuration changed since action was requested');
    let jail=await this.assertJailState(a,desired,settings);
    const prior=await this.store.db.query<{desired_state:unknown}>(`SELECT desired_state FROM action_executions WHERE guild_id=$1 AND target=$2 AND action_type='jail.apply' AND desired_state->>'jailId'=$3 ORDER BY created_at DESC LIMIT 1`,[a.guildId,a.target,desired.jailId]);
    if(a.type==='jail.release'&&prior.rows[0]){
      const applied=jailShape.parse(prior.rows[0].desired_state);
      if(applied.pendingRemoval)throw new ReviewRequired('Previous role removal outcome is uncertain');
      if(applied.jailRoleId&&applied.jailRoleId!==jailRole||applied.memberRoleId!==undefined&&applied.memberRoleId!==memberRole)throw new ReviewRequired('Jail roles changed since application');
    }
    desired={...desired,jailRoleId:jailRole,memberRoleId:memberRole,configVersion:settings.version};await this.store.pin(a,desired);
    const guard=async()=>{await this.assertJailState(a,desired,settings);};
    const {state}=await this.roles.snapshot(a.guildId,a.target);
    const confirmed=z.array(snowflakeSchema).max(10).parse(jail.changed_roles);
    if(a.type==='jail.apply'){
      if(desired.pendingRemoval&&!state.current.has(desired.pendingRemoval)&&!confirmed.includes(desired.pendingRemoval))throw new ReviewRequired('Role removal outcome is uncertain');
      const plan=planJailApply(state,jailRole,memberRole);
      await this.markJail(a,desired.jailId,'applying');
      // Add the jail role before removing the ordinary member role. Do not replace all roles.
      for(const role of plan.add)await this.roles.change(a.guildId,a.target,role,'add',guard);
      for(const role of plan.remove){
        desired={...desired,pendingRemoval:role};await this.store.pin(a,desired);
        const removed=await this.roles.change(a.guildId,a.target,role,'remove',guard);
        if(!removed)throw new ReviewRequired('Role was removed outside this action');
        await this.markRemoved(a,desired.jailId,role);
        delete desired.pendingRemoval;await this.store.pin(a,desired);
      }
      if(desired.pendingRemoval&&confirmed.includes(desired.pendingRemoval)){delete desired.pendingRemoval;await this.store.pin(a,desired);}
      await guard();
      const latest=await this.roles.snapshot(a.guildId,a.target);
      if(!latest.state.current.has(jailRole)||memberRole&&latest.state.current.has(memberRole))throw new Error('Jail roles still pending');
      await this.markJail(a,desired.jailId,'active');
    }else{
      const plan=planJailRelease(state,jailRole,memberRole,confirmed);
      // Restore only a confirmed, still configured, currently safe ordinary role.
      if(memberRole&&confirmed.includes(memberRole)&&!state.current.has(memberRole)&&!state.allowed.has(memberRole))throw new ReviewRequired('Previously removed member role cannot safely be restored');
      for(const role of plan.add)await this.roles.change(a.guildId,a.target,role,'add',guard);
      for(const role of plan.remove)await this.roles.change(a.guildId,a.target,role,'remove',guard);
      jail=await this.assertJailState(a,desired,settings);
      const latest=await this.roles.snapshot(a.guildId,a.target);
      if(latest.state.current.has(jailRole)||memberRole&&confirmed.includes(memberRole)&&!latest.state.current.has(memberRole))throw new Error('Release roles still pending');
      await this.markJail(a,jail.id,'released');
    }
  }
  async processOne(binding?:ActionBinding):Promise<boolean>{
    const a=await this.store.claim(undefined,binding);if(!a)return false;
    try{
      if(a.attempt>3)throw new ReviewRequired('Action retry limit exhausted');
      if(a.type==='rank.sync')await this.rank(a);else await this.jailAction(a);
      await this.store.finish(a,a.attempt>1?'reconciled':'applied');
    }catch(error){
      if(error instanceof StaleAction){await this.store.finish(a,'cancelled');return true;}
      const permanent=error instanceof ReviewRequired||error instanceof z.ZodError||error instanceof AppError&&error.code==='FORBIDDEN';
      const status=permanent||a.attempt>=3?'failed':'requested';
      if(status==='failed'&&a.type!=='rank.sync'){
        const desired=jailShape.safeParse(a.desired);
        if(desired.success)try{await this.markJail(a,desired.data.jailId,'failed_review');}catch{/* Concurrent release or expired lease; keep authoritative state. */}
      }
      await this.store.finish(a,status);
    }
    return true;
  }
}
