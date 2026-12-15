import {z} from 'zod';

export const runtimeHealthSchema=z.object({service:z.enum(['bot','worker']),ready:z.boolean(),status:z.enum(['ready','degraded']),
  checkedAt:z.number().int().positive(),release:z.string().min(1).max(100),discordEnabled:z.boolean(),aiEnabled:z.boolean(),
  database:z.boolean(),redis:z.boolean(),processing:z.boolean(),bridgeReady:z.boolean(),privacyPending:z.number().int().nonnegative()}).strict();
export type RuntimeHealth=z.infer<typeof runtimeHealthSchema>;
export interface RuntimeHealthRedis {
  set(key:string,value:string,expiry:'EX',ttl:number):Promise<unknown>;
  get(key:string):Promise<string|null>;
}
export const runtimeHealthKey=(service:RuntimeHealth['service'])=>'rabbit:health:'+service;
export async function publishRuntimeHealth(redis:RuntimeHealthRedis,input:Omit<RuntimeHealth,'ready'|'status'|'checkedAt'>,now=Date.now()){
  const ready=input.database&&input.redis&&input.processing&&
    (!(input.service==='bot'&&input.discordEnabled||input.service==='worker'&&input.aiEnabled)||input.bridgeReady)&&input.privacyPending===0;
  const health=runtimeHealthSchema.parse({...input,checkedAt:now,ready,status:ready?'ready':'degraded'});
  await redis.set(runtimeHealthKey(input.service),JSON.stringify(health),'EX',15);
  return health;
}
export async function readRuntimeHealth(redis:Pick<RuntimeHealthRedis,'get'>,service:RuntimeHealth['service'],now=Date.now()):Promise<RuntimeHealth|null>{
  const raw=await redis.get(runtimeHealthKey(service));if(!raw)return null;
  try{
    const parsed=runtimeHealthSchema.safeParse(JSON.parse(raw));if(!parsed.success)return null;
    const h=parsed.data;
    if(h.service!==service||h.checkedAt>now+1000||now-h.checkedAt>15_000||h.ready!==(h.status==='ready'))return null;
    return h;
  }catch{return null;}
}
