import {randomUUID} from 'node:crypto';
import {Queue,Worker} from 'bullmq';
import Redis from 'ioredis';
import {afterAll,beforeAll,describe,expect,it,vi} from 'vitest';
import {RabbitQueue,QueueAdmission,redisConnection,type QueueJob,type QueueName} from '@rabbit/queue';
import {BullMqPrivacyPurge,type PrivacyReferences} from './index.js';

const url=process.env.TEST_REDIS_URL;
const namespace='rabbit:test:privacy:'+randomUUID();
const G='100000000000000001',H='100000000000000002',U='200000000000000001',V='200000000000000002';
const scope={kind:'member' as const,guildId:G,userId:U};
const refs:PrivacyReferences={resourceIds:[],actionIds:[randomUUID()],eventIds:[randomUUID()],aiRequestIds:[]};
const base=(guildId:string)=>({guildId,schemaVersion:1 as const,deadline:new Date(Date.now()+60000).toISOString()});
describe.skipIf(!url)('A-SEC-08 real isolated BullMQ purge',()=>{
  let redis:Redis,queue:RabbitQueue,admission:QueueAdmission;
  beforeAll(async()=>{
    const u=new URL(url!);
    if(!['127.0.0.1','localhost','redis'].includes(u.hostname))throw new Error('Local synthetic Redis required');
    redis=new Redis(url!,{maxRetriesPerRequest:1,commandTimeout:5000});
    admission=new QueueAdmission(redis,100,20,namespace+':admission');
    queue=new RabbitQueue(url!,admission,namespace+':queues');
    await redis.ping();
  });
  afterAll(async()=>{
    await queue?.close();
    if(redis){
      // Only keys inside this suite's freshly generated namespace.
      let cursor='0';
      do{const [next,keys]=await redis.scan(cursor,'MATCH',namespace+':*','COUNT',100);cursor=next;if(keys.length)await redis.del(...keys);}while(cursor!=='0');
      redis.disconnect();
    }
  });
  async function has(name:QueueName,id:string):Promise<boolean>{
    const q=new Queue(name,{prefix:namespace+':queues',connection:redisConnection(url!)});
    try{return !!await q.getJob(id);}finally{await q.close();}
  }
  it('requires bot acknowledgement; removes subject and opaque-context jobs, leaves other guilds/known unrelated jobs',async()=>{
    const image=(guildId:string,userId:string):QueueJob=>({...base(guildId),kind:'image.render',requestId:randomUUID(),userId});
    const ai=(guildId:string):QueueJob=>({...base(guildId),kind:'ai.chat',requestId:randomUUID(),contextRef:randomUUID(),revision:1});
    const u=await queue.enqueue(image(G,U)),v=await queue.enqueue(image(G,V)),h=await queue.enqueue(image(H,U));
    const a=await queue.enqueue(ai(G)),b=await queue.enqueue(ai(H));
    const action=await queue.enqueue({...base(G),kind:'discord.action',actionId:refs.actionIds[0]!});
    const other=await queue.enqueue({...base(G),kind:'discord.action',actionId:randomUUID()});
    const bot=vi.fn<()=>Promise<void>>().mockRejectedValueOnce(new Error('Bot unavailable')).mockResolvedValue(undefined);
    const purge=new BullMqPrivacyPurge({redisUrl:url!,admission,purgeBot:bot,prefix:namespace+':queues'});
    await expect(purge.purge(scope,refs)).rejects.toThrow('Bot unavailable');
    expect(await has('image-render',u)).toBe(true);
    await purge.purge(scope,refs);
    expect(await has('image-render',u)).toBe(false);
    expect(await has('image-render',v)).toBe(true);
    expect(await has('image-render',h)).toBe(true);
    expect(await has('ai-chat',a)).toBe(false);
    expect(await has('ai-chat',b)).toBe(true);
    expect(await has('discord-actions',action)).toBe(false);
    expect(await has('discord-actions',other)).toBe(true);
    await purge.purge({kind:'guild',guildId:G},refs);
    expect(await has('image-render',v)).toBe(false);
    expect(await has('discord-actions',other)).toBe(false);
    expect(await has('image-render',h)).toBe(true);
  });
  it('does not acknowledge a deletion while matching queue work is active',async()=>{
    let entered!:()=>void,release!:()=>void;
    const started=new Promise<void>(resolve=>{entered=resolve;});
    const hold=new Promise<void>(resolve=>{release=resolve;});
    const worker=new Worker('image-render',async job=>{
      if(job.data.guildId===G){entered();await hold;}
      return {};
    },{prefix:namespace+':queues',connection:redisConnection(url!),concurrency:1});
    worker.on('error',()=>undefined);
    try{
      await worker.waitUntilReady();
      const id=await queue.enqueue({...base(G),kind:'image.render',requestId:randomUUID(),userId:U});
      await started;
      const purge=new BullMqPrivacyPurge({redisUrl:url!,admission,purgeBot:async()=>undefined,prefix:namespace+':queues'});
      await expect(purge.purge(scope,refs)).rejects.toThrow('still active');
      expect(await has('image-render',id)).toBe(true);
      release();
      await worker.close();
      await purge.purge(scope,refs);
      expect(await has('image-render',id)).toBe(false);
    }finally{release();await worker.close();}
  });
});
