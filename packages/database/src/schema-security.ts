import {sql} from 'drizzle-orm';
import {bigint,check,index,pgTable,text,timestamp,uuid} from 'drizzle-orm/pg-core';
import {guilds} from './schema.js';

const ts=(name:string)=>timestamp(name,{withTimezone:true,mode:'date'});
// SQL migration 0003_security.sql is authoritative.
export const actionConfirmations=pgTable('action_confirmations',{
  nonceHash:text('nonce_hash').primaryKey(),
  guildId:text('guild_id').notNull().references(()=>guilds.id,{onDelete:'cascade'}),
  actorId:text('actor_id').notNull(),
  actionType:text('action_type').notNull(),
  planHash:text('plan_hash').notNull(),
  expectedVersion:bigint('expected_version',{mode:'number'}).notNull(),
  expiresAt:ts('expires_at').notNull(),
},t=>[
  index('action_confirmations_expiry_idx').on(t.expiresAt),
  check('action_confirmations_nonce_format',sql`${t.nonceHash} ~ '^[0-9a-f]{64}$'`),
  check('action_confirmations_actor_format',sql`${t.actorId} ~ '^[1-9][0-9]{0,19}$'`),
  check('action_confirmations_action_format',sql`${t.actionType} ~ '^[a-z][a-z0-9_.-]{2,80}$'`),
  check('action_confirmations_plan_format',sql`${t.planHash} ~ '^[0-9a-f]{64}$'`),
  check('action_confirmations_revision_range',sql`${t.expectedVersion} BETWEEN 0 AND 9007199254740991`),
]);
export const deletionLedger=pgTable('deletion_ledger',{
  deletionId:uuid('deletion_id').primaryKey(),
  scopeKind:text('scope_kind').notNull(),
  // Tombstones deliberately have no FK to live data.
  guildId:text('guild_id').notNull(),
  userId:text('user_id'),
  requestedAt:ts('requested_at').notNull(),
  completedAt:ts('completed_at'),
},t=>[
  index('deletion_ledger_scope_idx').on(t.guildId,t.scopeKind,t.userId),
  check('deletion_ledger_scope_kind',sql`${t.scopeKind} IN ('guild','member')`),
  check('deletion_ledger_guild_format',sql`${t.guildId} ~ '^[1-9][0-9]{0,19}$'`),
  check('deletion_ledger_user_format',sql`${t.userId} ~ '^[1-9][0-9]{0,19}$'`),
  check('deletion_ledger_scope_binding',sql`(${t.scopeKind}='guild' AND ${t.userId} IS NULL) OR (${t.scopeKind}='member' AND ${t.userId} IS NOT NULL)`),
  check('deletion_ledger_completion_time',sql`${t.completedAt} IS NULL OR ${t.completedAt} >= ${t.requestedAt}`),
]);
