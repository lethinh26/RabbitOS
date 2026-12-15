import {describe,expect,it,vi} from 'vitest';
import sharp from 'sharp';
import {
  assertCsrf,authenticateSession,createSession,csrfToken,hashToken,opaqueToken,
  authorizeGuild,listAuthorizedGuilds,resolveGuildPermissions,assertModerationHierarchy,
  previewAction,confirmAction,actionFingerprint,idempotencyBinding,replayReceipt,
  sanitizeEvidence,issueEvidenceLink,authorizeEvidenceDownload,
  executeDeletion,reapplyDeletionLedger,assertProcessingAllowed,
  type SessionRecord,type SessionStore,type ConfirmationRecord,type ConfirmationStore,
  type RoleBroker,type GuildMembership,type ActionPlan,type DeletionEntry,type DeletionLedger,type PrivacyPurge,type DeletionScope,
} from './index.js';

const G='100000000000000001',H='100000000000000002',U='100000000000000003',V='100000000000000004';
const ASSET='12345678-1234-4234-8234-123456789012';
const START=new Date('2026-01-01T00:00:00Z');
function sessions():SessionStore & {rows:Map<string,SessionRecord>} {
  const rows=new Map<string,SessionRecord>();
  return {rows,async create(row){if(rows.has(row.sessionHash))throw new Error('Duplicate');rows.set(row.sessionHash,{...row});},
    async findByHash(hash){return rows.get(hash)??null;},
    async revoke(hash,now){const row=rows.get(hash);if(row&&!row.revokedAt)row.revokedAt=now;}};
}
const membership=(guildId=G,permissions:readonly string[]=['guild.read','jail.write']):GuildMembership=>({
  guildId,userId:U,name:'Fixture',permissions,owner:false,roleIds:[V],
});
function roles(initial:GuildMembership|null=membership()):RoleBroker&{current:GuildMembership|null} {
  const broker:RoleBroker&{current:GuildMembership|null}={
    current:initial,async getMembership(guildId,userId){return broker.current?.guildId===guildId&&broker.current.userId===userId?broker.current:null;},
    async listGuilds(){return broker.current?[broker.current]:[];},
  };
  return broker;
}
function confirmations():ConfirmationStore {
  const rows=new Map<string,ConfirmationRecord>();
  return {async create(row){rows.set(row.nonceHash,row);},async consume(match){
    const row=rows.get(match.nonceHash);
    if(!row||row.expiresAt<=match.now||row.guildId!==match.guildId||row.actorId!==match.actorId||
      row.planHash!==match.planHash||row.actionType!==match.actionType||row.expectedVersion!==match.expectedVersion)return false;
    rows.delete(match.nonceHash);return true;
  }};
}
describe('A-SEC-06 opaque session and CSRF',()=>{
  it('hashes, rotates, expires and revokes; never stores the cookie token',async()=>{
    const store=sessions();
    const first=await createSession(store,{userId:U,now:START,ttlSeconds:60});
    expect(first.token).not.toBe(first.actor.sessionHash);
    expect(store.rows.has(first.token)).toBe(false);
    expect(store.rows.has(hashToken(first.token))).toBe(true);
    expect(await authenticateSession(store,first.token,START)).toEqual(first.actor);
    const second=await createSession(store,{userId:V,now:START,previousToken:first.token,ttlSeconds:60});
    expect(second.token).not.toBe(first.token);
    await expect(authenticateSession(store,first.token,START)).rejects.toMatchObject({statusCode:401});
    await expect(authenticateSession(store,second.token,new Date(+START+60000))).rejects.toMatchObject({statusCode:401});
    await store.revoke(second.actor.sessionHash,START);
    await expect(authenticateSession(store,second.token,START)).rejects.toMatchObject({statusCode:401});
  });
  it('rejects missing, mismatched and cross-origin CSRF values',()=>{
    const sessionToken=opaqueToken(),origin='https://example.test',token=csrfToken(sessionToken);
    const input={sessionToken,expectedOrigin:origin,origin,token};
    expect(()=>assertCsrf(input)).not.toThrow();
    expect(()=>assertCsrf({...input,origin:'https://evil.test'})).toThrow();
    expect(()=>assertCsrf({...input,origin:undefined})).toThrow();
    expect(()=>assertCsrf({...input,token:undefined})).toThrow();
    expect(()=>assertCsrf({...input,token:csrfToken(opaqueToken())})).toThrow();
    expect(token).not.toBe(sessionToken);
  });
});
describe('A-SEC-01/02 guild isolation and role revocation',()=>{
  it('requires current exact guild/member and explicit staff grants',async()=>{
    const broker=roles();
    expect((await authorizeGuild(broker,{userId:U},G,'jail.write')).guildId).toBe(G);
    await expect(authorizeGuild(broker,{userId:U},H)).rejects.toMatchObject({statusCode:403});
    await expect(authorizeGuild(broker,{userId:V},G)).rejects.toMatchObject({statusCode:403});
    broker.current=membership(G,['guild.read']);
    await expect(authorizeGuild(broker,{userId:U},G,'jail.write')).rejects.toMatchObject({statusCode:403});
    expect(await listAuthorizedGuilds(broker,{userId:V})).toEqual([]);
    expect(resolveGuildPermissions({activeMember:true,owner:false,roleIds:[V],grants:[{roleId:H,permission:'guild.permissions'}]})).not.toContain('guild.permissions');
    expect(resolveGuildPermissions({activeMember:false,owner:true,roleIds:[],grants:[]})).toEqual([]);
  });
  it('checks actor, bot and target hierarchy including owner and ties',()=>{
    const input={actorId:U,targetId:V,actorIsOwner:false,targetIsOwner:false,actorPosition:5,targetPosition:3,botPosition:6,botCanAct:true};
    expect(()=>assertModerationHierarchy(input)).not.toThrow();
    expect(()=>assertModerationHierarchy({...input,targetIsOwner:true})).toThrow();
    expect(()=>assertModerationHierarchy({...input,actorPosition:3})).toThrow();
    expect(()=>assertModerationHierarchy({...input,botPosition:3,actorIsOwner:true})).toThrow();
    expect(()=>assertModerationHierarchy({...input,targetId:U})).toThrow();
  });
  it('binds confirmation to role, actor, guild, plan, version, expiry and one use',async()=>{
    const broker=roles(),store=confirmations(),actor={userId:U},revalidate=vi.fn(async()=>undefined);
    const plan:ActionPlan={guildId:G,actorId:U,actionType:'jail.request',expectedVersion:2,payload:{targetId:V,duration:5}};
    const base={plan,actor,roles:broker,store,permission:'jail.write',now:START,revalidate};
    const preview=await previewAction(base);
    const confirmation={...base,nonce:preview.nonce,currentVersion:async()=>2};
    broker.current=membership(G,['guild.read']);
    await expect(confirmAction(confirmation)).rejects.toMatchObject({statusCode:403});
    broker.current=membership();
    await expect(confirmAction({...confirmation,actor:{userId:V}})).rejects.toMatchObject({statusCode:403});
    await expect(confirmAction({...confirmation,currentVersion:async()=>3})).rejects.toMatchObject({statusCode:409});
    await expect(confirmAction({...confirmation,plan:{...plan,payload:{targetId:V,duration:99}}})).rejects.toMatchObject({statusCode:409});
    await expect(confirmAction({...confirmation,now:new Date(+START+120000)})).rejects.toMatchObject({statusCode:409});
    const results=await Promise.allSettled([confirmAction(confirmation),confirmAction(confirmation)]);
    expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);
    expect(revalidate).toHaveBeenCalled();
  });
  it('canonicalizes action fingerprints and detects conflicting receipt reuse',()=>{
    expect(actionFingerprint({b:2,a:1})).toBe(actionFingerprint({a:1,b:2}));
    expect(()=>actionFingerprint({a:Infinity})).toThrow();
    const binding=idempotencyBinding({guildId:G,actorId:U,actionType:'reports.accept',key:'request-1',payload:{version:1}});
    const receipt={...binding,response:{accepted:true}};
    expect(replayReceipt(receipt,binding)).toEqual({accepted:true});
    expect(()=>replayReceipt(receipt,{...binding,actorId:V})).toThrow();
    expect(()=>replayReceipt(receipt,{...binding,fingerprint:actionFingerprint({version:2})})).toThrow();
    expect(()=>idempotencyBinding({guildId:G,actorId:U,actionType:'reports.accept',key:'bad key',payload:{}})).toThrow();
  });
});
describe('A-SEC-07 evidence safety',()=>{
  it('decodes, re-encodes and strips metadata; rejects spoofing, SVG, oversized dimensions and bytes',async()=>{
    const image=await sharp({create:{width:8,height:8,channels:3,background:'white'}}).jpeg().withMetadata().toBuffer();
    expect((await sharp(image).metadata()).exif).toBeDefined();
    const safe=await sanitizeEvidence(image,'image/jpeg');
    expect(safe.width).toBe(8);
    expect((await sharp(safe.bytes).metadata()).exif).toBeUndefined();
    await expect(sanitizeEvidence(image,'image/png')).rejects.toMatchObject({statusCode:400});
    await expect(sanitizeEvidence(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),'image/svg+xml')).rejects.toMatchObject({statusCode:400});
    await expect(sanitizeEvidence(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),'image/png')).rejects.toMatchObject({statusCode:400});
    await expect(sanitizeEvidence(Buffer.alloc(8*1024*1024+1),'image/jpeg')).rejects.toMatchObject({statusCode:400});
    const oversized=await sharp({create:{width:4097,height:1,channels:3,background:'white'}}).png().toBuffer();
    await expect(sanitizeEvidence(oversized,'image/png')).rejects.toMatchObject({statusCode:400});
  });
  it('binds a signed download to guild, actor and asset and reauthorizes',async()=>{
    let allowed=true;
    const input={guildId:G,actorId:U,assetId:ASSET,secret:Buffer.alloc(32,7),now:START,authorize:async()=>allowed};
    const token=await issueEvidenceLink(input);
    await expect(authorizeEvidenceDownload({...input,token})).resolves.toBeUndefined();
    await expect(authorizeEvidenceDownload({...input,token,guildId:H})).rejects.toMatchObject({statusCode:403});
    await expect(authorizeEvidenceDownload({...input,token,actorId:V})).rejects.toMatchObject({statusCode:403});
    await expect(authorizeEvidenceDownload({...input,token,now:new Date(+START+60000)})).rejects.toMatchObject({statusCode:403});
    allowed=false;
    await expect(authorizeEvidenceDownload({...input,token})).rejects.toMatchObject({statusCode:403});
  });
});
function ledger():DeletionLedger {
  const entries=new Map<string,DeletionEntry>();
  const sameScope=(a:DeletionScope,b:DeletionScope)=>a.kind===b.kind&&a.guildId===b.guildId&&
    (a.kind==='guild'||(b.kind==='member'&&a.userId===b.userId));
  return {
    async record(row){const old=entries.get(row.deletionId);if(old)return old;const entry={...row,completedAt:null};entries.set(row.deletionId,entry);return entry;},
    async isDeleted(scope){return [...entries.values()].some(row=>sameScope(scope,row.scope));},
    async complete(id,completedAt){const row=entries.get(id);if(!row)throw new Error('Missing');row.completedAt=completedAt;},
    async list(){return {entries:[...entries.values()],nextCursor:null};},
  };
}
describe('A-SEC-08 deletion lifecycle contract',()=>{
  it('fences before purge, keeps failed request pending, retries and reapplies from authoritative ledger',async()=>{
    const authoritative=ledger(),restored=ledger(),scope:DeletionScope={kind:'member',guildId:G,userId:U};
    const cancelPendingJobs=vi.fn(async()=>{await expect(assertProcessingAllowed(authoritative,scope)).rejects.toMatchObject({statusCode:403});});
    const purgeCache=vi.fn().mockRejectedValueOnce(new Error('Cache unavailable')).mockResolvedValue(undefined);
    const purge:PrivacyPurge={cancelPendingJobs,purgeCache,purgeDerived:vi.fn(async()=>undefined),purgeAssets:vi.fn(async()=>undefined),purgeRows:vi.fn(async()=>undefined)};
    const request={ledger:authoritative,purge,scope,deletionId:ASSET,now:()=>START,authorize:async()=>true};
    await expect(executeDeletion(request)).rejects.toThrow('Cache unavailable');
    expect((await authoritative.list(null,100)).entries[0]?.completedAt).toBeNull();
    await expect(assertProcessingAllowed(authoritative,scope)).rejects.toMatchObject({statusCode:403});
    await expect(assertProcessingAllowed(authoritative,{kind:'member',guildId:H,userId:U})).resolves.toBeUndefined();
    await expect(executeDeletion(request)).resolves.toMatchObject({completedAt:START});
    expect(await reapplyDeletionLedger({authoritative,restored,purge})).toBe(1);
    await expect(assertProcessingAllowed(restored,scope)).rejects.toMatchObject({statusCode:403});
    expect(purge.purgeRows).toHaveBeenCalledTimes(2);
  });
});
