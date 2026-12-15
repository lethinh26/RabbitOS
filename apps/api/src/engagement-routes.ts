import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError,ok,paginationSchema,idempotencyKeySchema,snowflakeSchema,type Actor,type Permission} from '@rabbit/contracts';
import type {CommunityService} from '@rabbit/community';
const base='/api/v1/guilds/:guildId';
export function registerEngagement(app:FastifyInstance,community:CommunityService,actor:(r:FastifyRequest,p?:Permission)=>Promise<Actor>){
 const q=(r:FastifyRequest)=>paginationSchema.parse(r.query);
 const readBody=(r:FastifyRequest):Record<string,unknown>=>({...z.record(z.string(),z.unknown()).parse(r.body??{}),idempotencyKey:idempotencyKeySchema.parse(r.headers['idempotency-key'])});
 app.get(base+'/engagement',async r=>ok(await community.listEngagement(await actor(r)),r.id));
 app.get(base+'/engagement/capabilities',async r=>{const a=await actor(r,'engagement.manage');return ok({enableAllowed:a.kind==='owner'&&process.env.APP_ENV==='test'},r.id);});
 app.get(base+'/activities',async r=>{const v=z.object({limit:z.coerce.number().int().min(1).max(100).default(25),cursor:z.string().optional(),channelId:snowflakeSchema.optional()}).strict().parse(r.query);const d=await community.listActivities(await actor(r),v.limit,v.cursor,v.channelId);return ok(d.items,r.id,d.nextCursor);});
 app.get(base+'/tickets',async r=>{const v=q(r);const d=await community.listTickets(await actor(r),v.limit,v.cursor);return ok(d.items,r.id,d.nextCursor);});
 app.get(base+'/confessions',async r=>{const v=q(r);const d=await community.listConfessions(await actor(r),v.limit,v.cursor);return ok(d.items,r.id,d.nextCursor);});
 // Domain service parses strict per-action schemas and enforces current tenant/channel policy.
 const actions={
  '/engagement/configure':'configureEngagement','/engagement/afk':'setAfk','/engagement/interaction-opt-out':'setInteractionOptOut','/engagement/interaction':'requestInteraction',
  '/activities/event':'createEvent','/activities/event/register':'registerEvent','/activities/event/cancel':'cancelEvent',
  '/activities/poll':'createPoll','/activities/poll/vote':'votePoll',
  '/activities/giveaway':'createGiveaway','/activities/giveaway/enter':'enterGiveaway','/activities/giveaway/draw':'drawGiveaway','/activities/giveaway/claim':'claimGiveaway',
  '/activities/trivia':'createTrivia','/activities/trivia/answer':'answerTrivia',
  '/tickets':'openTicket','/tickets/assign':'assignTicket','/tickets/close':'closeTicket',
  '/confessions':'submitConfession','/confessions/review':'reviewConfession',
 } as const;
 for(const [path,method] of Object.entries(actions)){
  app.post(base+path,async r=>{
   const a=await actor(r);
   const b=readBody(r);
   // Only guild owners may configure engagement policy/rewards. Disabled modules never activate implicitly.
   if(method==='configureEngagement'&&(a.kind!=='owner'||process.env.APP_ENV!=='test'&&b.enabled===true))throw new AppError('FORBIDDEN','Owner-approved engagement activation is required');
   const fn=community[method] as (a:Actor,b:unknown)=>Promise<unknown>;
   return ok(await fn.call(community,a,b),r.id);
  });
 }
}
