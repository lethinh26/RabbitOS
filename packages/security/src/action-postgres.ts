import type {Database,PoolClient} from '@rabbit/database';
import {AppError} from '@rabbit/contracts';
import {actionFingerprint,replayReceipt} from './actions.js';
import type {ActionJson,ConfirmationRecord,ConfirmationStore,IdempotencyBinding,IdempotencyStore} from './actions.js';
import {acquirePrivacyFence} from './privacy-postgres.js';

export class PgConfirmationStore implements ConfirmationStore {
  constructor(private readonly db:Database){}
  async create(record:ConfirmationRecord):Promise<void>{
    await this.db.transaction(async client=>{
      await acquirePrivacyFence(client,{kind:'member',guildId:record.guildId,userId:record.actorId});
      await client.query('INSERT INTO action_confirmations(nonce_hash,guild_id,actor_id,action_type,plan_hash,expected_version,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [record.nonceHash,record.guildId,record.actorId,record.actionType,record.planHash,record.expectedVersion,record.expiresAt]);
    });
  }
  async consume(match:Omit<ConfirmationRecord,'expiresAt'>&{now:Date}):Promise<boolean>{
    return this.db.transaction(async client=>{
      await acquirePrivacyFence(client,{kind:'member',guildId:match.guildId,userId:match.actorId});
      const result=await client.query('DELETE FROM action_confirmations WHERE nonce_hash=$1 AND guild_id=$2 AND actor_id=$3 AND action_type=$4 AND plan_hash=$5 AND expected_version=$6 AND expires_at>$7',
        [match.nonceHash,match.guildId,match.actorId,match.actionType,match.planHash,match.expectedVersion,match.now]);
      return result.rowCount===1;
    });
  }
  async purgeExpired(now:Date):Promise<number>{
    const r=await this.db.query('DELETE FROM action_confirmations WHERE expires_at<=$1',[now]);
    return r.rowCount??0;
  }
}
type ReceiptRow={guild_id:string;actor_id:string;key:string;operation:string;request_hash:string;result:ActionJson;completed:boolean};
export class PgIdempotencyStore implements IdempotencyStore<PoolClient>{
  constructor(private readonly db:Database){}
  async execute<T extends ActionJson>(binding:IdempotencyBinding,mutate:(transaction:PoolClient)=>Promise<T>):Promise<T>{
    // Authorization occurs in the caller on every attempt, including replays.
    // The mutation must use this exact transaction (and lock affected subjects).
    return this.db.transaction(async client=>{
      await acquirePrivacyFence(client,{kind:'member',guildId:binding.guildId,userId:binding.actorId});
      const key=[binding.guildId,binding.actorId,binding.key];
      const reserved=await client.query('INSERT INTO idempotency_records(guild_id,actor_id,key,operation,request_hash) VALUES($1,$2,$3,$4,$5) ON CONFLICT(guild_id,actor_id,key) DO NOTHING',
        [...key,binding.actionType,binding.fingerprint]);
      if(reserved.rowCount!==1){
        const {rows}=await client.query<ReceiptRow>('SELECT guild_id,actor_id,key,operation,request_hash,result,result IS NOT NULL AS completed FROM idempotency_records WHERE guild_id=$1 AND actor_id=$2 AND key=$3',key);
        const row=rows[0];
        if(!row||!row.completed)throw new AppError('CONFLICT','Idempotent action has no completed receipt');
        return replayReceipt({guildId:row.guild_id,actorId:row.actor_id,key:row.key,actionType:row.operation,fingerprint:row.request_hash,response:row.result},binding) as T;
      }
      const response=await mutate(client);
      actionFingerprint(response); // bounded, JSON-safe, caller must return a minimal DTO
      await client.query('UPDATE idempotency_records SET result=$4::jsonb WHERE guild_id=$1 AND actor_id=$2 AND key=$3',[...key,JSON.stringify(response)]);
      return response;
    });
  }
}
