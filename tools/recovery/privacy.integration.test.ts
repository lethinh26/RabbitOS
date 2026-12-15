import {randomUUID} from 'node:crypto';
import {Pool} from 'pg';
import {afterAll,beforeAll,describe,expect,it,vi} from 'vitest';
import {Database,migrate} from '@rabbit/database';
import {PrivacyDeletionService,type PrivacyTransientPurge} from '@rabbit/security';
import {assertBefore,assertErased,guildScope,memberScope,seedRecoveryFixture,type RecoveryFixture} from './fixture.js';

const url=process.env.TEST_DATABASE_URL;
const schema='rabbit_privacy_test_'+randomUUID().replace(/-/g,'');
describe.skipIf(!url)('A-SEC-08 full relational deletion and retry',()=>{
  let admin:Pool,db:Database,fixture:RecoveryFixture,created=false;
  beforeAll(async()=>{
    const u=new URL(url!);
    if(!['127.0.0.1','localhost','postgres'].includes(u.hostname)||!/^\/[a-zA-Z0-9_]*test[a-zA-Z0-9_]*$/.test(u.pathname))throw new Error('Dedicated test DB required');
    admin=new Pool({connectionString:url,max:1});
    await admin.query('CREATE SCHEMA "'+schema+'"');created=true;
    db=new Database(new Pool({connectionString:url,max:4,options:'-c search_path='+schema+',public'}));
    await migrate(db);fixture=await seedRecoveryFixture(db);
  });
  afterAll(async()=>{
    if(db)await db.close();
    if(created)await admin.query('DROP SCHEMA "'+schema+'" CASCADE');
    if(admin)await admin.end();
  });
  it('fences immediately, retries failed transient purge, preserves other guild and unrelated money/sanctions',async()=>{
    const purge=vi.fn<PrivacyTransientPurge['purge']>().mockRejectedValueOnce(new Error('Bot acknowledgement unavailable')).mockResolvedValue(undefined);
    const service=new PrivacyDeletionService(db,{purge});
    const denied=randomUUID();
    await expect(service.request({scope:memberScope,deletionId:denied,authorize:async()=>false})).rejects.toMatchObject({statusCode:403});
    expect((await db.query('SELECT 1 FROM deletion_ledger WHERE deletion_id=$1',[denied])).rowCount).toBe(0);
    const req=await service.request({scope:memberScope,deletionId:randomUUID(),authorize:async()=>true});
    expect(req.completedAt).toBeNull();
    await expect(db.upsertMember({guildId:memberScope.guildId,userId:memberScope.userId})).rejects.toMatchObject({statusCode:403});
    expect(await service.processPending()).toEqual({completed:0,pending:1});
    await assertBefore(db,fixture);
    expect((await db.query('SELECT completed_at FROM deletion_ledger WHERE deletion_id=$1',[req.deletionId])).rows[0]?.completed_at).toBeNull();
    expect(purge.mock.calls[0]?.[1].actionIds).toContain(fixture.actionId);
    expect(purge.mock.calls[0]?.[1].eventIds).toContain(fixture.outboxId);
    expect(purge.mock.calls[0]?.[1].aiRequestIds).toContain(fixture.aiId);
    await service.request({scope:guildScope,deletionId:randomUUID(),authorize:async()=>true});
    expect(await service.processPending()).toEqual({completed:2,pending:0});
    await assertErased(db,fixture);
    expect(await service.processPending()).toEqual({completed:0,pending:0});
    expect((await service.process(req.deletionId)).completedAt).toBeInstanceOf(Date);
    expect(purge).toHaveBeenCalledTimes(3);
  });
});
