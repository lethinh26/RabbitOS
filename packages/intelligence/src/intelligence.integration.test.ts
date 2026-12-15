import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll,beforeAll,describe,expect,it } from 'vitest';
import { Database,migrate } from '@rabbit/database';
import { developmentGuildSettings } from '@rabbit/contracts';
import { PgMemoryStore,PgKnowledgeStore,VersionedConfigStore,EvaluationStore,defaultPersonality } from './index.js';

const url=process.env.TEST_DATABASE_URL;
const schema='rabbit_intelligence_test_'+randomUUID().replace(/-/g,'');
const G='100000000000000021',H='100000000000000022',U='200000000000000021',V='200000000000000022';
describe.skipIf(!url)('intelligence PostgreSQL (isolated TEST_DATABASE_URL)',()=>{
  let admin:Pool,db:Database,created=false;
  beforeAll(async()=>{
    const target=new URL(url!);
    if(!['localhost','127.0.0.1','[::1]','postgres'].includes(target.hostname)||!/^\/[a-zA-Z0-9_]*test[a-zA-Z0-9_]*$/.test(target.pathname))throw new Error('Dedicated local test DB required');
    admin=new Pool({connectionString:url,max:1});await admin.query('CREATE SCHEMA "'+schema+'"');created=true;
    db=new Database(new Pool({connectionString:url,max:8,options:'-c search_path='+schema+',public'}));await migrate(db);
    for(const g of [G,H]){await db.upsertGuild({id:g,name:'Synthetic fixture'});for(const userId of [U,V])await db.upsertMember({guildId:g,userId});const settings=developmentGuildSettings();settings.privacy.noticeVersion='notice-v1';await db.updateGuildSettings(g,1,settings);}
  });
  afterAll(async()=>{if(db)await db.close();if(created)await admin.query('DROP SCHEMA "'+schema+'" CASCADE');if(admin)await admin.end();});
  it('A-MEM-01/02/03/04 explicit notice/consent, actor-bound one-time confirmation, aliases and revoke',async()=>{
    const m=new PgMemoryStore(db);
    const candidate={key:'alias' as const,value:'Riri',sourceTurnId:'turn',requiresConfirmation:true as const};
    await expect(m.propose(G,U,candidate)).rejects.toMatchObject({code:'FORBIDDEN'});
    await expect(m.setConsent(G,U,'wrong',true)).rejects.toMatchObject({code:'CONFLICT'});
    await m.setConsent(G,U,'notice-v1',true);await m.setConsent(G,V,'notice-v1',true);
    const p=await m.propose(G,U,candidate);
    await expect(m.confirm(G,V,p.token,'guild')).rejects.toMatchObject({code:'CONFLICT'});
    const result=await Promise.allSettled([m.confirm(G,U,p.token,'guild'),m.confirm(G,U,p.token,'guild')]);
    expect(result.filter(r=>r.status==='fulfilled')).toHaveLength(1);
    expect(await m.resolveAlias(G,'RIRI')).toEqual({kind:'one',userId:U});
    const p2=await m.propose(G,V,candidate);await m.confirm(G,V,p2.token,'guild');
    expect(await m.resolveAlias(G,'riri')).toEqual({kind:'ambiguous'});
    expect(await m.resolveAlias(H,'riri')).toEqual({kind:'none'});
    const stale=await m.propose(G,U,candidate);await m.setConsent(G,U,'notice-v1',false);
    await expect(m.confirm(G,U,stale.token)).rejects.toMatchObject({code:'FORBIDDEN'});
    expect(await m.list(G,U)).toEqual([]);
    expect(await m.resolveAlias(G,'riri')).toEqual({kind:'one',userId:V});
  });
  it('A-RAG-01/02 ACL precedes FTS, published revision invalidates stale hits, vector changes never mix',async()=>{
    const k=new PgKnowledgeStore(db);
    const doc={title:'Rules',body:'Synthetic rules for community',source:'fixture',license:'fixture',accessScope:{kind:'public' as const},allowEmbedding:true};
    const p=await k.createDraft(G,doc),s=await k.createDraft(G,{...doc,title:'Private Rules',body:'Private rules for staff',accessScope:{kind:'staff'}});
    await k.publish(G,p.id,p.version);await k.publish(G,s.id,s.version);
    const publicAudience={guildId:G,channelId:'public',staffOnly:false,authorize:async()=>true};
    const hits=await k.search(publicAudience,'rules');
    expect(hits.map(h=>h.documentId)).toEqual([p.id]);
    expect((await k.search({...publicAudience,staffOnly:true},'rules')).map(h=>h.documentId)).toContain(s.id);
    expect(await k.search({...publicAudience,guildId:H},'rules')).toEqual([]);
    const draft=await k.saveDraft(G,p.id,p.version,{...doc,body:'Updated public rules'});
    await expect(k.publish(G,p.id,p.version,draft.draftVersion+1)).rejects.toMatchObject({code:'CONFLICT'});
    await k.publish(G,p.id,p.version,draft.draftVersion);
    expect(await k.isCurrent(publicAudience,hits)).toBe(false);
    await db.query("UPDATE knowledge_chunks SET embedding='[1,0]'::jsonb,embedding_model='old',embedding_version='1',embedding_dimension=2 WHERE guild_id=$1 AND document_id=$2",[G,p.id]);
    expect(await k.vectorSearch(publicAudience,[1,0],'new','2')).toEqual([]);
    expect(await k.invalidateEmbeddings(G,'new','2',2)).toBe(1);
  });
  it('A-UI-04/A-MOD-09 immutable version and rollback, mock eval cannot approve',async()=>{
    const store=new VersionedConfigStore(db);
    const first=await store.createDraft(G,'personality',U,defaultPersonality,null);
    await store.publish(G,'personality',first.version,null);
    const second=await store.createDraft(G,'personality',U,{...defaultPersonality,strictness:90},first.version);
    expect((await store.previewPersonality(G,second.version)).simulated).toBe(true);
    await expect(store.publish(G,'personality',second.version,null)).rejects.toMatchObject({code:'CONFLICT'});
    await store.publish(G,'personality',second.version,first.version);
    await store.rollback(G,'personality',first.version,second.version);
    expect((await store.activePersonality(G))?.settings.strictness).toBe(60);
    const ev=new EvaluationStore(db);
    const result=await ev.record(G,{datasetVersion:'fixture',fingerprint:'a'.repeat(64),category:'personal_insult',cases:[],actualProvider:false,zeroLeakage:true,criticalRegressions:0,shadowValidated:false,lowRisk:true});
    expect(result.eligible).toBe(false);
    await expect(ev.approve(G,result.id,'a'.repeat(64),U)).rejects.toMatchObject({code:'FORBIDDEN'});
  });
});
