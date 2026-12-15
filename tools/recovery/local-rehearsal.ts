import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {Database,migrate} from '@rabbit/database';
import {PrivacyDeletionService,PgDeletionLedger} from '@rabbit/security';
import {assertBefore,assertErased,guildScope,memberScope,offlineSyntheticPurge,seedRecoveryFixture} from './fixture.js';

// Not a general restore CLI. Only the repository's local synthetic Docker
// Compose instance, fresh random databases, no user-supplied backup.
if(process.argv.length!==3||process.argv[2]!=='--confirm-synthetic'||process.env.APP_ENV!=='test'){
  throw new Error('APP_ENV=test and --confirm-synthetic required');
}
const testUrl=new URL(process.env.TEST_DATABASE_URL??'');
assert.equal(testUrl.protocol,'postgresql:');
assert.equal(testUrl.hostname,'127.0.0.1');
assert.equal(testUrl.port,'55432');
assert.equal(testUrl.pathname,'/rabbit_test');
assert.equal(testUrl.username,'rabbit');
assert.equal(testUrl.search,'');
const container='rabbit-ai-local-db-1';
function docker(args:string[]):string{
  return execFileSync('docker',args,{encoding:'utf8',timeout:60000,stdio:['ignore','pipe','pipe']}).trim();
}
const inspect=(format:string)=>docker(['inspect','--format',format,container]);
assert.equal(inspect('{{index .Config.Labels "com.docker.compose.project"}}'),'rabbit-ai-local');
assert.equal(inspect('{{index .Config.Labels "com.docker.compose.service"}}'),'db');
assert.match(inspect('{{.Config.Image}}'),/^postgres@sha256:526f86d93c6ea08fd3f1fe5605650cacc781b2c6013169a0ad8f42c7d3d84f32$/);
assert.equal(docker(['port',container,'5432/tcp']),'127.0.0.1:55432');
const suffix=randomUUID().replace(/-/g,'').slice(0,16);
const sourceName='rabbit_privacy_src_test_'+suffix,restoreName='rabbit_privacy_dst_test_'+suffix;
const dump='/tmp/rabbit-privacy-'+suffix+'.dump';
const inside=(...args:string[])=>docker(['exec',container,...args]);
const url=(name:string)=>{const u=new URL(testUrl);u.pathname='/'+name;return u.toString();};
let source:Database|undefined,restored:Database|undefined,sourceCreated=false,restoreCreated=false,dumpCreated=false;
const start=performance.now();
try{
  inside('createdb','-U','rabbit',sourceName);sourceCreated=true;
  inside('createdb','-U','rabbit',restoreName);restoreCreated=true;
  source=new Database(url(sourceName));
  const migrations=await migrate(source);
  const fixture=await seedRecoveryFixture(source);
  await assertBefore(source,fixture);
  const dumpStart=performance.now();
  inside('pg_dump','-U','rabbit','-d',sourceName,'-Fc','--no-owner','--no-acl','-f',dump);
  dumpCreated=true;
  const dumpMs=Math.round(performance.now()-dumpStart);
  const bytes=Number(inside('stat','-c','%s',dump));
  const sha256=inside('sha256sum',dump).split(/\s+/)[0]!;
  assert.ok(bytes>0&&/^[a-f0-9]{64}$/.test(sha256));
  const service=new PrivacyDeletionService(source,offlineSyntheticPurge);
  const member=await service.request({scope:memberScope,deletionId:randomUUID(),authorize:async()=>true});
  const guild=await service.request({scope:guildScope,deletionId:randomUUID(),authorize:async()=>true});
  assert.equal(member.completedAt,null);assert.equal(guild.completedAt,null);
  await service.process(member.deletionId);
  await service.process(guild.deletionId);
  assert.deepEqual(await service.processPending(),{completed:0,pending:0});
  await assertErased(source,fixture);
  const restoreStart=performance.now();
  inside('pg_restore','-U','rabbit','-d',restoreName,'--no-owner','--no-acl','--exit-on-error','--single-transaction',dump);
  const restoreMs=Math.round(performance.now()-restoreStart);
  restored=new Database(url(restoreName));
  assert.deepEqual(await migrate(restored),[]);
  // Prove a pre-deletion backup actually contains the now-erased data.
  await assertBefore(restored,fixture);
  const recovered=new PrivacyDeletionService(restored,offlineSyntheticPurge);
  const replayStart=performance.now();
  const replayed=await recovered.restore(new PgDeletionLedger(source));
  assert.equal(replayed,2);
  await assertErased(restored,fixture);
  const replayMs=Math.round(performance.now()-replayStart);
  assert.equal(await recovered.restore(new PgDeletionLedger(source)),2);
  await assertErased(restored,fixture);
  console.log(JSON.stringify({status:'PASS',postgres:inside('pg_dump','--version'),migrations,backupBytes:bytes,backupSha256:sha256,
    dumpMs,restoreMs,replayMs,elapsedMs:Math.round(performance.now()-start),authoritativeTombstones:replayed,
    restoredPreDeletionData:true,postReplayErasureVerified:true,repeatReplayVerified:true},null,2));
}finally{
  await restored?.close();
  await source?.close();
  // Only the exact fresh artifacts created by this invocation.
  if(restoreCreated)inside('dropdb','-U','rabbit',restoreName);
  if(sourceCreated)inside('dropdb','-U','rabbit',sourceName);
  if(dumpCreated)inside('rm','-f',dump);
}
