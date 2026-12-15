import {createHash} from 'node:crypto';
import {readFile,stat} from 'node:fs/promises';
import {extname} from 'node:path';
import {Database} from '@rabbit/database';
import {AppError,snowflakeSchema} from '@rabbit/contracts';
import {validateLegacy,importLegacy,reconcileLegacy} from './index';

async function readManifest(path:string|undefined){
 if(!path||extname(path).toLowerCase()!=='.json')throw new AppError('VALIDATION','Explicit synthetic JSON input required');
 const info=await stat(path);
 if(!info.isFile()||info.size>16*1024*1024)throw new AppError('VALIDATION','Synthetic manifest must be a JSON file at most 16 MiB');
 const bytes=await readFile(path);
 if(bytes.length>16*1024*1024)throw new AppError('VALIDATION','Synthetic manifest too large');
 const input:unknown=JSON.parse(bytes.toString('utf8'));
 return {input,fileSha256:createHash('sha256').update(bytes).digest('hex')};
}
async function main(){
 const [command,...args]=process.argv.slice(2);
 if(!command||!['validate','dry-run','import','reconcile'].includes(command))throw new AppError('VALIDATION','Use validate, dry-run, import or reconcile');
 const options=new Map<string,string>(),allowed=command==='reconcile'?['--guild','--batch']:command==='import'?['--guild','--batch','--input']:['--guild','--input'];
 for(let i=0;i<args.length;i+=2){
   const key=args[i],value=args[i+1];
   if(!key||!value||value.startsWith('--')||!allowed.includes(key)||options.has(key))throw new AppError('VALIDATION','Invalid or duplicate option');
   options.set(key,value);
 }
 const guild=snowflakeSchema.safeParse(options.get('--guild'));
 if(!guild.success)throw new AppError('VALIDATION','--guild must be a Discord snowflake');
 if(command==='validate'||command==='dry-run'){
   const {input,fileSha256}=await readManifest(options.get('--input'));
   const result=validateLegacy(input,guild.data);
   console.log(JSON.stringify({fileSha256,manifestFingerprint:result.sha256,summary:result.summary,quarantine:result.quarantine},null,2));
   if(result.quarantine.length)process.exitCode=1;
   return;
 }
 const url=process.env.TEST_DATABASE_URL;
 if(!url||process.env.APP_ENV!=='test')throw new AppError('FORBIDDEN','APP_ENV=test and explicit TEST_DATABASE_URL required');
 const target=new URL(url);
 if(!['postgresql:','postgres:'].includes(target.protocol)||!['127.0.0.1','localhost','[::1]'].includes(target.hostname)||
   !/^\/[A-Za-z0-9_]+_test$/.test(target.pathname)||target.search||target.hash)throw new AppError('FORBIDDEN','Only isolated local synthetic test DB permitted by this CLI');
 const batch=options.get('--batch');
 if(!batch)throw new AppError('VALIDATION','--batch required');
 const db=new Database(url);
 try{
   if(command==='import'){
     const {input,fileSha256}=await readManifest(options.get('--input'));
     console.log(JSON.stringify({fileSha256,...await importLegacy(db,input,guild.data,batch)},null,2));
   }else{
     const result=await reconcileLegacy(db,guild.data,batch);
     console.log(JSON.stringify(result,null,2));
     if(result.status!=='matched')process.exitCode=1;
   }
 }finally{await db.close();}
}
try{await main();}
catch(error){
 // Never log raw JSON, parser input, database errors, paths or credentials.
 console.error(error instanceof AppError?error.code+': '+error.message:'Legacy operation failed validation or dependency check');
 process.exitCode=1;
}
