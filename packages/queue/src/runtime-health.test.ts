import {describe,it,expect} from 'vitest';
import {publishRuntimeHealth,readRuntimeHealth,type RuntimeHealthRedis} from './runtime-health.js';
describe('Runtime health contract',()=>{
  it('degrades on dependency failure, pending privacy work, or stale heartbeat',async()=>{
    const entries=new Map<string,string>();
    const redis:RuntimeHealthRedis={async set(k,v){entries.set(k,v);},async get(k){return entries.get(k)??null;}};
    const input={service:'worker' as const,release:'test',discordEnabled:false,aiEnabled:false,database:true,redis:true,processing:true,bridgeReady:false,privacyPending:0};
    const now=Date.now();
    expect((await publishRuntimeHealth(redis,input,now)).ready).toBe(true);
    expect((await readRuntimeHealth(redis,'worker',now))?.ready).toBe(true);
    expect(await readRuntimeHealth(redis,'worker',now+16000)).toBeNull();
    expect((await publishRuntimeHealth(redis,{...input,database:false},now)).ready).toBe(false);
    expect((await publishRuntimeHealth(redis,{...input,privacyPending:1},now)).ready).toBe(false);
    expect((await publishRuntimeHealth(redis,{...input,aiEnabled:true},now)).ready).toBe(false);
    expect((await publishRuntimeHealth(redis,{...input,aiEnabled:true,bridgeReady:true},now)).ready).toBe(true);
  });
});
