import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {AppError,ok,snowflakeSchema,uuidSchema} from '@rabbit/contracts';
import type {Database} from '@rabbit/database';
import {PgDeletionLedger,type DeletionScope} from '@rabbit/security';
import {requireGuild} from './auth/index.js';

// The API commits only the tombstone. Worker owns transient cancellation,
// physical erasure, and completion; never report a request as already purged.
export function registerPrivacy(app:FastifyInstance,db:Database){
  const base='/api/v1/guilds/:guildId/privacy/deletions';
  const params=z.object({guildId:snowflakeSchema}).strict();
  const ledger=new PgDeletionLedger(db);
  app.post(base,async r=>{
    const {guildId}=params.parse(r.params),m=await requireGuild(r,guildId);
    const body=z.object({deletionId:uuidSchema,scope:z.enum(['member','guild']),confirmation:z.string().max(64)}).strict().parse(r.body);
    if(body.scope==='guild'&&!m.owner)throw new AppError('FORBIDDEN','Only the current owner can request guild deletion');
    const subject=body.scope==='guild'?guildId:m.userId;
    if(body.confirmation!=='DELETE '+subject)throw new AppError('VALIDATION','Explicit subject confirmation required');
    const scope:DeletionScope=body.scope==='guild'?{kind:'guild',guildId}:{kind:'member',guildId,userId:m.userId};
    const entry=await ledger.record({deletionId:body.deletionId,scope,requestedAt:new Date()});
    return ok({deletionId:entry.deletionId,status:entry.completedAt?'completed':'pending',requestedAt:entry.requestedAt.toISOString()},r.id);
  });
  app.get(base+'/:id',async r=>{
    const {guildId,id}=params.extend({id:uuidSchema}).parse(r.params),m=await requireGuild(r,guildId);
    const row=(await db.query<{scope_kind:string;user_id:string|null;requested_at:Date;completed_at:Date|null}>('SELECT scope_kind,user_id,requested_at,completed_at FROM deletion_ledger WHERE guild_id=$1 AND deletion_id=$2',[guildId,id])).rows[0];
    if(!row||(row.scope_kind==='guild'?!m.owner:row.user_id!==m.userId))throw new AppError('NOT_FOUND','Deletion request unavailable');
    return ok({deletionId:id,status:row.completed_at?'completed':'pending',requestedAt:row.requested_at.toISOString(),completedAt:row.completed_at?.toISOString()??null},r.id);
  });
}
