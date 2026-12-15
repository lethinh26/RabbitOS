import { sql } from 'drizzle-orm';
import { pgTable, text, integer, bigint, boolean, uuid, timestamp, jsonb, date, primaryKey, foreignKey, unique, index, uniqueIndex, check } from 'drizzle-orm/pg-core';
import type { GuildSettings } from '@rabbit/contracts';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const created = () => ts('created_at').notNull().defaultNow();
const updated = () => ts('updated_at').notNull().defaultNow();
const version = () => integer('version').notNull().default(1);
const amount = (name: string) => bigint(name, { mode: 'bigint' });
const gid = () => text('guild_id').notNull().references(() => guilds.id, { onDelete: 'cascade' });
const id = () => uuid('id').notNull().defaultRandom();

// The reviewed SQL migrations are authoritative; the ORM mirrors the typed relations.
export const guilds = pgTable('guilds', {
  id: text('id').primaryKey(), name: text('name').notNull(),
  active: boolean('active').notNull().default(true), locale: text('locale').notNull().default('vi'),
  setupState: text('setup_state').notNull().default('pending'), createdAt: created(), updatedAt: updated(),
}, t => [check('guild_id_snowflake', sql`${t.id} ~ '^[1-9][0-9]{0,19}$' AND ${t.id}::numeric <= 18446744073709551615`)]);
export const guildMembers = pgTable('guild_members', {
  guildId: gid(), userId: text('user_id').notNull(), displayName: text('display_name'),
  roleIds: jsonb('role_ids').$type<string[]>().notNull().default([]), status: text('status').notNull().default('active'),
  createdAt: created(), updatedAt: updated(),
}, t => [primaryKey({columns:[t.guildId,t.userId]}),check('member_snowflake',sql`${t.userId} ~ '^[1-9][0-9]{0,19}$' AND ${t.userId}::numeric <= 18446744073709551615`)]);
export const guildSettings = pgTable('guild_settings', {
  guildId: gid().primaryKey(), version: integer('version').notNull(),
  settings: jsonb('settings').$type<GuildSettings>().notNull(), updatedAt: updated(),
});
export const channelSettings = pgTable('channel_settings', {
  guildId: gid(), channelId: text('channel_id').notNull(), settings: jsonb('settings').notNull().default({}),
  version: version(),updatedAt: updated(),
}, t => [primaryKey({columns:[t.guildId,t.channelId]})]);
export const staffPermissions = pgTable('staff_permissions', {
  guildId: gid(), roleId: text('role_id').notNull(),permission:text('permission').notNull(),
},t=>[primaryKey({columns:[t.guildId,t.roleId,t.permission]})]);
export const dashboardSessions=pgTable('dashboard_sessions',{
  sessionHash:text('session_hash').primaryKey(),userId:text('user_id').notNull(),locale:text('locale').notNull().default('vi'),
  issuedAt:ts('issued_at').notNull().defaultNow(),expiresAt:ts('expires_at').notNull(),revokedAt:ts('revoked_at'),oauthTokenRefs:jsonb('oauth_token_refs'),
},t=>[index('dashboard_sessions_expiry_idx').on(t.expiresAt)]);
export const oauthStates=pgTable('oauth_states',{
  stateHash:text('state_hash').primaryKey(),bindingHash:text('binding_hash').notNull(),verifier:text('verifier'),
  returnTo:text('return_to').notNull(),expiresAt:ts('expires_at').notNull(),
},t=>[index('oauth_states_expiry_idx').on(t.expiresAt)]);

export const memberLevels=pgTable('member_levels',{
  guildId:text('guild_id').notNull(),userId:text('user_id').notNull(),level:integer('level').notNull().default(1),
  xp:amount('xp').notNull().default(0n),lifetimeXp:amount('lifetime_xp').default(0n),lifetimeProvenance:text('lifetime_provenance').notNull().default('observed'),
  lastAwardAt:ts('last_award_at'),version:version(),
},t=>[primaryKey({columns:[t.guildId,t.userId]}),foreignKey({columns:[t.guildId,t.userId],foreignColumns:[guildMembers.guildId,guildMembers.userId]}).onDelete('cascade'),
  check('member_levels_valid',sql`${t.level}>=1 AND ${t.xp}>=0 AND ${t.lifetimeXp}>=0`),index('member_levels_rank_idx').on(t.guildId,t.level.desc(),t.xp.desc(),t.userId)]);
export const xpTransactions=pgTable('xp_transactions',{
  guildId:text('guild_id').notNull(),id:id(),userId:text('user_id').notNull(),sourceEventId:text('source_event_id').notNull(),
  sourceType:text('source_type').notNull(),amount:amount('amount').notNull(),levelBefore:integer('level_before').notNull(),levelAfter:integer('level_after').notNull(),
  occurredAt:ts('occurred_at').notNull().defaultNow(),
},t=>[primaryKey({columns:[t.guildId,t.id]}),unique().on(t.guildId,t.userId,t.sourceEventId),
  foreignKey({columns:[t.guildId,t.userId],foreignColumns:[memberLevels.guildId,memberLevels.userId]}).onDelete('cascade'),
  check('xp_transaction_nonzero',sql`${t.amount}<>0`),index('xp_transactions_time_idx').on(t.guildId,t.userId,t.occurredAt)]);
export const xpAdmissions=pgTable('xp_admissions',{
  guildId:text('guild_id').notNull(),userId:text('user_id').notNull(),sourceEventId:text('source_event_id').notNull(),
  awarded:boolean('awarded').notNull(),amount:amount('amount').notNull(),occurredAt:ts('occurred_at').notNull().defaultNow(),
},t=>[primaryKey({columns:[t.guildId,t.userId,t.sourceEventId]}),foreignKey({columns:[t.guildId,t.userId],foreignColumns:[memberLevels.guildId,memberLevels.userId]}).onDelete('cascade'),
  check('xp_admissions_valid',sql`${t.amount}>=0 AND ${t.awarded}=(${t.amount}>0)`)]);
export const levelRewards=pgTable('level_rewards',{
  guildId:gid(),level:integer('level').notNull(),roleId:text('role_id').notNull(),mode:text('mode').notNull().default('replace'),active:boolean('active').notNull().default(true),
},t=>[primaryKey({columns:[t.guildId,t.level,t.roleId]})]);
export const rankCardSettings=pgTable('rank_card_settings',{
  guildId:text('guild_id').notNull(),userId:text('user_id').notNull(),template:text('template').notNull().default('classic'),
  assetRef:text('asset_ref'),accentToken:text('accent_token').notNull().default('rose'),pingLevelUp:boolean('ping_level_up').notNull().default(true),version:version(),
},t=>[primaryKey({columns:[t.guildId,t.userId]}),foreignKey({columns:[t.guildId,t.userId],foreignColumns:[guildMembers.guildId,guildMembers.userId]}).onDelete('cascade')]);
export const wallets=pgTable('wallets',{
  guildId:text('guild_id').notNull(),userId:text('user_id').notNull(),balance:amount('balance').notNull().default(0n),version:version(),
},t=>[primaryKey({columns:[t.guildId,t.userId]}),foreignKey({columns:[t.guildId,t.userId],foreignColumns:[guildMembers.guildId,guildMembers.userId]}).onDelete('cascade'),check('wallet_nonnegative',sql`${t.balance}>=0`)]);
export const coinTransactions=pgTable('coin_transactions',{
  guildId:text('guild_id').notNull(),id:id(),walletUserId:text('wallet_user_id').notNull(),delta:amount('delta').notNull(),
  reason:text('reason').notNull(),sourceType:text('source_type').notNull(),sourceId:text('source_id').notNull(),idempotencyKey:text('idempotency_key').notNull(),
  balanceAfter:amount('balance_after').notNull(),occurredAt:ts('occurred_at').notNull().defaultNow(),
},t=>[primaryKey({columns:[t.guildId,t.id]}),unique().on(t.guildId,t.idempotencyKey),foreignKey({columns:[t.guildId,t.walletUserId],foreignColumns:[wallets.guildId,wallets.userId]}).onDelete('cascade'),
  check('coin_ledger_valid',sql`${t.delta}<>0 AND ${t.balanceAfter}>=0`),index('coin_transactions_time_idx').on(t.guildId,t.walletUserId,t.occurredAt.desc(),t.id.desc())]);
export const economyConfig=pgTable('economy_config',{
  guildId:gid().primaryKey(),dailyReward:amount('daily_reward').notNull().default(0n),
},t=>[check('daily_reward_nonnegative',sql`${t.dailyReward}>=0`)]);
export const dailyClaims=pgTable('daily_claims',{
  guildId:text('guild_id').notNull(),userId:text('user_id').notNull(),localDay:date('local_day').notNull(),amount:amount('amount').notNull(),createdAt:created(),
},t=>[primaryKey({columns:[t.guildId,t.userId,t.localDay]}),foreignKey({columns:[t.guildId,t.userId],foreignColumns:[wallets.guildId,wallets.userId]}).onDelete('cascade')]);
export const shopItems=pgTable('shop_items',{
  guildId:gid(),itemId:uuid('item_id').notNull().defaultRandom(),name:text('name').notNull(),price:amount('price').notNull(),available:boolean('available').notNull().default(false),type:text('type').notNull(),assetRef:text('asset_ref'),
},t=>[primaryKey({columns:[t.guildId,t.itemId]}),check('shop_price_nonnegative',sql`${t.price}>=0`)]);
export const inventory=pgTable('inventory',{
  guildId:text('guild_id').notNull(),userId:text('user_id').notNull(),itemId:uuid('item_id').notNull(),quantity:integer('quantity').notNull(),acquiredAt:ts('acquired_at').notNull().defaultNow(),
},t=>[primaryKey({columns:[t.guildId,t.userId,t.itemId]}),foreignKey({columns:[t.guildId,t.userId],foreignColumns:[wallets.guildId,wallets.userId]}).onDelete('cascade'),
  foreignKey({columns:[t.guildId,t.itemId],foreignColumns:[shopItems.guildId,shopItems.itemId]}).onDelete('restrict')]);

export const moderationCases=pgTable('moderation_cases',{
  guildId:text('guild_id').notNull(),id:id(),targetUserId:text('target_user_id').notNull(),origin:text('origin').notNull(),status:text('status').notNull().default('pending'),
  channelId:text('channel_id'),ruleId:text('rule_id'),ruleVersion:integer('rule_version'),reviewer:text('reviewer'),verdict:text('verdict'),severity:text('severity'),
  createdAt:created(),resolvedAt:ts('resolved_at'),version:version(),
},t=>[primaryKey({columns:[t.guildId,t.id]}),unique().on(t.guildId,t.id,t.targetUserId),foreignKey({columns:[t.guildId,t.targetUserId],foreignColumns:[guildMembers.guildId,guildMembers.userId]}).onDelete('cascade')]);
export const incidentEvidenceKeys=pgTable('incident_evidence_keys',{
  guildId:text('guild_id').notNull(),targetUserId:text('target_user_id').notNull(),channelId:text('channel_id').notNull(),messageId:text('message_id').notNull(),caseId:uuid('case_id').notNull(),
},t=>[primaryKey({columns:[t.guildId,t.targetUserId,t.channelId,t.messageId]}),foreignKey({columns:[t.guildId,t.caseId,t.targetUserId],foreignColumns:[moderationCases.guildId,moderationCases.id,moderationCases.targetUserId]}).onDelete('cascade')]);
export const reports=pgTable('reports',{
  guildId:text('guild_id').notNull(),id:id(),reporterUserId:text('reporter_user_id').notNull(),accusedUserId:text('accused_user_id').notNull(),
  caseId:uuid('case_id').notNull(),reason:text('reason').notNull(),anonymous:boolean('anonymous').notNull().default(true),reporterStaff:boolean('reporter_staff').notNull().default(false),
  status:text('status').notNull().default('pending'),reviewedBy:text('reviewed_by'),resolutionReason:text('resolution_reason'),ruleId:text('rule_id'),assignedTo:text('assigned_to'),
  coinAwarded:amount('coin_awarded').notNull().default(0n),warningId:uuid('warning_id'),version:version(),createdAt:created(),updatedAt:updated(),resolvedAt:ts('resolved_at'),
},t=>[primaryKey({columns:[t.guildId,t.id]}),unique().on(t.guildId,t.id,t.caseId),foreignKey({columns:[t.guildId,t.reporterUserId],foreignColumns:[guildMembers.guildId,guildMembers.userId]}).onDelete('cascade'),
  foreignKey({columns:[t.guildId,t.caseId,t.accusedUserId],foreignColumns:[moderationCases.guildId,moderationCases.id,moderationCases.targetUserId]}).onDelete('cascade'),
  check('report_no_self',sql`${t.reporterUserId}<>${t.accusedUserId}`),index('reports_inbox_idx').on(t.guildId,t.status,t.createdAt.desc(),t.id.desc()),index('reports_reporter_idx').on(t.guildId,t.reporterUserId,t.createdAt.desc(),t.id.desc())]);
export const reportEvidence=pgTable('report_evidence',{
  guildId:text('guild_id').notNull(),id:id(),reportId:uuid('report_id'),caseId:uuid('case_id').notNull(),evidenceType:text('evidence_type').notNull().default('message'),
  messageId:text('message_id'),channelId:text('channel_id'),revision:bigint('revision',{mode:'number'}).notNull().default(0),storageRef:text('storage_ref'),checksum:text('checksum'),expiresAt:ts('expires_at'),createdAt:created(),
},t=>[primaryKey({columns:[t.guildId,t.id]}),foreignKey({columns:[t.guildId,t.caseId],foreignColumns:[moderationCases.guildId,moderationCases.id]}).onDelete('cascade'),
  foreignKey({columns:[t.guildId,t.reportId,t.caseId],foreignColumns:[reports.guildId,reports.id,reports.caseId]}).onDelete('cascade'),index('report_evidence_case_idx').on(t.guildId,t.caseId),index('report_evidence_expiry_idx').on(t.expiresAt)]);
export const warnings=pgTable('warnings',{
  guildId:text('guild_id').notNull(),id:id(),userId:text('user_id').notNull(),caseId:uuid('case_id').notNull(),reportId:uuid('report_id'),sourceKey:text('source_key').notNull(),
  ruleId:text('rule_id').notNull(),ruleVersion:integer('rule_version').notNull(),actorId:text('actor_id').notNull(),reason:text('reason').notNull(),
  status:text('status').notNull().default('active'),expiresAt:ts('expires_at'),createdAt:created(),revokedAt:ts('revoked_at'),revokedBy:text('revoked_by'),revokeReason:text('revoke_reason'),
},t=>[primaryKey({columns:[t.guildId,t.id]}),unique().on(t.guildId,t.id,t.caseId),unique().on(t.guildId,t.caseId),unique().on(t.guildId,t.sourceKey),unique().on(t.guildId,t.reportId),
  foreignKey({columns:[t.guildId,t.caseId,t.userId],foreignColumns:[moderationCases.guildId,moderationCases.id,moderationCases.targetUserId]}).onDelete('cascade'),
  foreignKey({columns:[t.guildId,t.reportId,t.caseId],foreignColumns:[reports.guildId,reports.id,reports.caseId]}).onDelete('cascade'),index('warnings_active_idx').on(t.guildId,t.userId,t.status,t.expiresAt)]);
export const warningMilestones=pgTable('warning_milestones',{
  guildId:text('guild_id').notNull(),userId:text('user_id').notNull(),activeCount:integer('active_count').notNull(),warningId:uuid('warning_id').notNull(),createdAt:created(),
},t=>[primaryKey({columns:[t.guildId,t.userId,t.activeCount]}),unique().on(t.guildId,t.warningId),foreignKey({columns:[t.guildId,t.userId],foreignColumns:[guildMembers.guildId,guildMembers.userId]}).onDelete('cascade'),
  foreignKey({columns:[t.guildId,t.warningId],foreignColumns:[warnings.guildId,warnings.id]}).onDelete('cascade')]);
export const reportRewardClaims=pgTable('report_reward_claims',{
  guildId:text('guild_id').notNull(),reportId:uuid('report_id').notNull(),caseId:uuid('case_id').notNull(),reporterUserId:text('reporter_user_id').notNull(),localDay:date('local_day').notNull(),amount:amount('amount').notNull(),createdAt:created(),
},t=>[primaryKey({columns:[t.guildId,t.caseId]}),unique().on(t.guildId,t.reportId),
  foreignKey({columns:[t.guildId,t.reportId,t.caseId],foreignColumns:[reports.guildId,reports.id,reports.caseId]}).onDelete('cascade'),
  foreignKey({columns:[t.guildId,t.reporterUserId],foreignColumns:[wallets.guildId,wallets.userId]}).onDelete('cascade'),index('report_reward_day_idx').on(t.guildId,t.reporterUserId,t.localDay)]);
export const jailRecords=pgTable('jail_records',{
  guildId:text('guild_id').notNull(),id:id(),userId:text('user_id').notNull(),triggerWarningId:uuid('trigger_warning_id'),reason:text('reason').notNull(),actorId:text('actor_id').notNull(),
  startsAt:ts('starts_at').notNull().defaultNow(),releaseDueAt:ts('release_due_at'),status:text('status').notNull().default('requested'),changedRoles:jsonb('changed_roles').$type<string[]>().notNull().default([]),
  manualHold:boolean('manual_hold').notNull().default(false),manualReleaseDueAt:ts('manual_release_due_at'),
  version:version(),releasedAt:ts('released_at'),createdAt:created(),updatedAt:updated(),
},t=>[primaryKey({columns:[t.guildId,t.id]}),unique().on(t.guildId,t.triggerWarningId),foreignKey({columns:[t.guildId,t.userId],foreignColumns:[guildMembers.guildId,guildMembers.userId]}).onDelete('cascade'),
  foreignKey({columns:[t.guildId,t.triggerWarningId],foreignColumns:[warnings.guildId,warnings.id]}),uniqueIndex('jail_one_active_idx').on(t.guildId,t.userId).where(sql`${t.status}<>'released'`),
  index('jail_due_idx').on(t.releaseDueAt).where(sql`${t.status} IN ('requested','applying','active','failed_review') AND ${t.releaseDueAt} IS NOT NULL`)]);
export const jailTriggers=pgTable('jail_triggers',{
  guildId:text('guild_id').notNull(),jailId:uuid('jail_id').notNull(),warningId:uuid('warning_id').notNull(),releaseDueAt:ts('release_due_at').notNull(),
},t=>[primaryKey({columns:[t.guildId,t.warningId]}),foreignKey({columns:[t.guildId,t.jailId],foreignColumns:[jailRecords.guildId,jailRecords.id]}).onDelete('cascade'),
  foreignKey({columns:[t.guildId,t.warningId],foreignColumns:[warnings.guildId,warnings.id]}).onDelete('cascade')]);
export const appeals=pgTable('appeals',{
  guildId:text('guild_id').notNull(),id:id(),reportId:uuid('report_id').notNull(),appellantUserId:text('appellant_user_id').notNull(),reason:text('reason').notNull(),
  state:text('state').notNull().default('pending'),reviewer:text('reviewer'),outcomeReason:text('outcome_reason'),resolvedAt:ts('resolved_at'),createdAt:created(),
},t=>[primaryKey({columns:[t.guildId,t.id]}),foreignKey({columns:[t.guildId,t.reportId],foreignColumns:[reports.guildId,reports.id]}).onDelete('cascade'),
  foreignKey({columns:[t.guildId,t.appellantUserId],foreignColumns:[guildMembers.guildId,guildMembers.userId]}).onDelete('cascade'),uniqueIndex('appeals_one_pending_idx').on(t.guildId,t.reportId,t.appellantUserId).where(sql`${t.state}='pending'`)]);

export const outboxEvents=pgTable('outbox_events',{
  guildId:gid(),eventId:uuid('event_id').primaryKey().defaultRandom(),type:text('type').notNull(),schemaVersion:integer('schema_version').notNull().default(1),entityId:text('entity_id').notNull(),
  actor:jsonb('actor').notNull(),correlationId:uuid('correlation_id').notNull(),causationId:uuid('causation_id'),occurredAt:ts('occurred_at').notNull().defaultNow(),payload:jsonb('payload').notNull().default({}),
  status:text('status').notNull().default('pending'),availableAt:ts('available_at').notNull().defaultNow(),attempts:integer('attempts').notNull().default(0),leaseToken:uuid('lease_token'),leaseUntil:ts('lease_until'),publishedAt:ts('published_at'),
},t=>[unique().on(t.guildId,t.eventId),index('outbox_due_idx').on(t.availableAt,t.eventId).where(sql`${t.status} IN ('pending','dispatching')`)]);
export const actionExecutions=pgTable('action_executions',{
  guildId:gid(),actionId:uuid('action_id').notNull().defaultRandom(),idempotencyKey:text('idempotency_key').notNull(),actionType:text('action_type').notNull(),target:text('target').notNull(),
  desiredState:jsonb('desired_state').notNull(),actor:jsonb('actor').notNull(),status:text('status').notNull().default('requested'),attempts:integer('attempts').notNull().default(0),
  leaseToken:uuid('lease_token'),leaseUntil:ts('lease_until'),externalResultRef:text('external_result_ref'),createdAt:created(),updatedAt:updated(),
},t=>[primaryKey({columns:[t.guildId,t.actionId]}),unique().on(t.guildId,t.idempotencyKey)]);
export const auditLogs=pgTable('audit_logs',{
  guildId:gid(),id:id(),actorKind:text('actor_kind').notNull(),actorId:text('actor_id').notNull(),action:text('action').notNull(),resourceType:text('resource_type').notNull(),
  resourceId:text('resource_id').notNull(),requestId:text('request_id').notNull(),beforeAfter:jsonb('before_after').notNull().default({}),outcome:text('outcome').notNull(),at:ts('at').notNull().defaultNow(),
},t=>[primaryKey({columns:[t.guildId,t.id]}),index('audit_time_idx').on(t.guildId,t.at.desc(),t.id.desc())]);
export const idempotencyRecords=pgTable('idempotency_records',{
  guildId:gid(),actorId:text('actor_id').notNull(),key:text('key').notNull(),operation:text('operation').notNull(),requestHash:text('request_hash').notNull(),result:jsonb('result'),createdAt:created(),
},t=>[primaryKey({columns:[t.guildId,t.actorId,t.key]})]);
