import { sql } from 'drizzle-orm';
import { pgTable,text,uuid,timestamp,integer,bigint,boolean,jsonb,primaryKey,foreignKey,index,uniqueIndex,check } from 'drizzle-orm/pg-core';
import { guilds,guildMembers } from './schema';

// Reviewed migration 0005_engagement.sql is authoritative.
const gid=()=>text('guild_id').notNull().references(()=>guilds.id,{onDelete:'cascade'});
const scope=()=>text('guild_id').notNull();
const ts=(name:string)=>timestamp(name,{withTimezone:true,mode:'date'});
const created=()=>ts('created_at').notNull().defaultNow();
const updated=()=>ts('updated_at').notNull().defaultNow();
const id=()=>uuid('id').notNull().defaultRandom();
const version=()=>integer('version').notNull().default(1);
const amount=(name:string)=>bigint(name,{mode:'bigint'});
export const engagementSettings=pgTable('engagement_settings',{
  guildId:gid(),module:text('module').notNull(),enabled:boolean('enabled').notNull().default(false),channelIds:text('channel_ids').array().notNull().default([]),config:jsonb('config').notNull().default({}),version:version(),updatedAt:updated(),
},t=>[primaryKey({columns:[t.guildId,t.module]}),check('engagement_scope_valid',sql`cardinality(${t.channelIds})<=100 AND (NOT ${t.enabled} OR cardinality(${t.channelIds})>0)`)]);
export const afkStates=pgTable('afk_states',{
  guildId:scope(),userId:text('user_id').notNull(),setAt:ts('set_at').notNull().defaultNow(),
},t=>[primaryKey({columns:[t.guildId,t.userId]}),foreignKey({columns:[t.guildId,t.userId],foreignColumns:[guildMembers.guildId,guildMembers.userId]}).onDelete('cascade')]);
export const afkNotices=pgTable('afk_notices',{
  guildId:scope(),targetUserId:text('target_user_id').notNull(),channelId:text('channel_id').notNull(),lastNotifiedAt:ts('last_notified_at').notNull(),
},t=>[primaryKey({columns:[t.guildId,t.targetUserId,t.channelId]}),foreignKey({columns:[t.guildId,t.targetUserId],foreignColumns:[afkStates.guildId,afkStates.userId]}).onDelete('cascade')]);
export const countingState=pgTable('counting_state',{
  guildId:gid(),channelId:text('channel_id').notNull(),nextValue:amount('next_value').notNull().default(1n),lastUserId:text('last_user_id'),version:version(),
},t=>[primaryKey({columns:[t.guildId,t.channelId]}),check('counting_positive',sql`${t.nextValue}>=1`)]);
export const engagementReceipts=pgTable('engagement_receipts',{
  guildId:scope(),userId:text('user_id').notNull(),module:text('module').notNull(),sourceId:text('source_id').notNull(),result:jsonb('result').notNull(),createdAt:created(),
},t=>[primaryKey({columns:[t.guildId,t.module,t.sourceId]}),foreignKey({columns:[t.guildId,t.userId],foreignColumns:[guildMembers.guildId,guildMembers.userId]}).onDelete('cascade'),index('engagement_receipts_expiry_idx').on(t.createdAt)]);
export const interactionPreferences=pgTable('interaction_preferences',{
  guildId:scope(),userId:text('user_id').notNull(),optOut:boolean('opt_out').notNull().default(false),lastInteractionAt:ts('last_interaction_at'),
},t=>[primaryKey({columns:[t.guildId,t.userId]}),foreignKey({columns:[t.guildId,t.userId],foreignColumns:[guildMembers.guildId,guildMembers.userId]}).onDelete('cascade')]);
export const communityEvents=pgTable('community_events',{
  guildId:gid(),id:id(),channelId:text('channel_id').notNull(),title:text('title').notNull(),description:text('description').notNull(),startsAt:ts('starts_at').notNull(),capacity:integer('capacity').notNull(),status:text('status').notNull().default('scheduled'),createdBy:text('created_by').notNull(),createdAt:created(),version:version(),
},t=>[primaryKey({columns:[t.guildId,t.id]}),index('community_events_schedule_idx').on(t.guildId,t.startsAt)]);
export const eventRegistrations=pgTable('event_registrations',{
  guildId:scope(),eventId:uuid('event_id').notNull(),userId:text('user_id').notNull(),reminder:boolean('reminder').notNull().default(false),createdAt:created(),
},t=>[primaryKey({columns:[t.guildId,t.eventId,t.userId]}),foreignKey({columns:[t.guildId,t.eventId],foreignColumns:[communityEvents.guildId,communityEvents.id]}).onDelete('cascade'),foreignKey({columns:[t.guildId,t.userId],foreignColumns:[guildMembers.guildId,guildMembers.userId]}).onDelete('cascade')]);
export const communityPolls=pgTable('community_polls',{
  guildId:gid(),id:id(),channelId:text('channel_id').notNull(),title:text('title').notNull(),options:text('options').array().notNull(),closesAt:ts('closes_at').notNull(),status:text('status').notNull().default('open'),createdBy:text('created_by').notNull(),createdAt:created(),version:version(),
},t=>[primaryKey({columns:[t.guildId,t.id]})]);
export const pollVotes=pgTable('poll_votes',{
  guildId:scope(),pollId:uuid('poll_id').notNull(),userId:text('user_id').notNull(),choice:integer('choice').notNull(),createdAt:created(),
},t=>[primaryKey({columns:[t.guildId,t.pollId,t.userId]}),foreignKey({columns:[t.guildId,t.pollId],foreignColumns:[communityPolls.guildId,communityPolls.id]}).onDelete('cascade'),foreignKey({columns:[t.guildId,t.userId],foreignColumns:[guildMembers.guildId,guildMembers.userId]}).onDelete('cascade')]);
export const giveaways=pgTable('giveaways',{
  guildId:gid(),id:id(),channelId:text('channel_id').notNull(),title:text('title').notNull(),rewardCoin:amount('reward_coin').notNull(),eligibleRoleId:text('eligible_role_id'),closesAt:ts('closes_at').notNull(),status:text('status').notNull().default('open'),createdBy:text('created_by').notNull(),createdAt:created(),version:version(),
},t=>[primaryKey({columns:[t.guildId,t.id]})]);
export const giveawayEntries=pgTable('giveaway_entries',{
  guildId:scope(),giveawayId:uuid('giveaway_id').notNull(),userId:text('user_id').notNull(),createdAt:created(),
},t=>[primaryKey({columns:[t.guildId,t.giveawayId,t.userId]}),foreignKey({columns:[t.guildId,t.giveawayId],foreignColumns:[giveaways.guildId,giveaways.id]}).onDelete('cascade'),foreignKey({columns:[t.guildId,t.userId],foreignColumns:[guildMembers.guildId,guildMembers.userId]}).onDelete('cascade')]);
export const giveawayWinners=pgTable('giveaway_winners',{
  guildId:scope(),giveawayId:uuid('giveaway_id').notNull(),userId:text('user_id').notNull(),entryCount:integer('entry_count').notNull(),drawIndex:integer('draw_index').notNull(),drawnAt:ts('drawn_at').notNull(),claimedAt:ts('claimed_at'),
},t=>[primaryKey({columns:[t.guildId,t.giveawayId]}),foreignKey({columns:[t.guildId,t.giveawayId,t.userId],foreignColumns:[giveawayEntries.guildId,giveawayEntries.giveawayId,giveawayEntries.userId]}).onDelete('cascade')]);
export const tickets=pgTable('tickets',{
  guildId:scope(),id:id(),requesterUserId:text('requester_user_id').notNull(),sourceChannelId:text('source_channel_id').notNull(),channelId:text('channel_id'),subject:text('subject').notNull(),status:text('status').notNull().default('requested'),assigneeUserId:text('assignee_user_id'),createdAt:created(),updatedAt:updated(),closedAt:ts('closed_at'),expiresAt:ts('expires_at').notNull(),version:version(),
},t=>[primaryKey({columns:[t.guildId,t.id]}),foreignKey({columns:[t.guildId,t.requesterUserId],foreignColumns:[guildMembers.guildId,guildMembers.userId]}).onDelete('cascade'),uniqueIndex('ticket_one_active_idx').on(t.guildId,t.requesterUserId).where(sql`${t.status}<>'closed'`),index('ticket_retention_idx').on(t.guildId,t.expiresAt)]);
export const minigameSessions=pgTable('minigame_sessions',{
  guildId:gid(),id:id(),channelId:text('channel_id').notNull(),game:text('game').notNull(),question:text('question').notNull(),options:text('options').array().notNull(),correctChoice:integer('correct_choice').notNull(),rewardCoin:amount('reward_coin').notNull().default(0n),expiresAt:ts('expires_at').notNull(),state:text('state').notNull().default('open'),createdBy:text('created_by').notNull(),createdAt:created(),version:version(),
},t=>[primaryKey({columns:[t.guildId,t.id]})]);
export const minigameAnswers=pgTable('minigame_answers',{
  guildId:scope(),gameId:uuid('game_id').notNull(),userId:text('user_id').notNull(),choice:integer('choice').notNull(),correct:boolean('correct').notNull(),rewardCoin:amount('reward_coin').notNull().default(0n),createdAt:created(),
},t=>[primaryKey({columns:[t.guildId,t.gameId,t.userId]}),foreignKey({columns:[t.guildId,t.gameId],foreignColumns:[minigameSessions.guildId,minigameSessions.id]}).onDelete('cascade'),foreignKey({columns:[t.guildId,t.userId],foreignColumns:[guildMembers.guildId,guildMembers.userId]}).onDelete('cascade')]);
export const confessions=pgTable('confessions',{
  guildId:scope(),id:id(),authorUserId:text('author_user_id').notNull(),channelId:text('channel_id').notNull(),content:text('content').notNull(),status:text('status').notNull().default('pending'),reviewerId:text('reviewer_id'),createdAt:created(),expiresAt:ts('expires_at').notNull(),version:version(),
},t=>[primaryKey({columns:[t.guildId,t.id]}),foreignKey({columns:[t.guildId,t.authorUserId],foreignColumns:[guildMembers.guildId,guildMembers.userId]}).onDelete('cascade'),index('confession_expiry_idx').on(t.expiresAt)]);

