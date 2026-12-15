import {Queue,type Job,type JobType} from 'bullmq';
import {jobSchema,queueNames,redisConnection,type QueueAdmission,type QueueJob} from '@rabbit/queue';
import type {DeletionScope} from './privacy.js';
import type {PrivacyReferences,PrivacyTransientPurge} from './deletion-service.js';

export interface PrivacyQueueOptions{
  redisUrl:string;
  admission:Pick<QueueAdmission,'release'>;
  // Must resolve only after the bot has invalidated in-process chat/moderation
  // and other context for this scope. Missing bot acknowledgement is a failure.
  purgeBot:(scope:DeletionScope)=>Promise<void>;
  // Optional only because the present runtime uses PostgreSQL assets/analysis
  // and bot in-memory context; any future external cache/asset must wire this.
  purgeAdditional?:(scope:DeletionScope,refs:PrivacyReferences)=>Promise<void>;
  prefix?:string;
}
const types:JobType[]=['active','waiting','delayed','prioritized','waiting-children','completed','failed'];
function affected(job:QueueJob,scope:DeletionScope,refs:PrivacyReferences):boolean{
  if(job.guildId!==scope.guildId)return false;
  if(scope.kind==='guild')return true;
  switch(job.kind){
    case 'image.render':return job.userId===scope.userId;
    case 'event.ref':return refs.eventIds.includes(job.eventId);
    case 'discord.action':return refs.actionIds.includes(job.actionId);
    // Chat and moderation contain only opaque context refs. Conservatively
    // cancel the guild's transient turns if the exact subject cannot be read.
    case 'ai.chat':case 'ai.moderation':return true;
    case 'ai.analysis':return refs.aiRequestIds.includes(job.requestId)||refs.resourceIds.includes(job.caseId);
    case 'ai.background':return refs.aiRequestIds.includes(job.requestId)||refs.resourceIds.includes(job.resourceId);
    case 'scheduled.reconcile':case 'maintenance.purge':return false;
  }
}
export class BullMqPrivacyPurge implements PrivacyTransientPurge{
  constructor(private readonly options:PrivacyQueueOptions){}
  async purge(scope:DeletionScope,refs:PrivacyReferences):Promise<void>{
    await this.options.purgeBot(scope);
    const connection={...redisConnection(this.options.redisUrl),maxRetriesPerRequest:1,commandTimeout:5000};
    for(const name of queueNames){
      const q=new Queue(name,{prefix:this.options.prefix??'rabbit:queue:v1',connection});
      q.on('error',()=>undefined);
      try{
        // Snapshot candidate IDs before removing to avoid offset pagination
        // skipping jobs as the queue shrinks. Bound memory and fail closed
        // rather than silently declaring a truncated sweep complete.
        const found=new Map<string,{job:Job;value:QueueJob}>();
        let offset=0;
        for(;;){
          const page=await q.getJobs(types,offset,offset+99,true);
          if(!page.length)break;
          for(const job of page){
            const raw=jobSchema.safeParse(job.data);
            if(!raw.success){
              if(job.data?.guildId===scope.guildId)throw new Error('Unrecognized subject queue record');
              continue;
            }
            if(job.id&&affected(raw.data,scope,refs))found.set(job.id,{job,value:raw.data});
          }
          if(page.length<100)break;
          offset+=100;
          if(offset>50000)throw new Error('Queue deletion sweep exceeds bound');
        }
        for(const {job,value} of found.values()){
          // Active jobs cannot be removed without invalidating their lock.
          // Their processor must honor the tombstone; retry after drain.
          if(await job.getState()==='active')throw new Error('Subject queue work still active');
          await job.remove();
          await this.options.admission.release(value);
        }
        // Recheck candidates after removal; a state transition or new matching
        // job while the sweep ran must be retried before acknowledging deletion.
        for(let start=0;;start+=100){
          const page=await q.getJobs(types,start,start+99,true);
          for(const job of page){
            const raw=jobSchema.safeParse(job.data);
            if(raw.success&&affected(raw.data,scope,refs))throw new Error('Subject queue work remains');
            if(!raw.success&&job.data?.guildId===scope.guildId)throw new Error('Unrecognized subject queue record');
          }
          if(page.length<100)break;
          if(start>50000)throw new Error('Queue deletion verification exceeds bound');
        }
      }finally{await q.close();}
    }
    await this.options.purgeAdditional?.(scope,refs);
  }
}
