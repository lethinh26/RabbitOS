import type {Database} from '@rabbit/database';
import type {OAuthStateRecord, OAuthStateStore, SessionRecord, SessionStore} from './session.js';

type SessionRow = {
  session_hash:string; user_id:string; locale:'vi'|'en';
  issued_at:Date; expires_at:Date; revoked_at:Date|null;
};
type StateRow = {state_hash:string; binding_hash:string; verifier:string|null; return_to:string; expires_at:Date};
export class PgSessionStore implements SessionStore {
  constructor(private readonly db: Database) {}
  async create(s: SessionRecord): Promise<void> {
    await this.db.query('INSERT INTO dashboard_sessions (session_hash,user_id,locale,issued_at,expires_at,revoked_at) VALUES ($1,$2,$3,$4,$5,$6)',
      [s.sessionHash,s.userId,s.locale,s.issuedAt,s.expiresAt,s.revokedAt]);
  }
  async findByHash(hash: string): Promise<SessionRecord | null> {
    const {rows} = await this.db.query<SessionRow>('SELECT session_hash,user_id,locale,issued_at,expires_at,revoked_at FROM dashboard_sessions WHERE session_hash=$1',[hash]);
    const r = rows[0];
    return r ? {sessionHash:r.session_hash,userId:r.user_id,locale:r.locale,issuedAt:r.issued_at,expiresAt:r.expires_at,revokedAt:r.revoked_at} : null;
  }
  async revoke(hash: string, now: Date): Promise<void> {
    await this.db.query('UPDATE dashboard_sessions SET revoked_at=$2 WHERE session_hash=$1 AND revoked_at IS NULL',[hash,now]);
  }
  async purgeExpired(now: Date): Promise<number> {
    const r = await this.db.query('DELETE FROM dashboard_sessions WHERE expires_at <= $1 OR revoked_at IS NOT NULL',[now]);
    return r.rowCount ?? 0;
  }
}
export class PgOAuthStateStore implements OAuthStateStore {
  constructor(private readonly db: Database) {}
  async create(s: OAuthStateRecord): Promise<void> {
    await this.db.query('INSERT INTO oauth_states (state_hash,binding_hash,verifier,return_to,expires_at) VALUES ($1,$2,$3,$4,$5)',
      [s.stateHash,s.bindingHash,s.verifier??'',s.returnTo,s.expiresAt]);
  }
  async consume(stateHash:string,bindingHash:string,now:Date): Promise<OAuthStateRecord|null> {
    const {rows} = await this.db.query<StateRow>('DELETE FROM oauth_states WHERE state_hash=$1 AND binding_hash=$2 AND expires_at > $3 RETURNING state_hash,binding_hash,verifier,return_to,expires_at',
      [stateHash,bindingHash,now]);
    const r=rows[0];
    return r ? {stateHash:r.state_hash,bindingHash:r.binding_hash,verifier:r.verifier||null,returnTo:r.return_to,expiresAt:r.expires_at} : null;
  }
  async purgeExpired(now: Date): Promise<number> {
    const r=await this.db.query('DELETE FROM oauth_states WHERE expires_at <= $1',[now]);
    return r.rowCount ?? 0;
  }
}
