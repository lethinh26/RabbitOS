import {afterEach,describe,expect,it,vi} from 'vitest';
import type {Database} from '@rabbit/database';
import {createApi,type ApiDeps} from './app';

const proxy='172.30.250.2',client='203.0.113.1',other='203.0.113.2';
const health='/api/v1/health/live';
const attachments='/api/v1/guilds/100000000000000001/reports/00000000-0000-4000-8000-000000000001/attachments';
const deps:ApiDeps={
  // Health live and unauthenticated requests require no database or external service.
  db:{} as Database,
  auth:{origin:'https://rabbit.test',sessions:{async create(){},async findByHash(){return null;},async revoke(){}},
    states:{async create(){},async consume(){return null;}},roles:{async getMembership(){return null;},async listGuilds(){return [];}}},
};
const fixtureDeps:ApiDeps={...deps,auth:{...deps.auth,origin:'http://127.0.0.1:5173',secureCookies:false},testFixtureRateBudget:true};
const openApps:Awaited<ReturnType<typeof createApi>>[]=[];
async function open(options:ApiDeps=deps){const app=await createApi(options);openApps.push(app);return app;}
afterEach(async()=>{for(const app of openApps.splice(0))await app.close();vi.unstubAllEnvs();});
describe('A-OPS-01 rate limit regression: isolated fixture and explicit proxy trust',()=>{
  it('keeps the production 120/min limit and ignores client-supplied forwarded addresses by default',async()=>{
    vi.stubEnv('APP_ENV','production');vi.stubEnv('NODE_ENV','production');
    const app=await open();
    for(let n=0;n<120;n++)expect((await app.inject({url:health,remoteAddress:client,headers:{'x-forwarded-for':'198.51.100.'+(n+1)}})).statusCode).toBe(200);
    const denied=await app.inject({url:health,remoteAddress:client,headers:{'x-forwarded-for':other}});
    expect(denied.statusCode).toBe(429);expect(denied.json().error.code).toBe('RATE_LIMITED');expect(denied.headers['retry-after']).toBeDefined();
    expect((await app.inject({url:health,remoteAddress:other})).statusCode).toBe(200);
  });
  it('separates clients behind the one trusted Caddy peer and ignores forged earlier hops',async()=>{
    const app=await open({...deps,trustedProxyIp:proxy});
    for(let n=0;n<120;n++)expect((await app.inject({url:health,remoteAddress:proxy,headers:{'x-forwarded-for':'198.51.100.'+(n+1)+', '+client}})).statusCode).toBe(200);
    expect((await app.inject({url:health,remoteAddress:proxy,headers:{'x-forwarded-for':'198.51.100.222, '+client}})).statusCode).toBe(429);
    expect((await app.inject({url:health,remoteAddress:proxy,headers:{'x-forwarded-for':other}})).statusCode).toBe(200);
    expect((await app.inject({url:health,remoteAddress:'::ffff:'+proxy,headers:{'x-forwarded-for':client}})).statusCode).toBe(429);
  });
  it('rejects spoofing from another container on the same subnet, and does not trust a proxy beyond the immediate hop',async()=>{
    const app=await open({...deps,trustedProxyIp:proxy});
    const sibling='172.30.250.3';
    for(let n=0;n<120;n++)expect((await app.inject({url:health,remoteAddress:sibling,headers:{'x-forwarded-for':'198.51.100.'+(n+1)+', '+proxy}})).statusCode).toBe(200);
    expect((await app.inject({url:health,remoteAddress:sibling,headers:{'x-forwarded-for':other+', '+proxy}})).statusCode).toBe(429);
    expect((await app.inject({url:health,remoteAddress:proxy,headers:{'x-forwarded-for':other}})).statusCode).toBe(200);
  });
  it('allows the shared browser fixture budget only in explicit isolated test mode and preserves the attachment cap',async()=>{
    vi.stubEnv('APP_ENV','test');vi.stubEnv('NODE_ENV','test');
    const ordinary=await open({...fixtureDeps,testFixtureRateBudget:undefined});
    expect((await ordinary.inject({url:health})).headers['x-ratelimit-limit']).toBe('120');
    const app=await open(fixtureDeps);
    for(let n=0;n<1200;n++)expect((await app.inject({url:health})).statusCode).toBe(200);
    expect((await app.inject({url:health})).statusCode).toBe(429);
    for(let n=0;n<6;n++)expect((await app.inject({method:'POST',url:attachments})).statusCode).toBe(401);
    expect((await app.inject({method:'POST',url:attachments})).statusCode).toBe(429);
  });
  it('fails startup rather than enabling an expanded budget in production or non-loopback auth',async()=>{
    vi.stubEnv('APP_ENV','production');vi.stubEnv('NODE_ENV','production');
    await expect(createApi(fixtureDeps)).rejects.toThrow('Expanded rate budget requires isolated test fixture');
    vi.stubEnv('APP_ENV','test');
    await expect(createApi(fixtureDeps)).rejects.toThrow('Expanded rate budget requires isolated test fixture');
    vi.stubEnv('NODE_ENV','test');
    await expect(createApi({...fixtureDeps,auth:deps.auth})).rejects.toThrow('Expanded rate budget requires isolated test fixture');
    await expect(createApi({...deps,trustedProxyIp:'0.0.0.0/0'})).rejects.toThrow();
  });
});
