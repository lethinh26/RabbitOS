import {randomUUID} from 'node:crypto';
import {Pool} from 'pg';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {Database,migrate} from '@rabbit/database';
import {importLegacy,reconcileLegacy} from './index';
const url=process.env.TEST_DATABASE_URL;
const schema='rabbit_legacy_test_'+randomUUID().replace(/-/g,'');
const guild='100000000000000001',uid='200000000000000001';
const fixture={synthetic:true,guildId:guild,sourceNamespace:'fixture',snapshotAt:'2026-01-01T00:00:00Z',timezone:'UTC',members:[{sourceId:'abc',userId:uid,level:2,xp:'5',balance:'150',pingOnLevelUp:'No',warnings:[{sourceId:'warn-1',reason:'Synthetic historical warning',actorId:'200000000000000002',createdAt:'2025-01-01T00:00:00Z',active:'Yes'}]}]};
describe.skipIf(!url)('Legacy migration isolated PostgreSQL',()=>{
 let admin:Pool,db:Database,created=false;
 beforeAll(async()=>{
  const u=new URL(url!);if(!['127.0.0.1','localhost','postgres'].includes(u.hostname)||!/^\/[a-zA-Z0-9_]*test[a-zA-Z0-9_]*$/.test(u.pathname))throw new Error('Test database required');
  admin=new Pool({connectionString:url,max:1});await admin.query('CREATE SCHEMA "'+schema+'"');created=true;
  db=new Database(new Pool({connectionString:url,max:3,options:'-c search_path='+schema+',public'}));await migrate(db);await db.upsertGuild({id:guild,name:'Legacy synthetic test'});
 });
 afterAll(async()=>{if(db)await db.close();if(created)await admin.query('DROP SCHEMA "'+schema+'" CASCADE');if(admin)await admin.end();});
 it('replays cross-batch import once, reconciles both batches and rejects changed source',async()=>{
  const b1=randomUUID(),b2=randomUUID();
  expect(await importLegacy(db,fixture,guild,b1)).toMatchObject({imported:1,replayed:0});
  expect(await importLegacy(db,fixture,guild,b2)).toMatchObject({imported:0,replayed:1});
  expect((await reconcileLegacy(db,guild,b1)).actual).toMatchObject({members:1,coin:'150',xp:'5'});
  expect((await reconcileLegacy(db,guild,b2)).actual).toMatchObject({members:1,coin:'150',xp:'5'});
  expect((await db.query('SELECT count(*)::int n FROM coin_transactions WHERE guild_id=$1',[guild])).rows[0]?.n).toBe(1);
  expect((await db.query('SELECT count(*)::int n FROM warnings WHERE guild_id=$1',[guild])).rows[0]?.n).toBe(1);
  expect((await db.query('SELECT count(*)::int n FROM action_executions WHERE guild_id=$1',[guild])).rows[0]?.n).toBe(0);
  await expect(importLegacy(db,{...fixture,members:[{...fixture.members[0],balance:'160'}]},guild,randomUUID())).rejects.toThrow();
 });
 it('imports unknown lifetime and zero wallet once, records released jail without new actions, reconciles provenance',async()=>{
  const userId='200000000000000005',batch=randomUUID(),second=randomUUID();
  const source={...fixture,members:[{sourceId:'zero',userId,level:3,xp:'10',balance:'0',pingOnLevelUp:'false',
    jails:[{sourceId:'j1',actorId:uid,reason:'Synthetic released history',startsAt:'2025-01-01T00:00:00Z',releasedAt:'2025-01-01T00:05:00Z',status:'released'}]}]};
  expect(await importLegacy(db,source,guild,batch)).toMatchObject({imported:1,replayed:0,summary:{openingEntries:0,unknownLifetime:1,historicalJails:1}});
  expect(await importLegacy(db,source,guild,second)).toMatchObject({imported:0,replayed:1});
  expect((await db.query('SELECT lifetime_xp,lifetime_provenance FROM member_levels WHERE guild_id=$1 AND user_id=$2',[guild,userId])).rows[0]).toEqual({lifetime_xp:null,lifetime_provenance:'unknown'});
  expect((await db.query('SELECT balance FROM wallets WHERE guild_id=$1 AND user_id=$2',[guild,userId])).rows[0]?.balance).toBe('0');
  expect((await db.query('SELECT 1 FROM coin_transactions WHERE guild_id=$1 AND wallet_user_id=$2',[guild,userId])).rowCount).toBe(0);
  expect((await db.query("SELECT status FROM jail_records WHERE guild_id=$1 AND user_id=$2",[guild,userId])).rows).toEqual([{status:'released'}]);
  expect((await db.query('SELECT 1 FROM action_executions WHERE guild_id=$1',[guild])).rowCount).toBe(0);
  expect(await reconcileLegacy(db,guild,batch)).toMatchObject({status:'matched',actual:{members:1,coin:'0',openingCoin:'0',openingEntries:0,unknownLifetime:1,historicalJails:1}});
  const rejected={...source,members:[{...source.members[0],sourceId:'active',userId:'200000000000000006',
    jails:[{...source.members[0]!.jails[0],status:'active',releasedAt:null}]}]};
  await expect(importLegacy(db,rejected,guild,randomUUID())).rejects.toMatchObject({statusCode:409});
  expect((await db.query("SELECT 1 FROM jail_records WHERE guild_id=$1 AND status<>'released'",[guild])).rowCount).toBe(0);
 });
});
