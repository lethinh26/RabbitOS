import {randomUUID,randomBytes} from 'node:crypto';
import {Pool} from 'pg';
import sharp from 'sharp';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {Database,migrate} from '@rabbit/database';
import {developmentGuildSettings,permissions,AppError} from '@rabbit/contracts';
import {PgSessionStore,PgOAuthStateStore,createSession,type RoleBroker} from '@rabbit/security';
import {createApi} from './app';
const url=process.env.TEST_DATABASE_URL;
const schema='rabbit_evidence_test_'+randomUUID().replace(/-/g,'');
const G='100000000000000001',H='100000000000000002',U='200000000000000001',T='200000000000000002',O='200000000000000003',C='300000000000000001';
const origin='http://127.0.0.1:5173';
describe.skipIf(!url)('A-SEC-07 actual encrypted attachment and HTTP permission gate',()=>{
 let admin:Pool,db:Database,app:Awaited<ReturnType<typeof createApi>>,created=false,allowSource=true;
 let reporter:Record<string,string>,staff:Record<string,string>,target:Record<string,string>;
 beforeAll(async()=>{
  const u=new URL(url!);if(!['127.0.0.1','localhost','postgres'].includes(u.hostname)||!/^\/[a-zA-Z0-9_]*test[a-zA-Z0-9_]*$/.test(u.pathname))throw new Error('Test database required');
  admin=new Pool({connectionString:url,max:1});await admin.query('CREATE SCHEMA "'+schema+'"');created=true;
  db=new Database(new Pool({connectionString:url,max:4,options:'-c search_path='+schema+',public'}));await migrate(db);
  for(const g of [G,H]){
   await db.upsertGuild({id:g,name:'Evidence fixture'});
   for(const id of [U,T,O])await db.upsertMember({guildId:g,userId:id});
   const cfg=developmentGuildSettings();cfg.features.reports=true;cfg.privacy.noticeVersion='synthetic-notice';await db.updateGuildSettings(g,cfg.version,cfg);
  }
  const sessions=new PgSessionStore(db);
  const roles:RoleBroker={async getMembership(guildId,userId){return [G,H].includes(guildId)&&[U,T,O].includes(userId)?{guildId,userId,name:'Evidence fixture',owner:userId===O,roleIds:[],permissions:userId===O?[...permissions]:['guild.read','reports.create']}:null;},async listGuilds(){return [];}};
  app=await createApi({db,auth:{sessions,states:new PgOAuthStateStore(db),roles,origin,secureCookies:false},
   evidenceKey:{key:randomBytes(32),version:1},
   verifyEvidence:async(_a,targetId,refs)=>{if(!allowSource||targetId!==T||refs.some(r=>r.channelId!==C))throw new AppError('FORBIDDEN','Fixture scope unavailable');}});
  const headers=async(userId:string)=>{
   const s=await createSession(sessions,{userId,now:new Date()});
   const cookie='rabbit_session='+s.token;
   const me=await app.inject({method:'GET',url:'/api/v1/auth/me',headers:{cookie}});expect(me.statusCode).toBe(200);
   return {cookie,origin,'x-csrf-token':me.json().data.csrfToken};
  };
  reporter=await headers(U);staff=await headers(O);target=await headers(T);
 });
 afterAll(async()=>{if(app)await app.close();if(db)await db.close();if(created)await admin.query('DROP SCHEMA "'+schema+'" CASCADE');if(admin)await admin.end();});
 it('rejects spoofing, binds replay/version, encrypts bytes, denies wrong actor/guild, revocation and expiry',async()=>{
  const reports='/api/v1/guilds/'+G+'/reports';
  const createdReport=await app.inject({method:'POST',url:reports,headers:{...reporter,'idempotency-key':randomUUID()},payload:{targetId:T,reason:'Synthetic proof',anonymous:true,evidenceRefs:[{channelId:C,messageId:'400000000000000001',revision:1}]}});
  expect(createdReport.statusCode,createdReport.body).toBe(200);
  const report=createdReport.json().data,base=reports+'/'+report.id+'/attachments';
  const png=await sharp({create:{width:8,height:8,channels:3,background:'#f6dae1'}}).withMetadata({exif:{IFD0:{Artist:'Synthetic metadata'}}}).png().toBuffer();
  const upload=(bytes:Buffer,mime:string,version:number,key:string)=>{
   const boundary='rabbit-'+randomUUID();
   const payload=Buffer.concat([Buffer.from('--'+boundary+'\r\nContent-Disposition: form-data; name="file"; filename="ignored.png"\r\nContent-Type: '+mime+'\r\n\r\n'),bytes,Buffer.from('\r\n--'+boundary+'--\r\n')]);
   return app.inject({method:'POST',url:base,headers:{...reporter,'content-type':'multipart/form-data; boundary='+boundary,'idempotency-key':key,'if-match':String(version)},payload});
  };
  expect((await upload(png,'image/jpeg',report.version,randomUUID())).statusCode).toBe(400);
  const key=randomUUID(),result=await upload(png,'image/png',report.version,key);
  expect(result.statusCode,result.body).toBe(200);const a=result.json().data;
  expect(a.reportVersion).toBe(report.version+1);
  const replay=await upload(png,'image/png',report.version,key);
  expect(replay.statusCode,replay.body).toBe(200);expect(replay.json().data).toEqual(a);
  expect((await upload(png,'image/png',report.version,randomUUID())).statusCode).toBe(409);
  const stored=(await db.query<{ciphertext:Buffer;nonce:Buffer;tag:Buffer}>('SELECT ciphertext,nonce,tag FROM evidence_assets WHERE guild_id=$1 AND id=$2',[G,a.id])).rows[0]!;
  expect(stored.ciphertext.subarray(0,8).equals(png.subarray(0,8))).toBe(false);expect(stored.nonce.length).toBe(12);expect(stored.tag.length).toBe(16);
  const link=await app.inject({method:'GET',url:base+'/'+a.id+'/link',headers:staff});
  expect(link.statusCode,link.body).toBe(200);const token=link.json().data.token;
  const download=()=>app.inject({method:'GET',url:base+'/'+a.id+'?token='+encodeURIComponent(token),headers:staff});
  const downloaded=await download();expect(downloaded.statusCode,downloaded.body.slice(0,200)).toBe(200);
  expect(downloaded.headers['cache-control']).toBe('no-store');expect(downloaded.headers['content-type']).toContain('image/png');
  const meta=await sharp(downloaded.rawPayload).metadata();expect(meta.width).toBe(8);expect(meta.exif).toBeUndefined();
  expect((await app.inject({method:'GET',url:base+'/'+a.id+'?token='+encodeURIComponent(token),headers:reporter})).statusCode).toBe(403);
  expect((await app.inject({method:'GET',url:base+'/'+a.id+'/link',headers:target})).statusCode).toBe(403);
  expect((await app.inject({method:'GET',url:base.replace(G,H)+'/'+a.id+'/link',headers:staff})).statusCode).toBe(404);
  allowSource=false;expect((await download()).statusCode).toBe(403);allowSource=true;
  await db.query("UPDATE report_evidence SET expires_at=now()-interval '1 second' WHERE guild_id=$1 AND storage_ref=$2",[G,a.id]);
  expect((await download()).statusCode).toBe(403);
  await db.query('DELETE FROM report_evidence WHERE guild_id=$1 AND storage_ref=$2',[G,a.id]);
  expect((await db.query('SELECT 1 FROM evidence_assets WHERE guild_id=$1 AND id=$2',[G,a.id])).rowCount).toBe(0);
 });
});
