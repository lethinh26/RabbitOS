import multipart from '@fastify/multipart';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError,ok,snowflakeSchema,uuidSchema,idempotencyKeySchema,type Actor,type Permission} from '@rabbit/contracts';
import type {EvidenceAssets} from './services/evidence-assets.js';
const base='/api/v1/guilds/:guildId/reports/:reportId/attachments';
const ids=z.object({guildId:snowflakeSchema,reportId:uuidSchema,assetId:uuidSchema.optional()}).strict();
export async function registerEvidence(app:FastifyInstance,service:EvidenceAssets,actor:(r:FastifyRequest,p?:Permission)=>Promise<Actor>,maxBytes=8388608){
  await app.register(multipart,{limits:{fileSize:maxBytes,files:1,fields:0,parts:1}});
  let uploading=false;
  app.get(base,async r=>ok(await service.list(await actor(r),ids.parse(r.params).reportId),r.id));
  app.post(base,{bodyLimit:maxBytes+65536,config:{rateLimit:{max:6,timeWindow:'1 minute'}}},async r=>{
    const a=await actor(r,'reports.create'),p=ids.parse(r.params);
    const key=idempotencyKeySchema.parse(r.headers['idempotency-key']);
    const match=z.string().regex(/^"?[1-9][0-9]{0,9}"?$/).parse(r.headers['if-match']);
    const expectedVersion=z.number().int().positive().max(2147483647).parse(Number(match.replace(/"/g,'')));
    if(uploading)throw new AppError('RATE_LIMITED','Evidence upload busy',2);
    uploading=true;
    try{
      if(!r.isMultipart())throw new AppError('VALIDATION','Multipart image required');
      let image:{bytes:Buffer;mime:string}|undefined;
      for await(const part of r.parts()){
        if(part.type!=='file'||part.fieldname!=='file'||image)throw new AppError('VALIDATION','One image file required');
        const bytes=await part.toBuffer();
        if(part.file.truncated||!bytes.length||bytes.length>maxBytes)throw new AppError('VALIDATION','Invalid image size');
        image={bytes,mime:part.mimetype};
      }
      if(!image)throw new AppError('VALIDATION','One image file required');
      return ok(await service.upload(a,p.reportId,{expectedVersion,idempotencyKey:key,...image}),r.id);
    }finally{uploading=false;}
  });
  app.get(base+'/:assetId/link',async r=>{const p=ids.parse(r.params);return ok(await service.link(await actor(r),p.reportId,p.assetId!),r.id);});
  app.get(base+'/:assetId',async(r,reply)=>{
    const p=ids.parse(r.params),q=z.object({token:z.string().max(1024)}).strict().parse(r.query);
    const asset=await service.download(await actor(r),p.reportId,p.assetId!,q.token);
    return reply.header('cache-control','no-store').header('referrer-policy','no-referrer').header('content-disposition','attachment; filename="evidence"').type(asset.mime).send(asset.bytes);
  });
}
