import {Database} from '@rabbit/database';
import {loadConfig} from '@rabbit/config';
import {readdir,readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve,join} from 'node:path';
const c=loadConfig('migrate');const db=new Database(c.DATABASE_URL);
try{
 const dir=resolve(process.env.RABBIT_MIGRATIONS_DIR??'packages/database/migrations');
 const files=(await readdir(dir)).filter(x=>/^\d{4}_[a-z0-9_]+\.sql$/.test(x)).sort();
 const rows=(await db.query<{name:string;sha256:string}>('SELECT name,sha256 FROM rabbit_schema_migrations ORDER BY name')).rows;
 if(rows.length!==files.length)throw new Error('Database migration count differs from source');
 for(const file of files){const sha=createHash('sha256').update((await readFile(join(dir,file),'utf8')).replace(/\r\n/g,'\n')).digest('hex');if(!rows.some(r=>r.name===file&&r.sha256===sha))throw new Error('Migration checksum mismatch: '+file);}
 console.log('Database migration checksums verified: '+files.length);
}finally{await db.close();}
