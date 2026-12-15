import { readFile } from 'node:fs/promises';
import { Database, migrate } from './index';

const direct=process.env.DATABASE_URL;
const file=process.env.DATABASE_URL_FILE;
if((!direct&&!file)||(direct&&file)) throw new Error('Set exactly one of DATABASE_URL and DATABASE_URL_FILE');
const db=new Database(direct??(await readFile(file!,'utf8')).trim());
try {
  const migrations=await migrate(db, process.env.RABBIT_MIGRATIONS_DIR);
  process.stdout.write(`Applied migrations: ${migrations.join(', ')||'none (already current)'}\n`);
} finally { await db.close(); }
