import {randomUUID} from 'node:crypto';
import {Pool} from 'pg';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {Database,migrate} from '@rabbit/database';
import {permissions} from '@rabbit/contracts';
import {PgSessionStore,PgOAuthStateStore,createSession,resolveGuildPermissions,type RoleBroker} from '@rabbit/security';
import {createApi} from './app';
const url=process.env.TEST_DATABASE_URL,schema='rabbit_access_test_'+randomUUID().replace(/-/g,'');
const G='100000000000000001',H='100000000000000002',O='200000000000000001',U='200000000000000002',R='500000000000000001';
const origin='http://127.0.0.1:5173';
describe.skipIf(!url)('HTTP owner grants, live SSE revocation and deletion request',()=>{
 let admin:Pool,db:Database,app:Awaited<ReturnType<typeof createApi>>,created=false,memberPresent=true,safeRole=true;
 let owner:Record<string,string>,member:Record<string,string>;
 beforeAll(async()=>{
  const u=new URL(url!);if(!['127.0.0.1','localhost','postgres'].includes(u.hostname)||!/^\/[a-zA-Z0-9_]*test[a-zA-Z0-9_]*$/.test(u.pathname))throw new Error('Test database required');
  admin=new Pool({connectionString:url,max:1});await admin.query('CREATE SCHEMA "'+schema+'"');created=true;
  db=new Database(new Pool({connectionString:url,max:6,options:'-c search_path='+schema+',public'}));await migrate(db);
  for(const g of [G,H]){await db.upsertGuild({id:g,name:'Access fixture'});for(const id of [O,U])await db.upsertMember({guildId:g,userId:id});}
  const sessions=new PgSessionStore(db);
  const roles:RoleBroker={async getMembership(guildId,userId){
   if(guildId!==G||![O,U].includes(userId)||userId===U&&!memberPresent)return null;
   const roleIds=userId===U?[R]:[];
   const grants=(await db.query<{role_id:string;permission:string}>('SELECT role_id,permission FROM staff_permissions WHERE guild_id=$1',[guildId])).rows.map(x=>({roleId:x.role_id,permission:x.permission}));
   return {guildId,userId,name:'Access fixture',owner:userId===O,roleIds,permissions:resolveGuildPermissions({owner:userId===O,activeMember:true,roleIds,grants})};
  },async listGuilds(){return [];}};
  app=await createApi({db,auth:{sessions,states:new PgOAuthStateStore(db),roles,origin,secureCookies:false},checkAssignableRole:async(g,a,r)=>safeRole&&g===G&&a===O&&r===R,sseIntervalMs:50});
  const headers=async(userId:string)=>{const s=await createSession(sessions,{userId,now:new Date()});const cookie='rabbit_session='+s.token;const me=await app.inject({method:'GET',url:'/api/v1/auth/me',headers:{cookie}});return {cookie,origin,'x-csrf-token':me.json().data.csrfToken};};
  owner=await headers(O);member=await headers(U);
 });
 afterAll(async()=>{if(app)await app.close();if(db)await db.close();if(created)await admin.query('DROP SCHEMA "'+schema+'" CASCADE');if(admin)await admin.end();});
 const base='/api/v1/guilds/'+G;
 it('requires current owner, safe role and version; same key cannot change payload',async()=>{
  const payload={expectedVersion:1,grants:[{roleId:R,permission:'reports.read'}]},key=randomUUID();
  const patch=(h:Record<string,string>,p:typeof payload,k=randomUUID(),g=G)=>app.inject({method:'PATCH',url:'/api/v1/guilds/'+g+'/permissions',headers:{...h,'idempotency-key':k},payload:p});
  expect((await patch(member,payload)).statusCode).toBe(403);
  expect((await patch(owner,payload,randomUUID(),H)).statusCode).toBe(403);
  expect((await patch(owner,{...payload,grants:[{roleId:R,permission:'guild.permissions'}]})).statusCode).toBe(400);
  safeRole=false;expect((await patch(owner,payload)).statusCode).toBe(403);safeRole=true;
  const first=await patch(owner,payload,key);expect(first.statusCode,first.body).toBe(200);expect(first.json().data.version).toBe(2);
  const replay=await patch(owner,payload,key);expect(replay.statusCode,replay.body).toBe(200);expect(replay.json().data).toEqual(first.json().data);
  expect((await patch(owner,{expectedVersion:1,grants:[]},key)).statusCode).toBe(409);
  expect((await patch(owner,payload)).statusCode).toBe(409);
  expect((await app.inject({method:'GET',url:base+'/moderation/cases',headers:member})).statusCode).toBe(200);
  expect((await patch(owner,{expectedVersion:2,grants:[]})).statusCode).toBe(200);
  expect((await app.inject({method:'GET',url:base+'/moderation/cases',headers:member})).statusCode).toBe(403);
  expect((await db.query('SELECT * FROM staff_permissions WHERE guild_id=$1',[H])).rowCount).toBe(0);
  expect((await app.inject({method:'GET',url:base+'/permissions',headers:owner})).json().data.version).toBe(3);
  expect(permissions.includes('guild.permissions')).toBe(true);
 });
 it('uses actual HTTP stream and closes when current membership disappears',async()=>{
  const address=await app.listen({host:'127.0.0.1',port:0});
  const ac=new AbortController(),timeout=setTimeout(()=>ac.abort(),4000);
  try{
   const denied=await fetch(address+'/api/v1/guilds/'+H+'/events/stream',{headers:member,signal:ac.signal});expect(denied.status).toBe(403);
   const response=await fetch(address+base+'/events/stream',{headers:member,signal:ac.signal});
   expect(response.status).toBe(200);const reader=response.body!.getReader();const decoder=new TextDecoder();
   let received='';while(!received.includes('\n\n')){const part=await reader.read();if(part.done)break;received+=decoder.decode(part.value);}
   expect(received).toContain('event: invalidate');expect(received).not.toContain(U);
   memberPresent=false;let closed=false;for(let i=0;i<10;i++){const part=await reader.read();if(part.done){closed=true;break;}}expect(closed).toBe(true);
  }finally{clearTimeout(timeout);ac.abort();memberPresent=true;}
 });
 it('requires explicit self/guild deletion confirmation and fences future member writes',async()=>{
  const endpoint=base+'/privacy/deletions',deletionId=randomUUID();
  const request=(h:Record<string,string>,scope:string,confirmation:string)=>app.inject({method:'POST',url:endpoint,headers:h,payload:{deletionId,scope,confirmation}});
  expect((await request(member,'member','DELETE '+O)).statusCode).toBe(400);
  expect((await request(member,'guild','DELETE '+G)).statusCode).toBe(403);
  const accepted=await request(member,'member','DELETE '+U);expect(accepted.statusCode,accepted.body).toBe(200);expect(accepted.json().data.status).toBe('pending');
  expect((await request(member,'member','DELETE '+U)).json().data.deletionId).toBe(deletionId);
  expect((await app.inject({method:'GET',url:endpoint+'/'+deletionId,headers:owner})).statusCode).toBe(404);
  expect((await app.inject({method:'GET',url:base+'/overview',headers:member})).statusCode).toBe(403);
  expect((await db.query('SELECT 1 FROM deletion_ledger WHERE guild_id=$1 AND user_id=$2',[G,U])).rowCount).toBe(1);
 });
});
