import {randomUUID,randomBytes} from 'node:crypto';
import {Pool} from 'pg';
import {Database,migrate} from '@rabbit/database';
import {permissions,developmentGuildSettings,AppError} from '@rabbit/contracts';
import {PgSessionStore,PgOAuthStateStore,createSession,type RoleBroker} from '@rabbit/security';
import {createApi} from '../apps/api/src/app';
import {aiRoutes} from '../apps/api/src/ai-routes';
const url=process.env.TEST_DATABASE_URL;
if(process.env.APP_ENV!=='test'||!url)throw new Error('Explicit isolated test environment required');
const target=new URL(url);
if(!['127.0.0.1','localhost','postgres'].includes(target.hostname)||!/^\/[a-zA-Z0-9_]*test[a-zA-Z0-9_]*$/.test(target.pathname))throw new Error('Test DB only');
const G='100000000000000001',O='200000000000000001',M='200000000000000002',T='200000000000000003',C='300000000000000001';
const schema='rabbit_browser_test_'+randomUUID().replace(/-/g,'');
const admin=new Pool({connectionString:url,max:1});
await admin.query('CREATE SCHEMA "'+schema+'"');
const db=new Database(new Pool({connectionString:url,max:6,options:'-c search_path='+schema+',public'}));
await migrate(db);
await db.upsertGuild({id:G,name:'Rabbit — Synthetic test'});
for(const [id,name] of [[O,'Owner fixture'],[M,'Member fixture'],[T,'Target fixture']] as const)await db.upsertMember({guildId:G,userId:id,displayName:name});
const settings=developmentGuildSettings();
settings.features.leveling=true;settings.features.economy=true;settings.features.reports=true;settings.channels.xpEnabled=[C];settings.privacy.noticeVersion='synthetic-notice-v1';settings.roles.member='500000000000000001';settings.roles.jail='500000000000000002';
await db.updateGuildSettings(G,settings.version,settings);
await db.query('UPDATE economy_config SET daily_reward=20 WHERE guild_id=$1',[G]);
await db.query("INSERT INTO rule_versions(guild_id,version,status,rules,created_by) VALUES($1,1,'active',$2::jsonb,$3)",[G,JSON.stringify([{id:'RULE_01',title:'Fixture rule',definition:'Fixture',enabled:true,channelIds:[C],severity:'low',exceptions:[],actionPolicyId:'warning',allowedExamples:[],violationExamples:[]}]),O]);
const sessions=new PgSessionStore(db);
const roles:RoleBroker={
 async getMembership(guildId,userId){return guildId===G&&[O,M,T].includes(userId)?{guildId,userId,name:'Rabbit — Synthetic test',owner:userId===O,roleIds:[],permissions:userId===O?[...permissions]:['guild.read','levels.read','economy.read','reports.create','memory.self']}:null;},
 async listGuilds(userId){const v=await this.getMembership(G,userId);return v?[v]:[];}
};
const extra=aiRoutes(db);
const evidenceKey={key:randomBytes(32),version:1};
const app=await createApi({db,testFixtureRateBudget:true,auth:{sessions,states:new PgOAuthStateStore(db),roles,origin:'http://127.0.0.1:5173',secureCookies:false},evidenceKey,checkAssignableRole:async(g,u,r)=>g===G&&u===O&&['500000000000000003','500000000000000004'].includes(r),verifyEvidence:async(_a,target,refs)=>{if(target!==T||refs.some(r=>r.channelId!==C))throw new AppError('FORBIDDEN','Synthetic scope denied');},verifyChannel:async(_a,c)=>{if(c!==C)throw new AppError('FORBIDDEN','Synthetic scope denied');},checkHierarchy:async(a,t)=>a.id===O&&t!==O,resolveRule:async(_a,r)=>{if(r!=='RULE_01')throw new AppError('CONFLICT','Rule unavailable');return 1;},setupVerifier:{async verify(){return {ready:true,blockers:[]};}},registerExtra:async(a,c)=>{
 await extra(a,c);
 a.get('/__fixture/login/:role',async(r,reply)=>{
   const role=(r.params as {role:string}).role;
   if(!['owner','member','target'].includes(role))return reply.code(404).send();
   const s=await createSession(sessions,{userId:role==='owner'?O:role==='member'?M:T,now:new Date()});
   return reply.header('set-cookie','rabbit_session='+s.token+'; Path=/; HttpOnly; SameSite=Lax').redirect('/g/'+G+'/overview');
 });
}});
let stopping=false;
async function stop(){if(stopping)return;stopping=true;await app.close();await db.close();await admin.query('DROP SCHEMA "'+schema+'" CASCADE');await admin.end();}
process.once('SIGTERM',()=>void stop());process.once('SIGINT',()=>void stop());
await app.listen({host:'127.0.0.1',port:3100});
