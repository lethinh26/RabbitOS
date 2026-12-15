import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {Pool} from 'pg';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {Database,migrate} from '@rabbit/database';
import {
  PgSessionStore,PgOAuthStateStore,PgConfirmationStore,PgIdempotencyStore,PgDeletionLedger,
  acquirePrivacyFence,withPrivacyFence,createSession,authenticateSession,hashToken,opaqueToken,idempotencyBinding,
  actionFingerprint,assertProcessingAllowed,
} from './index.js';

const url=process.env.TEST_DATABASE_URL;
const schema='rabbit_security_test_'+randomUUID().replace(/-/g,'');
const G='100000000000000001',H='100000000000000002',U='100000000000000003',V='100000000000000004';
const NOW=new Date('2026-01-01T00:00:00Z');
describe.skipIf(!url)('security PostgreSQL transaction contracts (requires TEST_DATABASE_URL)',()=>{
  let admin:Pool,db:Database,created=false;
  beforeAll(async()=>{
    // Explicit isolated test DB only. Never use DATABASE_URL or production data.
    const target=new URL(url!);
    if(!['localhost','127.0.0.1','[::1]','postgres'].includes(target.hostname)||
      !/^\/[a-zA-Z0-9_]*test[a-zA-Z0-9_]*$/.test(target.pathname))throw new Error('TEST_DATABASE_URL must target a dedicated local test database');
    admin=new Pool({connectionString:url,max:1});
    await admin.query('CREATE SCHEMA "'+schema+'"');
    created=true;
    db=new Database(new Pool({connectionString:url,max:6,options:'-c search_path='+schema+',public'}));
    const migrations=await migrate(db);
    expect(migrations).toContain('0003_security.sql');
    expect(await migrate(db)).toEqual([]);
    await db.upsertGuild({id:G,name:'Fixture A'});
    await db.upsertGuild({id:H,name:'Fixture B'});
    await db.upsertMember({guildId:G,userId:U});
    await db.upsertMember({guildId:G,userId:V});
  });
  afterAll(async()=>{
    if(db)await db.close();
    // Only the exact uniquely generated schema from this suite can be removed.
    if(created)await admin.query('DROP SCHEMA "'+schema+'" CASCADE');
    if(admin)await admin.end();
  });
  it('A-SEC-06 persists hashed sessions, expiration/revocation, and consumes OAuth state once under race',async()=>{
    const sessions=new PgSessionStore(db),states=new PgOAuthStateStore(db);
    const session=await createSession(sessions,{userId:U,now:NOW,ttlSeconds:60});
    expect((await authenticateSession(sessions,session.token,NOW)).userId).toBe(U);
    expect((await db.query('SELECT 1 FROM dashboard_sessions WHERE session_hash=$1',[session.token])).rowCount).toBe(0);
    await sessions.revoke(session.actor.sessionHash,NOW);
    await expect(authenticateSession(sessions,session.token,NOW)).rejects.toMatchObject({statusCode:401});
    const stateHash=hashToken(opaqueToken()),bindingHash=hashToken(opaqueToken());
    await states.create({stateHash,bindingHash,verifier:opaqueToken(),returnTo:'/dashboard',expiresAt:new Date(+NOW+60000)});
    expect(await states.consume(stateHash,hashToken(opaqueToken()),NOW)).toBeNull();
    const result=await Promise.all([states.consume(stateHash,bindingHash,NOW),states.consume(stateHash,bindingHash,NOW)]);
    expect(result.filter(Boolean)).toHaveLength(1);
    expect(await states.consume(stateHash,bindingHash,NOW)).toBeNull();
  });
  it('A-SEC-02 checks all confirmation bindings and prevents concurrent reuse',async()=>{
    const store=new PgConfirmationStore(db);
    const record={nonceHash:hashToken(opaqueToken()),guildId:G,actorId:U,actionType:'jail.request',planHash:actionFingerprint({duration:5}),expectedVersion:1,expiresAt:new Date(+NOW+60000)};
    await store.create(record);
    const match={...record,now:NOW};
    expect(await store.consume({...match,guildId:H})).toBe(false);
    expect(await store.consume({...match,actorId:V})).toBe(false);
    expect(await store.consume({...match,expectedVersion:2})).toBe(false);
    expect(await store.consume({...match,planHash:actionFingerprint({duration:99})})).toBe(false);
    const results=await Promise.all([store.consume(match),store.consume(match)]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });
  it('A-REP-01 durable idempotency shares the exact domain transaction and rolls back failure',async()=>{
    const store=new PgIdempotencyStore(db);
    const binding=idempotencyBinding({guildId:G,actorId:U,actionType:'fixture.update',key:'race-key',payload:{value:1}});
    let count=0;
    const mutate=async(client:Parameters<Parameters<Database['transaction']>[0]>[0])=>{
      count++;
      await client.query('UPDATE guild_members SET display_name=$3 WHERE guild_id=$1 AND user_id=$2',[G,U,'After']);
      return {updated:true};
    };
    const result=await Promise.all([store.execute(binding,mutate),store.execute(binding,mutate)]);
    expect(result).toEqual([{updated:true},{updated:true}]);
    expect(count).toBe(1);
    await expect(store.execute({...binding,fingerprint:actionFingerprint({value:2})},mutate)).rejects.toMatchObject({statusCode:409});
    const failed={...binding,key:'rollback-key'};
    await expect(store.execute(failed,async client=>{
      await client.query('UPDATE guild_members SET display_name=$3 WHERE guild_id=$1 AND user_id=$2',[G,U,'Not committed']);
      throw new Error('Synthetic transaction failure');
    })).rejects.toThrow('Synthetic transaction failure');
    expect((await db.query<{display_name:string}>('SELECT display_name FROM guild_members WHERE guild_id=$1 AND user_id=$2',[G,U])).rows[0]?.display_name).toBe('After');
    expect((await db.query('SELECT 1 FROM idempotency_records WHERE guild_id=$1 AND actor_id=$2 AND key=$3',[G,U,failed.key])).rowCount).toBe(0);
    expect(await store.execute(failed,mutate)).toEqual({updated:true});
  });
  it('A-SEC-08 deletion waits for cooperating writes, then blocks them; tombstone survives guild removal',async()=>{
    const ledger=new PgDeletionLedger(db);
    const memberScope={kind:'member' as const,guildId:G,userId:V};
    let release!:()=>void,entered!:()=>void;
    const hold=new Promise<void>(resolve=>{release=resolve;});
    const active=new Promise<void>(resolve=>{entered=resolve;});
    const writer=db.transaction(async client=>{
      await acquirePrivacyFence(client,memberScope);
      entered();
      await hold;
      await client.query('UPDATE guild_members SET display_name=$3 WHERE guild_id=$1 AND user_id=$2',[G,V,'Last before deletion']);
    });
    await active;
    const id=randomUUID();
    const deletion=ledger.record({deletionId:id,scope:memberScope,requestedAt:NOW});
    try{
      expect(await Promise.race([deletion.then(()=> 'completed'),delay(100).then(()=> 'waiting')])).toBe('waiting');
      expect(await ledger.isDeleted(memberScope)).toBe(false);
    }finally{release();}
    await writer;
    await deletion;
    await expect(withPrivacyFence(db,memberScope,async()=>true)).rejects.toMatchObject({statusCode:403});
    await expect(withPrivacyFence(db,{kind:'member',guildId:G,userId:U},async()=>true)).resolves.toBe(true);
    await ledger.complete(id,NOW);
    const guildId=randomUUID();
    await ledger.record({deletionId:guildId,scope:{kind:'guild',guildId:H},requestedAt:NOW});
    await db.query('DELETE FROM guilds WHERE id=$1',[H]);
    await expect(assertProcessingAllowed(ledger,{kind:'member',guildId:H,userId:U})).rejects.toMatchObject({statusCode:403});
    const page=await ledger.list(null,1);
    expect(page.entries).toHaveLength(1);
    expect(page.nextCursor).not.toBeNull();
    const next=await ledger.list(page.nextCursor,1);
    expect(next.entries).toHaveLength(1);
    expect(next.nextCursor).toBeNull();
    await expect(ledger.record({deletionId:id,scope:{kind:'member',guildId:G,userId:U},requestedAt:NOW})).rejects.toMatchObject({statusCode:409});
  });
});
