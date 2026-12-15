import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { z } from 'zod';
import { AppError, developmentGuildSettings, guildSettingsSchema, snowflakeSchema, type GuildSettings } from '@rabbit/contracts';
import { eq } from 'drizzle-orm';
import * as schema from './schema';
import * as securitySchema from './schema-security';
import * as engagementSchema from './schema-engagement';
export * from './schema';
export * from './schema-security';
export * from './schema-engagement';
export { migrate } from './migration';
export type { PoolClient, QueryResult, QueryResultRow } from 'pg';

type QueryPort={query<T extends QueryResultRow=QueryResultRow>(text:string,values?:unknown[]):Promise<QueryResult<T>>};
// Coordinate with the deletion ledger's exclusive locks. This also fences gateway
// upserts, which must never resurrect deleted subjects after an accepted deletion.
export async function acquireDataFence(client:QueryPort,guildId:string,userIds:readonly string[]=[]):Promise<void>{
  snowflakeSchema.parse(guildId);
  const ids=[...new Set(userIds.map(id=>snowflakeSchema.parse(id)))].sort();
  await client.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,0))',['rabbit:privacy:guild:'+guildId]);
  for(const id of ids)await client.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,0))',['rabbit:privacy:member:'+guildId+':'+id]);
  const tombstone=await client.query('SELECT 1 FROM deletion_ledger WHERE guild_id=$1 AND (scope_kind=\'guild\' OR (scope_kind=\'member\' AND user_id=ANY($2::text[]))) LIMIT 1',[guildId,ids]);
  if(tombstone.rowCount)throw new AppError('FORBIDDEN','Data scope is deleted');
}

export class Database {
  readonly pool: Pool;
  readonly drizzle;
  constructor(connection: string | Pool) {
    this.pool = typeof connection === 'string' ? new Pool({ connectionString: connection, max: 8, connectionTimeoutMillis: 5000, statement_timeout: 15000 }) : connection;
    this.drizzle = drizzle(this.pool, { schema:{...schema,...securitySchema,...engagementSchema} });
  }
  query<T extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<T>> {
    return this.pool.query<T>(text, values);
  }
  async transaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let discard = false;
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { discard = true; }
      throw error;
    } finally {
      client.release(discard);
    }
  }
  async close(): Promise<void> { await this.pool.end(); }

  async upsertGuild(input: { id: string; name: string; active?: boolean }): Promise<void> {
    const value = z.object({id:snowflakeSchema,name:z.string().min(1).max(200),active:z.boolean().optional()}).parse(input);
    await this.transaction(async client => {
      await acquireDataFence(client,value.id);
      await client.query('INSERT INTO guilds(id,name,active) VALUES($1,$2,$3) ON CONFLICT(id) DO UPDATE SET name=EXCLUDED.name,active=EXCLUDED.active,updated_at=now()', [value.id,value.name,value.active??true]);
      const settings = developmentGuildSettings();
      await client.query('INSERT INTO guild_settings(guild_id,version,settings) VALUES($1,$2,$3) ON CONFLICT(guild_id) DO NOTHING',[value.id,settings.version,settings]);
      await client.query('INSERT INTO economy_config(guild_id) VALUES($1) ON CONFLICT DO NOTHING',[value.id]);
    });
  }
  async upsertMember(input: { guildId:string; userId:string; displayName?:string|null; roleIds?:string[]; status?:'active'|'left' }): Promise<void> {
    const value=z.object({guildId:snowflakeSchema,userId:snowflakeSchema,displayName:z.string().max(200).nullable().optional(),roleIds:z.array(snowflakeSchema).max(300).optional(),status:z.enum(['active','left']).optional()}).parse(input);
    await this.transaction(async client=>{
      await acquireDataFence(client,value.guildId,[value.userId]);
      const guild=await client.query('SELECT 1 FROM guilds WHERE id=$1 AND active FOR SHARE',[value.guildId]);
      if(!guild.rowCount)throw new AppError('NOT_FOUND','Guild unavailable');
      await client.query(
      'INSERT INTO guild_members(guild_id,user_id,display_name,role_ids,status) VALUES($1,$2,$3,COALESCE($4::jsonb,\'[]\'),COALESCE($5,\'active\')) ON CONFLICT(guild_id,user_id) DO UPDATE SET display_name=COALESCE($3,guild_members.display_name),role_ids=COALESCE($4::jsonb,guild_members.role_ids),status=COALESCE($5,guild_members.status),updated_at=now()',
      [value.guildId,value.userId,value.displayName??null,value.roleIds===undefined?null:JSON.stringify(value.roleIds),value.status??null]);
    });
  }
  async getGuildSettings(guildId: string): Promise<GuildSettings | null> {
    snowflakeSchema.parse(guildId);
    const available=await this.query('SELECT 1 FROM guilds WHERE id=$1 AND active AND NOT EXISTS(SELECT 1 FROM deletion_ledger WHERE guild_id=$1 AND scope_kind=\'guild\')',[guildId]);
    if(!available.rowCount)return null;
    const [row] = await this.drizzle.select({ settings: schema.guildSettings.settings, version: schema.guildSettings.version }).from(schema.guildSettings).where(eq(schema.guildSettings.guildId,guildId)).limit(1);
    return row ? guildSettingsSchema.parse({...row.settings,version:row.version}) : null;
  }
  async updateGuildSettings(guildId: string, expectedVersion: number, settings: GuildSettings): Promise<GuildSettings> {
    snowflakeSchema.parse(guildId);
    const next=guildSettingsSchema.parse({...settings,version:expectedVersion+1});
    return this.transaction(async client=>{
      await acquireDataFence(client,guildId);
      await client.query('SELECT id FROM guilds WHERE id=$1 FOR UPDATE',[guildId]);
      const result=await client.query('UPDATE guild_settings SET settings=$3,version=$4,updated_at=now() WHERE guild_id=$1 AND version=$2 RETURNING version',[guildId,expectedVersion,next,next.version]);
      if (!result.rowCount) throw new AppError('CONFLICT','Guild settings version changed');
      await client.query('UPDATE guilds SET locale=$2,updated_at=now() WHERE id=$1',[guildId,next.locale]);
      return next;
    });
  }
}
