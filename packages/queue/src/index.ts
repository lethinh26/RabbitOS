import {createHash,randomUUID} from 'node:crypto';
import {Queue,Worker,UnrecoverableError,type ConnectionOptions,type Job} from 'bullmq';
import {z} from 'zod';
import {snowflakeSchema,uuidSchema,revisionSchema,timestampSchema} from '@rabbit/contracts';
import {eventTypes,PermanentDispatchError} from '@rabbit/events';
import type {EventEnvelope} from '@rabbit/contracts';
export * from './runtime-health.js';

export const queueNames=['ai-chat','ai-moderation','ai-analysis','ai-background','discord-actions','image-render','scheduled-jobs','maintenance'] as const;
export type QueueName=typeof queueNames[number];
const base={schemaVersion:z.literal(1),guildId:snowflakeSchema,deadline:timestampSchema};
export const jobSchema=z.discriminatedUnion('kind',[
  z.object({...base,kind:z.literal('event.ref'),eventId:uuidSchema}).strict(),
  z.object({...base,kind:z.literal('discord.action'),actionId:uuidSchema}).strict(),
  z.object({...base,kind:z.literal('ai.chat'),requestId:uuidSchema,contextRef:uuidSchema,revision:revisionSchema}).strict(),
  z.object({...base,kind:z.literal('ai.moderation'),requestId:uuidSchema,contextRef:uuidSchema,revision:revisionSchema}).strict(),
  z.object({...base,kind:z.literal('ai.analysis'),requestId:uuidSchema,caseId:uuidSchema,revision:revisionSchema}).strict(),
  z.object({...base,kind:z.literal('ai.background'),requestId:uuidSchema,resourceId:uuidSchema,revision:revisionSchema}).strict(),
  z.object({...base,kind:z.literal('image.render'),requestId:uuidSchema,userId:snowflakeSchema}).strict(),
  z.object({...base,kind:z.literal('scheduled.reconcile'),requestId:uuidSchema}).strict(),
  z.object({...base,kind:z.literal('maintenance.purge'),requestId:uuidSchema}).strict(),
]);
export type QueueJob=z.infer<typeof jobSchema>;
export const queueConcurrency:Record<QueueName,number>={'ai-chat':3,'ai-moderation':2,'ai-analysis':1,'ai-background':1,'discord-actions':2,'image-render':1,'scheduled-jobs':1,'maintenance':1};
export const queueFor=(job:QueueJob):QueueName=>{
  switch(job.kind){
    case 'event.ref':case 'scheduled.reconcile':return 'scheduled-jobs';
    case 'discord.action':return 'discord-actions';
    case 'ai.chat':return 'ai-chat';
    case 'ai.moderation':return 'ai-moderation';
    case 'ai.analysis':return 'ai-analysis';
    case 'ai.background':return 'ai-background';
    case 'image.render':return 'image-render';
    case 'maintenance.purge':return 'maintenance';
  }
};
export function stableJobId(job:QueueJob):string{
  const ref='eventId' in job?job.eventId:'actionId' in job?job.actionId:job.requestId;
  return createHash('sha256').update(job.kind+'\0'+job.guildId+'\0'+ref).digest('hex');
}
export function redisConnection(url:string):ConnectionOptions {
  const u=new URL(url);
  if(u.protocol!=='redis:'&&u.protocol!=='rediss:')throw new Error('Invalid Redis URL');
  const db=u.pathname==='/'||u.pathname===''?0:Number(u.pathname.slice(1));
  if(!Number.isInteger(db)||db<0||db>15)throw new Error('Invalid Redis database');
  return {host:u.hostname,port:Number(u.port||6379),username:u.username?decodeURIComponent(u.username):undefined,password:u.password?decodeURIComponent(u.password):undefined,
    db,...(u.protocol==='rediss:'?{tls:{}}:{}),maxRetriesPerRequest:null};
}
export interface AdmissionRedis {
  eval(script:string,numKeys:number,...args:(string|number)[]):Promise<unknown>;
}
const reserveScript=`
local now=tonumber(ARGV[1]); local expires=tonumber(ARGV[2]); local job=ARGV[3]
redis.call('ZREMRANGEBYSCORE',KEYS[1],'-inf',now); redis.call('ZREMRANGEBYSCORE',KEYS[2],'-inf',now)
if redis.call('ZSCORE',KEYS[1],job) then return 2 end
if redis.call('ZCARD',KEYS[1])>=tonumber(ARGV[4]) or redis.call('ZCARD',KEYS[2])>=tonumber(ARGV[5]) then return 0 end
redis.call('ZADD',KEYS[1],expires,job); redis.call('ZADD',KEYS[2],expires,job)
local ttl=math.max(1000,expires-now+60000)
for i=1,2 do if redis.call('PTTL',KEYS[i])<ttl then redis.call('PEXPIRE',KEYS[i],ttl) end end
return 1
`;
const releaseScript=`redis.call('ZREM',KEYS[1],ARGV[1]); redis.call('ZREM',KEYS[2],ARGV[1]); return 1`;
export class QueueCapacityError extends Error {constructor(){super('Queue capacity exceeded');}}
export class QueueAdmission {
  constructor(private readonly redis:AdmissionRedis,private readonly max=1000,private readonly guildMax=100,private readonly namespace='rabbit:admission:v1'){
    if(!Number.isInteger(max)||!Number.isInteger(guildMax)||max<1||max>1000||guildMax<1||guildMax>max||guildMax>100)throw new Error('Invalid queue capacity');
  }
  async reserve(job:QueueJob,now=Date.now()):Promise<'new'|'existing'>{
    const deadline=Date.parse(job.deadline);
    if(deadline<=now||deadline-now>3_600_000)throw new Error('Invalid job deadline');
    const result=await this.redis.eval(reserveScript,2,this.namespace+':all',this.namespace+':g:'+job.guildId,now,deadline+60000,stableJobId(job),this.max,this.guildMax);
    if(result===0)throw new QueueCapacityError();
    if(result!==1&&result!==2)throw new Error('Queue admission unavailable');
    return result===1?'new':'existing';
  }
  async release(job:QueueJob):Promise<void>{
    await this.redis.eval(releaseScript,2,this.namespace+':all',this.namespace+':g:'+job.guildId,stableJobId(job));
  }
}
export class RabbitQueue {
  private readonly queues=new Map<QueueName,Queue>();
  private readonly connection:ConnectionOptions;
  constructor(redisUrl:string,readonly admission:QueueAdmission,private readonly prefix='rabbit:queue:v1'){this.connection=redisConnection(redisUrl);}
  private get(name:QueueName):Queue {
    let queue=this.queues.get(name);
    if(!queue){
      queue=new Queue(name,{prefix:this.prefix,connection:{...this.connection,maxRetriesPerRequest:1,commandTimeout:5000},defaultJobOptions:{attempts:3,backoff:{type:'exponential',delay:1000},removeOnComplete:{age:86400,count:5000},removeOnFail:{age:7*86400,count:5000}}});
      queue.on('error',()=>undefined);
      this.queues.set(name,queue);
    }
    return queue;
  }
  async enqueue(input:QueueJob,priority=5):Promise<string>{
    const job=jobSchema.parse(input),id=stableJobId(job),queue=this.get(queueFor(job));
    // Preserve reservations on ambiguous Redis errors. TTL bounds leaked reservations.
    await this.admission.reserve(job);
    const existing=await queue.getJob(id);
    if(existing&&['completed','failed'].includes(await existing.getState())){await this.admission.release(job);return id;}
    await queue.add(job.kind,job,{jobId:id,priority});
    return id;
  }
  async enqueueEvent(event:EventEnvelope,now=Date.now()):Promise<void>{
    if(!(eventTypes as readonly string[]).includes(event.type))throw new PermanentDispatchError('Unrecognized event type');
    await this.enqueue({schemaVersion:1,kind:'event.ref',guildId:event.guildId,eventId:event.eventId,deadline:new Date(now+30*60_000).toISOString()},event.type.startsWith('jail.')?1:5);
  }
  async close(){await Promise.all([...this.queues.values()].map(q=>q.close()));this.queues.clear();}
}
export type QueueHandler=(job:QueueJob,context:{jobId:string;attempt:number;signal:AbortSignal})=>Promise<void>;
export function startQueueConsumer(name:QueueName,url:string,admission:QueueAdmission,handler:QueueHandler,reportError:()=>void=()=>undefined,prefix='rabbit:queue:v1'){
  const worker=new Worker(name,async(raw:Job)=>{
    const parsed=jobSchema.safeParse(raw.data);
    if(!parsed.success||queueFor(parsed.data)!==name||raw.id!==stableJobId(parsed.data))throw new UnrecoverableError('Invalid job reference');
    const job=parsed.data,remaining=Date.parse(job.deadline)-Date.now();
    if(remaining<=0)throw new UnrecoverableError('Job expired');
    const signal=AbortSignal.timeout(Math.min(remaining,120_000));
    await handler(job,{jobId:raw.id,attempt:raw.attemptsMade+1,signal});
  },{prefix,connection:redisConnection(url),concurrency:queueConcurrency[name]});
  worker.on('error',reportError);
  const release=(raw:Job|undefined)=>{const j=jobSchema.safeParse(raw?.data);if(j.success)void admission.release(j.data).catch(reportError);};
  worker.on('completed',raw=>release(raw));
  worker.on('failed',(raw,error)=>{if(raw&&(error instanceof UnrecoverableError||raw.attemptsMade>=(raw.opts.attempts??1)))release(raw);});
  return worker;
}
const semaphoreScript=`
local now=tonumber(ARGV[1]); redis.call('ZREMRANGEBYSCORE',KEYS[1],'-inf',now)
if redis.call('ZCARD',KEYS[1])>=tonumber(ARGV[2]) then return 0 end
redis.call('ZADD',KEYS[1],now+tonumber(ARGV[3]),ARGV[4]); return 1
`;
export async function withGlobalAiSlot<T>(redis:AdmissionRedis,limit:number,fn:()=>Promise<T>,leaseMs=150000):Promise<T>{
  if(!Number.isInteger(limit)||limit<1||limit>4||leaseMs<120000||leaseMs>300000)throw new Error('Invalid AI slot');
  const id=randomUUID(),key='rabbit:ai:slots:v1';
  if(await redis.eval(semaphoreScript,1,key,Date.now(),limit,leaseMs,id)!==1)throw new QueueCapacityError();
  try{return await fn();}finally{await redis.eval("return redis.call('ZREM',KEYS[1],ARGV[1])",1,key,id);}
}
