import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import type { Database } from './index';

/**
 * Explicit SQL migrations, run atomically and serialized per database.
 * Migration files are immutable after application; hashes detect accidental edits.
 */
export async function migrate(db: Database, directory = fileURLToPath(new URL('../migrations/',import.meta.url))): Promise<string[]> {
  const files=(await readdir(directory)).filter(file=>/^\d{4}_[a-z0-9_]+\.sql$/.test(file)).sort();
  if (!files.length || new Set(files.map(file=>file.slice(0,4))).size!==files.length) throw new Error('Missing or conflicting SQL migration files');
  const client=await db.pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(hashtextextended('rabbit:database:migrate',0))");
    await client.query('CREATE TABLE IF NOT EXISTS rabbit_schema_migrations(name text PRIMARY KEY,sha256 text NOT NULL,applied_at timestamptz NOT NULL DEFAULT now())');
    const existing=await client.query<{name:string;sha256:string}>('SELECT name,sha256 FROM rabbit_schema_migrations ORDER BY name');
    const known=new Map(existing.rows.map(row=>[row.name,row.sha256]));
    const applied: string[]=[];
    const names=new Set(files);
    for(const name of known.keys()) if(!names.has(name)) throw new Error('An applied SQL migration is missing: '+name);
    for(const file of files) {
      const sql=await readFile(resolve(directory,file),'utf8');
      const checksum=createHash('sha256').update(sql.replace(/\r\n/g,'\n')).digest('hex');
      if(known.has(file)) {
        if(known.get(file)!==checksum) throw new Error('SQL migration checksum mismatch: '+file);
        continue;
      }
      if(existing.rows.some(row=>row.name>file)) throw new Error('Out-of-order SQL migration: '+file);
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO rabbit_schema_migrations(name,sha256) VALUES($1,$2)',[file,checksum]);
        await client.query('COMMIT');
        applied.push(file);
      } catch(error) { await client.query('ROLLBACK'); throw error; }
    }
    return applied;
  } finally {
    try { await client.query("SELECT pg_advisory_unlock(hashtextextended('rabbit:database:migrate',0))"); client.release(); }
    catch { client.release(true); }
  }
}
