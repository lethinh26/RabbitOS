import {createHash, createHmac, randomBytes, timingSafeEqual} from 'node:crypto';
import {AppError, localeSchema, snowflakeSchema} from '@rabbit/contracts';

export interface SessionRecord {
  sessionHash: string;
  userId: string;
  locale: 'vi' | 'en';
  issuedAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
}
export interface SessionStore {
  create(record: SessionRecord): Promise<void>;
  findByHash(hash: string): Promise<SessionRecord | null>;
  revoke(hash: string, now: Date): Promise<void>;
}
export interface Actor {
  userId: string;
  sessionHash: string;
  expiresAt: Date;
  locale: 'vi' | 'en';
}
export interface OAuthStateRecord {
  stateHash: string;
  bindingHash: string;
  verifier: string | null;
  returnTo: string;
  expiresAt: Date;
}
export interface OAuthStateStore {
  create(record: OAuthStateRecord): Promise<void>;
  // Atomically delete and return an unexpired record matching both hashes.
  consume(stateHash: string, bindingHash: string, now: Date): Promise<OAuthStateRecord | null>;
}

export const OPAQUE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export function opaqueToken(): string { return randomBytes(32).toString('base64url'); }
export function hashToken(token: string): string { return createHash('sha256').update(token).digest('hex'); }
export function secureEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
export function csrfToken(sessionToken: string, secret?: string): string {
  // Domain-separated from the stored session hash. A random session is sufficient
  // entropy; when a server secret is supplied, additionally bind to that secret.
  return (secret ? createHmac('sha256', secret) : createHash('sha256'))
    .update('rabbit-csrf-v1\0').update(sessionToken).digest('base64url');
}
export function assertCsrf(input: {origin?: string; expectedOrigin: string; token?: string; sessionToken: string; secret?: string}): void {
  if (input.origin !== input.expectedOrigin || !input.token || !OPAQUE_TOKEN_PATTERN.test(input.token) ||
      !secureEqual(input.token, csrfToken(input.sessionToken, input.secret))) {
    throw new AppError('FORBIDDEN', 'Invalid request origin or CSRF token');
  }
}
export async function createSession(store: SessionStore, input: {
  userId: string; locale?: 'vi' | 'en'; now: Date; ttlSeconds?: number; previousToken?: string;
}): Promise<{token: string; actor: Actor}> {
  const userId = snowflakeSchema.parse(input.userId);
  const locale = localeSchema.parse(input.locale ?? 'vi');
  const ttl = input.ttlSeconds ?? 28800;
  if (!Number.isInteger(ttl) || ttl < 60 || ttl > 86400 || !Number.isFinite(input.now.getTime())) {
    throw new AppError('VALIDATION', 'Invalid session lifetime');
  }
  const token = opaqueToken();
  const sessionHash = hashToken(token);
  const expiresAt = new Date(input.now.getTime() + ttl * 1000);
  // Fail closed if rotation or persistence fails; never reuse a previous token.
  if (input.previousToken && OPAQUE_TOKEN_PATTERN.test(input.previousToken)) {
    await store.revoke(hashToken(input.previousToken), input.now);
  }
  await store.create({sessionHash,userId,locale,issuedAt:input.now,expiresAt,revokedAt:null});
  return {token,actor:{userId,sessionHash,expiresAt,locale}};
}
export async function authenticateSession(store: SessionStore, token: string | undefined, now: Date): Promise<Actor> {
  if (!token || !OPAQUE_TOKEN_PATTERN.test(token)) throw new AppError('UNAUTHENTICATED', 'Sign in required');
  const hash = hashToken(token);
  const row = await store.findByHash(hash);
  if (!row || !secureEqual(row.sessionHash, hash) || row.revokedAt !== null ||
      !Number.isFinite(row.expiresAt.getTime()) || row.expiresAt <= now || row.issuedAt > now ||
      !snowflakeSchema.safeParse(row.userId).success || !localeSchema.safeParse(row.locale).success) {
    throw new AppError('UNAUTHENTICATED', 'Session expired or revoked');
  }
  return {userId:row.userId,sessionHash:row.sessionHash,expiresAt:row.expiresAt,locale:row.locale};
}
