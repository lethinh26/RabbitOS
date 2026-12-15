import type {Database,PoolClient} from '@rabbit/database';
import {AppError,uuidSchema} from '@rabbit/contracts';
import {validateScope} from './privacy.js';
import type {DeletionEntry,DeletionLedger,DeletionScope} from './privacy.js';

type EntryRow={deletion_id:string;scope_kind:'guild'|'member';guild_id:string;user_id:string|null;requested_at:Date;completed_at:Date|null};
const COLUMNS='deletion_id,scope_kind,guild_id,user_id,requested_at,completed_at';
function scopeOf(row:EntryRow):DeletionScope{
  if(row.scope_kind==='guild')return {kind:'guild',guildId:row.guild_id};
  if(!row.user_id)throw new Error('Invalid stored deletion scope');
  return {kind:'member',guildId:row.guild_id,userId:row.user_id};
}
function fromRow(row:EntryRow):DeletionEntry{
  return {deletionId:row.deletion_id,scope:scopeOf(row),requestedAt:row.requested_at,completedAt:row.completed_at};
}
function scopeKey(scope:DeletionScope):string{
  return scope.kind==='guild'?'rabbit:privacy:guild:'+scope.guildId:'rabbit:privacy:member:'+scope.guildId+':'+scope.userId;
}
type QueryPort=Pick<PoolClient,'query'>;
async function deleted(db:QueryPort,scope:DeletionScope,includeGuild:boolean):Promise<boolean>{
  const result=scope.kind==='guild'
    ? await db.query('SELECT 1 FROM deletion_ledger WHERE guild_id=$1 AND scope_kind=\'guild\' LIMIT 1',[scope.guildId])
    : await db.query('SELECT 1 FROM deletion_ledger WHERE guild_id=$1 AND ((scope_kind=\'member\' AND user_id=$2) OR ($3 AND scope_kind=\'guild\')) LIMIT 1',
      [scope.guildId,scope.userId,includeGuild]);
  return (result.rowCount??0)>0;
}
async function lockScope(client:PoolClient,scope:DeletionScope,exclusive:boolean):Promise<void>{
  const guildKey=scopeKey({kind:'guild',guildId:scope.guildId});
  if(scope.kind==='guild'&&exclusive){
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[guildKey]);
    return;
  }
  // Guild deletion waits for every cooperating member operation. Member
  // deletion serializes only that member. Always acquire guild before member.
  await client.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,0))',[guildKey]);
  if(scope.kind==='member'){
    const lock=exclusive?'pg_advisory_xact_lock':'pg_advisory_xact_lock_shared';
    await client.query('SELECT '+lock+'(hashtextextended($1,0))',[scopeKey(scope)]);
  }
}
// Call inside every subject-bearing DB mutation before it reads/writes data.
// To protect multiple subjects, lock in stable ID order before the mutation.
// External job consumers must recheck and cooperate with the deletion fence.
export async function acquirePrivacyFence(client:PoolClient,scope:DeletionScope):Promise<void>{
  validateScope(scope);
  await lockScope(client,scope,false);
  if(await deleted(client,scope,true))throw new AppError('FORBIDDEN','Data scope is deleted');
}
export function withPrivacyFence<T>(db:Database,scope:DeletionScope,operation:(client:PoolClient)=>Promise<T>):Promise<T>{
  return db.transaction(async client=>{await acquirePrivacyFence(client,scope);return operation(client);});
}
export class PgDeletionLedger implements DeletionLedger{
  constructor(private readonly db:Database){}
  async record(entry:Omit<DeletionEntry,'completedAt'>):Promise<DeletionEntry>{
    validateScope(entry.scope);
    if(!uuidSchema.safeParse(entry.deletionId).success||!Number.isFinite(entry.requestedAt.getTime()))throw new AppError('VALIDATION','Invalid deletion request');
    return this.db.transaction(async client=>{
      await lockScope(client,entry.scope,true);
      const userId=entry.scope.kind==='member'?entry.scope.userId:null;
      await client.query('INSERT INTO deletion_ledger(deletion_id,scope_kind,guild_id,user_id,requested_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT(deletion_id) DO NOTHING',
        [entry.deletionId,entry.scope.kind,entry.scope.guildId,userId,entry.requestedAt]);
      const {rows}=await client.query<EntryRow>('SELECT '+COLUMNS+' FROM deletion_ledger WHERE deletion_id=$1',[entry.deletionId]);
      const row=rows[0];
      if(!row||row.scope_kind!==entry.scope.kind||row.guild_id!==entry.scope.guildId||row.user_id!==userId){
        throw new AppError('CONFLICT','Deletion request scope changed');
      }
      return fromRow(row);
    });
  }
  async isDeleted(scope:DeletionScope):Promise<boolean>{
    validateScope(scope);
    return deleted(this.db.pool,scope,false);
  }
  async complete(deletionId:string,completedAt:Date):Promise<void>{
    if(!uuidSchema.safeParse(deletionId).success||!Number.isFinite(completedAt.getTime()))throw new AppError('VALIDATION','Invalid deletion completion');
    const r=await this.db.query('UPDATE deletion_ledger SET completed_at=COALESCE(completed_at,$2) WHERE deletion_id=$1',[deletionId,completedAt]);
    if(r.rowCount!==1)throw new AppError('NOT_FOUND','Deletion request not found');
  }
  async list(cursor:string|null,limit:number):Promise<{entries:DeletionEntry[];nextCursor:string|null}>{
    if((cursor!==null&&!uuidSchema.safeParse(cursor).success)||!Number.isInteger(limit)||limit<1||limit>100)throw new AppError('VALIDATION','Invalid deletion ledger page');
    const {rows}=await this.db.query<EntryRow>('SELECT '+COLUMNS+' FROM deletion_ledger WHERE ($1::uuid IS NULL OR deletion_id>$1::uuid) ORDER BY deletion_id LIMIT $2',[cursor,limit+1]);
    const page=rows.slice(0,limit);
    return {entries:page.map(fromRow),nextCursor:rows.length>limit?(page.at(-1)?.deletion_id??null):null};
  }
}
