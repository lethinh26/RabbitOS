import {AppError,snowflakeSchema,uuidSchema} from '@rabbit/contracts';

export type DeletionScope={kind:'guild';guildId:string}|{kind:'member';guildId:string;userId:string};
export interface DeletionEntry {
  deletionId:string;scope:DeletionScope;requestedAt:Date;completedAt:Date|null;
}
export interface DeletionLedger {
  // Must commit a durable tombstone that fences new writes/jobs before returning.
  record(entry:Omit<DeletionEntry,'completedAt'>):Promise<DeletionEntry>;
  isDeleted(scope:DeletionScope):Promise<boolean>;
  complete(deletionId:string,completedAt:Date):Promise<void>;
  // Page through the authoritative ledger, including completed deletions.
  list(cursor:string|null,limit:number):Promise<{entries:DeletionEntry[];nextCursor:string|null}>;
}
export interface PrivacyPurge {
  // Every operation is scoped, idempotent, and awaited. Writers/executors
  // must consult the tombstone in the same transaction or acquire a fence.
  cancelPendingJobs(scope:DeletionScope):Promise<void>;
  purgeCache(scope:DeletionScope):Promise<void>;
  purgeDerived(scope:DeletionScope):Promise<void>;
  purgeAssets(scope:DeletionScope):Promise<void>;
  purgeRows(scope:DeletionScope):Promise<void>;
}
export function validateScope(scope:DeletionScope):void {
  if(!snowflakeSchema.safeParse(scope.guildId).success||
    (scope.kind==='member'&&!snowflakeSchema.safeParse(scope.userId).success)||
    (scope.kind!=='member'&&scope.kind!=='guild'))throw new AppError('VALIDATION','Invalid deletion scope');
}
export async function assertProcessingAllowed(ledger:DeletionLedger,scope:DeletionScope):Promise<void> {
  validateScope(scope);
  // A guild tombstone covers every member; never rely on a member lookup alone.
  if(await ledger.isDeleted({kind:'guild',guildId:scope.guildId})||
    (scope.kind==='member'&&await ledger.isDeleted(scope)))throw new AppError('FORBIDDEN','Data scope is deleted');
}
async function purgeAll(purge:PrivacyPurge,scope:DeletionScope):Promise<void> {
  await purge.cancelPendingJobs(scope);
  await purge.purgeCache(scope);
  await purge.purgeDerived(scope);
  await purge.purgeAssets(scope);
  await purge.purgeRows(scope);
}
export async function executeDeletion(input:{
  ledger:DeletionLedger;purge:PrivacyPurge;scope:DeletionScope;deletionId:string;now:()=>Date;
  authorize:(scope:DeletionScope)=>Promise<boolean>;
}):Promise<DeletionEntry> {
  validateScope(input.scope);
  if(!uuidSchema.safeParse(input.deletionId).success)throw new AppError('VALIDATION','Invalid deletion request');
  if(!await input.authorize(input.scope))throw new AppError('FORBIDDEN','Deletion not authorized');
  const entry=await input.ledger.record({deletionId:input.deletionId,scope:input.scope,requestedAt:input.now()});
  if(entry.scope.guildId!==input.scope.guildId||entry.scope.kind!==input.scope.kind||
    (entry.scope.kind==='member'&&(input.scope.kind!=='member'||entry.scope.userId!==input.scope.userId)))throw new AppError('CONFLICT','Deletion request scope changed');
  if(entry.completedAt)return entry;
  await purgeAll(input.purge,entry.scope);
  const completedAt=input.now();
  await input.ledger.complete(entry.deletionId,completedAt);
  return {...entry,completedAt};
}
// The restore operator must keep all processors/traffic disabled and pass the
// authoritative ledger from OUTSIDE the restored snapshot. Any failure blocks
// readiness; successful replay does not erase the authoritative tombstones.
export async function reapplyDeletionLedger(input:{
  authoritative:DeletionLedger;restored:DeletionLedger;purge:PrivacyPurge;
}):Promise<number> {
  let cursor:string|null=null,count=0;
  do{
    const page=await input.authoritative.list(cursor,100);
    if(page.entries.length>100||(page.nextCursor!==null&&page.nextCursor===cursor))throw new Error('Invalid deletion ledger page');
    for(const entry of page.entries){
      validateScope(entry.scope);
      await input.restored.record({deletionId:entry.deletionId,scope:entry.scope,requestedAt:entry.requestedAt});
      await purgeAll(input.purge,entry.scope);
      if(entry.completedAt)await input.restored.complete(entry.deletionId,entry.completedAt);
      count++;
    }
    cursor=page.nextCursor;
  }while(cursor!==null);
  return count;
}
