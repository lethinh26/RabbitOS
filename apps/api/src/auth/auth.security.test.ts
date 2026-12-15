import {createHash} from 'node:crypto';
import Fastify from 'fastify';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {AppError} from '@rabbit/contracts';
import {
  createSession,hashToken,
  type SessionRecord,type SessionStore,type OAuthStateRecord,type OAuthStateStore,type RoleBroker,type GuildMembership,
} from '@rabbit/security';
import {registerAuth,requireActor,requireGuild,sessionCookieName,type AuthDeps} from './index.js';

const G='100000000000000001',H='100000000000000002',U='100000000000000003';
const ORIGIN='https://rabbit.test',START=new Date('2026-01-01T00:00:00Z');
function fixture() {
  const sessions=new Map<string,SessionRecord>(),states=new Map<string,OAuthStateRecord>();
  const sessionStore:SessionStore={
    async create(row){sessions.set(row.sessionHash,row);},
    async findByHash(hash){return sessions.get(hash)??null;},
    async revoke(hash,now){const row=sessions.get(hash);if(row)row.revokedAt=now;},
  };
  const stateStore:OAuthStateStore={
    async create(row){states.set(row.stateHash,row);},
    async consume(stateHash,bindingHash,now){
      const row=states.get(stateHash);
      if(!row||row.bindingHash!==bindingHash||row.expiresAt<=now)return null;
      states.delete(stateHash);return row;
    },
  };
  let membership:GuildMembership|null={guildId:G,userId:U,name:'Fixture guild',permissions:['guild.read','guild.configure'],owner:false,roleIds:[]};
  const broker:RoleBroker={
    async getMembership(guildId,userId){return membership?.guildId===guildId&&membership.userId===userId?membership:null;},
    async listGuilds(){return membership?[membership]:[];},
  };
  const clock={now:START};
  const fetchImpl=vi.fn<typeof fetch>();
  fetchImpl.mockImplementation(async(url,init)=>{
    if(String(url)==='https://discord.com/api/v10/oauth2/token'){
      expect(init?.redirect).toBe('error');
      expect(init?.body).toBeInstanceOf(URLSearchParams);
      return new Response(JSON.stringify({access_token:'synthetic_access',refresh_token:'synthetic_refresh',token_type:'Bearer',scope:'identify guilds'}),{status:200});
    }
    expect(String(url)).toBe('https://discord.com/api/v10/users/@me');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer synthetic_access');
    return new Response(JSON.stringify({id:U,locale:'en-US',email:'discard@example.test',username:'Fixture user'}),{status:200});
  });
  const deps:AuthDeps={sessions:sessionStore,states:stateStore,roles:broker,origin:ORIGIN,csrfSecret:'a'.repeat(32),
    oauth:{clientId:U,clientSecret:'synthetic-client-secret',redirectUri:ORIGIN+'/api/v1/auth/discord/callback',fetchImpl},
    sessionTtlSeconds:60,now:()=>clock.now};
  return {sessions,states,sessionStore,deps,fetchImpl,clock,setMembership:(value:GuildMembership|null)=>{membership=value;}};
}
const apps:ReturnType<typeof Fastify>[]=[];
async function makeApp(deps:AuthDeps) {
  const app=Fastify({logger:false});
  apps.push(app);
  app.setErrorHandler((error,_request,reply)=>{
    if(error instanceof AppError)return reply.code(error.statusCode).send({error:{code:error.code,message:error.message}});
    return reply.code(500).send({error:{code:'INTERNAL',message:'Internal error'}});
  });
  await registerAuth(app,deps);
  app.post('/api/v1/guilds/:guildId/settings',async(request)=>{
    const {guildId}=request.params as {guildId:string};
    await requireGuild(request,guildId,'guild.configure');
    return {actor:(await requireActor(request)).userId};
  });
  app.get('/api/v1/guilds/:guildId/private',async(request)=>{
    const {guildId}=request.params as {guildId:string};
    await requireGuild(request,guildId,'guild.configure');
    return {private:true};
  });
  return app;
}
afterEach(async()=>{await Promise.all(apps.splice(0).map(app=>app.close()));});
function cookies(header:string|string[]|number|undefined):string[] {
  if(Array.isArray(header))return header;
  if(typeof header==='string')return [header];
  return [];
}
function firstCookie(header:string|string[]|number|undefined,name:string):string {
  const value=cookies(header).find(c=>c.startsWith(name+'='));
  if(!value)throw new Error('Missing cookie');
  return value.split(';')[0]!;
}
const START_PATH='/api/v1/auth/discord/start', CALLBACK='/api/v1/auth/discord/callback';
async function begin(app:ReturnType<typeof Fastify>,returnTo='/dashboard') {
  const response=await app.inject({method:'GET',url:START_PATH+'?returnTo='+encodeURIComponent(returnTo)});
  expect(response.statusCode).toBe(302);
  const binding=firstCookie(response.headers['set-cookie'],'__Host-rabbit_oauth');
  const url=new URL(response.headers.location!);
  return {response,binding,state:url.searchParams.get('state')!,url};
}
describe('A-SEC-06 Discord OAuth and cookie boundary',()=>{
  it('uses single-use bound state + PKCE, exchanges mock code, rotates session and stores minimal identity',async()=>{
    const f=fixture(),app=await makeApp(f.deps);
    const old=await createSession(f.sessionStore,{userId:U,now:START});
    const {response,binding,state,url}=await begin(app);
    const setCookie=cookies(response.headers['set-cookie'])[0]!;
    expect(setCookie).toContain('Secure');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).not.toContain('Domain=');
    expect(url.origin).toBe('https://discord.com');
    expect(url.searchParams.get('scope')).toBe('identify guilds');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    const row=f.states.get(hashToken(state));
    expect(row?.bindingHash).toBe(hashToken(binding.split('=')[1]!));
    expect(url.searchParams.get('code_challenge')).toBe(createHash('sha256').update(row!.verifier!).digest('base64url'));
    const loggedIn=await app.inject({method:'GET',url:CALLBACK+'?code=fixture-code&state='+state,
      headers:{cookie:binding+'; '+sessionCookieName(true)+'='+old.token}});
    expect(loggedIn.statusCode).toBe(302);
    expect(loggedIn.headers.location).toBe('/dashboard');
    expect(f.fetchImpl).toHaveBeenCalledTimes(2);
    const exchange=f.fetchImpl.mock.calls[0]![1]!.body as URLSearchParams;
    expect(exchange.get('code_verifier')).toBe(row?.verifier);
    expect(f.states.size).toBe(0);
    const sessionCookie=firstCookie(loggedIn.headers['set-cookie'],sessionCookieName(true));
    expect(sessionCookie).not.toContain(old.token);
    expect(f.sessions.get(old.actor.sessionHash)?.revokedAt).toEqual(START);
    const me=await app.inject({url:'/api/v1/auth/me',headers:{cookie:sessionCookie}});
    expect(me.statusCode).toBe(200);
    expect(me.json().data).toEqual({userId:U,locale:'en',csrfToken:expect.any(String)});
    expect(me.headers['cache-control']).toBe('no-store');
    expect(me.body).not.toContain('synthetic_access');
    expect(me.body).not.toContain('discard@example.test');
    expect(JSON.stringify([...f.sessions.values()])).not.toContain('synthetic_access');
    const replay=await app.inject({url:CALLBACK+'?code=fixture-code&state='+state,headers:{cookie:binding}});
    expect(replay.statusCode).toBe(401);
    expect(f.fetchImpl).toHaveBeenCalledTimes(2);
  });
  it('rejects forged, unbound and expired OAuth state; no open redirect and no call when disabled',async()=>{
    const f=fixture(),app=await makeApp(f.deps);
    const {binding,state}=await begin(app);
    const url=CALLBACK+'?code=fixture-code&state='+state;
    expect((await app.inject({url})).statusCode).toBe(401);
    expect((await app.inject({url,headers:{cookie:'__Host-rabbit_oauth='+'a'.repeat(43)}})).statusCode).toBe(401);
    expect((await app.inject({url:CALLBACK+'?code=x&state='+'a'.repeat(43),headers:{cookie:binding}})).statusCode).toBe(401);
    f.clock.now=new Date(+START+300000);
    expect((await app.inject({url,headers:{cookie:binding}})).statusCode).toBe(401);
    expect(f.fetchImpl).not.toHaveBeenCalled();
    for(const path of ['//evil.test','https://evil.test','/%2f%2fevil.test','/dashboard\\evil.test','/unlisted']){
      expect((await app.inject({url:START_PATH+'?returnTo='+encodeURIComponent(path)})).statusCode).toBe(400);
    }
    const disabled=await makeApp({...f.deps,oauth:undefined});
    expect((await disabled.inject({url:START_PATH})).statusCode).toBe(503);
    expect(f.fetchImpl).not.toHaveBeenCalled();
  });
  it('checks CSRF for every mutation, current guild permissions, logout and expiry',async()=>{
    const f=fixture(),app=await makeApp(f.deps);
    const session=await createSession(f.sessionStore,{userId:U,now:START,ttlSeconds:60});
    const cookie=sessionCookieName(true)+'='+session.token;
    const me=await app.inject({url:'/api/v1/auth/me',headers:{cookie}});
    const csrf=me.json().data.csrfToken as string;
    const route='/api/v1/guilds/'+G+'/settings';
    const valid={cookie,origin:ORIGIN,'x-csrf-token':csrf};
    expect((await app.inject({method:'POST',url:route,headers:{cookie}})).statusCode).toBe(403);
    expect((await app.inject({method:'POST',url:route,headers:{...valid,origin:'https://evil.test'}})).statusCode).toBe(403);
    expect((await app.inject({method:'POST',url:route,headers:{...valid,'x-csrf-token':'bad'}})).statusCode).toBe(403);
    expect((await app.inject({method:'POST',url:route,headers:valid})).json()).toEqual({actor:U});
    expect((await app.inject({method:'GET',url:'/api/v1/guilds/'+H+'/private',headers:{cookie}})).statusCode).toBe(403);
    expect((await app.inject({url:'/api/v1/guilds',headers:{cookie}})).json().data.map((g:GuildMembership)=>g.guildId)).toEqual([G]);
    f.setMembership({guildId:G,userId:U,name:'Fixture',permissions:['guild.read'],owner:false,roleIds:[]});
    expect((await app.inject({method:'POST',url:route,headers:valid})).statusCode).toBe(403);
    const logout=await app.inject({method:'POST',url:'/api/v1/auth/logout',headers:valid});
    expect(logout.statusCode).toBe(200);
    expect(cookies(logout.headers['set-cookie'])[0]).toContain('Max-Age=0');
    expect((await app.inject({url:'/api/v1/auth/me',headers:{cookie}})).statusCode).toBe(401);
    const fresh=await createSession(f.sessionStore,{userId:U,now:START,ttlSeconds:60});
    f.clock.now=new Date(+START+60000);
    expect((await app.inject({url:'/api/v1/auth/me',headers:{cookie:sessionCookieName(true)+'='+fresh.token}})).statusCode).toBe(401);
  });
  it('rejects duplicate cookies and refuses insecure non-loopback configuration',async()=>{
    const f=fixture(),app=await makeApp(f.deps);
    const session=await createSession(f.sessionStore,{userId:U,now:START});
    const cookie=sessionCookieName(true)+'='+session.token;
    expect((await app.inject({url:'/api/v1/auth/me',headers:{cookie:cookie+'; '+cookie}})).statusCode).toBe(401);
    await expect(makeApp({...f.deps,origin:'http://example.test',oauth:undefined})).rejects.toThrow('cookie policy');
    await expect(makeApp({...f.deps,secureCookies:false})).rejects.toThrow('cookie policy');
  });
});
