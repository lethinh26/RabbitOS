import {createHash} from 'node:crypto';
import {AppError, snowflakeSchema} from '@rabbit/contracts';
import {hashToken, opaqueToken, OPAQUE_TOKEN_PATTERN} from './session.js';
import type {OAuthStateStore} from './session.js';

const AUTHORIZE = 'https://discord.com/oauth2/authorize';
const TOKEN = 'https://discord.com/api/v10/oauth2/token';
const USER = 'https://discord.com/api/v10/users/@me';
const STATE_TTL_MS = 5 * 60 * 1000;
export interface DiscordOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  // Use S256 by default; disable only for a verified incompatible OAuth client.
  pkce?: boolean;
  fetchImpl?: typeof fetch;
}
export function validateOAuthConfig(config: DiscordOAuthConfig, origin: string): void {
  const uri = new URL(config.redirectUri);
  if (!snowflakeSchema.safeParse(config.clientId).success || config.clientSecret.length < 16 ||
      uri.origin !== origin || uri.pathname !== '/api/v1/auth/discord/callback' ||
      uri.search || uri.hash || uri.username || uri.password) {
    throw new Error('Invalid Discord OAuth configuration');
  }
}
export function allowedReturnPath(value: unknown, allowlist: readonly string[] = ['/','/dashboard']): string {
  if (value === undefined) return '/';
  if (typeof value !== 'string' || !/^\/[A-Za-z0-9/_-]*$/.test(value) || value.startsWith('//') ||
      !allowlist.includes(value)) throw new AppError('VALIDATION','Invalid return path');
  return value;
}
export async function beginDiscordOAuth(input: {
  config: DiscordOAuthConfig; states: OAuthStateStore; now: Date; returnTo: string;
}): Promise<{authorizationUrl: string; binding: string; expiresAt: Date}> {
  const state = opaqueToken();
  const binding = opaqueToken();
  const verifier = input.config.pkce === false ? null : opaqueToken();
  const expiresAt = new Date(input.now.getTime() + STATE_TTL_MS);
  await input.states.create({stateHash:hashToken(state),bindingHash:hashToken(binding),verifier,returnTo:input.returnTo,expiresAt});
  const url = new URL(AUTHORIZE);
  url.search = new URLSearchParams({
    client_id:input.config.clientId,response_type:'code',redirect_uri:input.config.redirectUri,
    scope:'identify guilds',state,
    ...(verifier ? {code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256'} : {}),
  }).toString();
  return {authorizationUrl:url.toString(),binding,expiresAt};
}
function object(value: unknown): Record<string,unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AppError('UNAVAILABLE','Invalid Discord OAuth response');
  return value as Record<string,unknown>;
}
async function oauthRequest(fetcher: typeof fetch, url: string, init: RequestInit): Promise<Record<string,unknown>> {
  try {
    const response = await fetcher(url,{...init,redirect:'error',signal:AbortSignal.timeout(10000)});
    if (!response.ok) throw new Error('OAuth request rejected');
    // Do not propagate raw provider error bodies or access tokens.
    return object(await response.json());
  } catch { throw new AppError('UNAVAILABLE','Discord authorization unavailable'); }
}
export async function finishDiscordOAuth(input: {
  config: DiscordOAuthConfig; states: OAuthStateStore; now: Date; state: unknown; binding?: string;
  code: unknown; allowedReturnPaths?: readonly string[];
}): Promise<{userId:string;locale:'vi'|'en';returnTo:string}> {
  if (typeof input.state !== 'string' || !OPAQUE_TOKEN_PATTERN.test(input.state) ||
      !input.binding || !OPAQUE_TOKEN_PATTERN.test(input.binding) ||
      typeof input.code !== 'string' || input.code.length < 1 || input.code.length > 2048) {
    throw new AppError('UNAUTHENTICATED','Invalid Discord authorization state');
  }
  const state = await input.states.consume(hashToken(input.state),hashToken(input.binding),input.now);
  if (!state || state.expiresAt <= input.now) throw new AppError('UNAUTHENTICATED','Invalid or expired Discord authorization state');
  const returnTo = allowedReturnPath(state.returnTo,input.allowedReturnPaths);
  if (input.config.pkce !== false && (!state.verifier || !OPAQUE_TOKEN_PATTERN.test(state.verifier))) {
    throw new AppError('UNAUTHENTICATED','Invalid Discord authorization verifier');
  }
  const fetcher = input.config.fetchImpl ?? fetch;
  const token = await oauthRequest(fetcher,TOKEN,{
    method:'POST',headers:{'content-type':'application/x-www-form-urlencoded','accept':'application/json'},
    body:new URLSearchParams({
      client_id:input.config.clientId,client_secret:input.config.clientSecret,
      grant_type:'authorization_code',code:input.code,redirect_uri:input.config.redirectUri,
      ...(state.verifier ? {code_verifier:state.verifier} : {}),
    }),
  });
  if (typeof token.access_token !== 'string' || token.access_token.length < 1 || token.access_token.length > 4096 ||
      typeof token.token_type !== 'string' || token.token_type.toLowerCase() !== 'bearer' ||
      typeof token.scope !== 'string' || !token.scope.split(/\s+/).includes('identify')) {
    throw new AppError('UNAVAILABLE','Invalid Discord authorization response');
  }
  const user = await oauthRequest(fetcher,USER,{headers:{authorization:'Bearer '+token.access_token,accept:'application/json'}});
  const id = snowflakeSchema.safeParse(user.id);
  if (!id.success) throw new AppError('UNAVAILABLE','Invalid Discord user response');
  return {userId:id.data,locale:user.locale === 'en-US' || user.locale === 'en-GB' ? 'en' : 'vi',returnTo};
}
