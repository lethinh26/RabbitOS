import type {FastifyInstance,FastifyRequest,FastifyReply} from 'fastify';
import {AppError,ok} from '@rabbit/contracts';
import {
  allowedReturnPath,assertCsrf,authenticateSession,authorizeGuild,beginDiscordOAuth,
  createSession,csrfToken,finishDiscordOAuth,listAuthorizedGuilds,validateOAuthConfig,
  type Actor,type DiscordOAuthConfig,type GuildMembership,type OAuthStateStore,type RoleBroker,type SessionStore,
} from '@rabbit/security';

export interface AuthDeps {
  sessions:SessionStore;
  states:OAuthStateStore;
  roles:RoleBroker;
  oauth?:DiscordOAuthConfig;
  origin:string;
  secureCookies?:boolean;
  sessionTtlSeconds?:number;
  allowedReturnPaths?:readonly string[];
  csrfSecret?:string;
  now?:()=>Date;
}
type Config = AuthDeps & {secureCookies:boolean;now:()=>Date;sessionTtlSeconds:number};
const requestConfig = new WeakMap<FastifyRequest,Config>();
export function sessionCookieName(secure:boolean):string {return secure ? '__Host-rabbit_session' : 'rabbit_session';}
function stateCookieName(secure:boolean):string {return secure ? '__Host-rabbit_oauth' : 'rabbit_oauth';}
function cookieValue(request:FastifyRequest,name:string):string|undefined {
  const header=request.headers.cookie;
  if (!header) return undefined;
  const matches=header.split(';').map(value=>value.trim()).filter(value=>value.startsWith(name+'='));
  if (matches.length!==1) return undefined; // reject ambiguous duplicate cookie names
  return matches[0]?.slice(name.length+1);
}
function cookie(name:string,value:string,maxAge:number,secure:boolean):string {
  return name+'='+value+'; Path=/; HttpOnly; SameSite=Lax; Max-Age='+maxAge+(secure?'; Secure':'');
}
function setCookies(reply:FastifyReply,...values:string[]):void {reply.header('set-cookie',values);}
function noStore(reply:FastifyReply):void {
  reply.header('cache-control','no-store').header('referrer-policy','no-referrer');
}
function configFor(request:FastifyRequest):Config {
  const config=requestConfig.get(request);
  if (!config) throw new AppError('UNAVAILABLE','Authentication unavailable');
  return config;
}
function readSessionToken(request:FastifyRequest,config:Config):string|undefined {
  return cookieValue(request,sessionCookieName(config.secureCookies));
}
async function actorFromRequest(request:FastifyRequest,config:Config):Promise<Actor> {
  try {return await authenticateSession(config.sessions,readSessionToken(request,config),config.now());}
  catch(error){if(error instanceof AppError)throw error;throw new AppError('UNAVAILABLE','Session storage unavailable');}
}
export async function requireActor(request:FastifyRequest):Promise<Actor> {
  return actorFromRequest(request,configFor(request));
}
export async function requireGuild(request:FastifyRequest,guildId:string,permission?:string):Promise<GuildMembership> {
  const config=configFor(request);
  return authorizeGuild(config.roles,await actorFromRequest(request,config),guildId,permission);
}
export async function registerAuth(app:FastifyInstance,deps:AuthDeps):Promise<void> {
  const origin=new URL(deps.origin);
  const secureCookies=deps.secureCookies ?? origin.protocol==='https:';
  if (origin.origin==='null'||origin.username||origin.password||origin.pathname!=='/'||origin.search||origin.hash ||
      (origin.protocol!=='https:' && !(origin.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(origin.hostname))) ||
      (!secureCookies && (origin.protocol!=='http:'||!['localhost','127.0.0.1','[::1]'].includes(origin.hostname)))) {
    throw new Error('Invalid authentication origin or cookie policy');
  }
  if (deps.oauth) validateOAuthConfig(deps.oauth,origin.origin);
  const sessionTtlSeconds=deps.sessionTtlSeconds??28800;
  if(!Number.isInteger(sessionTtlSeconds)||sessionTtlSeconds<60||sessionTtlSeconds>86400)throw new Error('Invalid session lifetime');
  if(deps.csrfSecret!==undefined&&deps.csrfSecret.length<32)throw new Error('Invalid CSRF secret');
  const config:Config={...deps,origin:origin.origin,secureCookies,sessionTtlSeconds,now:deps.now??(()=>new Date())};
  app.addHook('onRequest',async request=>{requestConfig.set(request,config);});
  // Inherited by all subsequently registered routes, including admin mutations.
  // No anonymous mutation endpoint is enabled here.
  app.addHook('preHandler',async request=>{
    if(['GET','HEAD','OPTIONS'].includes(request.method))return;
    await actorFromRequest(request,config);
    const token=readSessionToken(request,config);
    if(!token)throw new AppError('UNAUTHENTICATED','Sign in required');
    const header=request.headers['x-csrf-token'];
    assertCsrf({origin:request.headers.origin,expectedOrigin:config.origin,
      token:typeof header==='string'?header:undefined,sessionToken:token,secret:config.csrfSecret});
  });
  app.get('/api/v1/auth/discord/start',async(request,reply)=>{
    noStore(reply);
    if(!config.oauth)throw new AppError('UNAVAILABLE','Discord OAuth is not enabled');
    const query=request.query as Record<string,unknown>;
    const returnTo=allowedReturnPath(query.returnTo,config.allowedReturnPaths);
    const started=await beginDiscordOAuth({config:config.oauth,states:config.states,now:config.now(),returnTo});
    setCookies(reply,cookie(stateCookieName(config.secureCookies),started.binding,300,config.secureCookies));
    return reply.redirect(started.authorizationUrl);
  });
  app.get('/api/v1/auth/discord/callback',async(request,reply)=>{
    noStore(reply);
    const binding=cookieValue(request,stateCookieName(config.secureCookies));
    setCookies(reply,cookie(stateCookieName(config.secureCookies),'',0,config.secureCookies));
    if(!config.oauth)throw new AppError('UNAVAILABLE','Discord OAuth is not enabled');
    const query=request.query as Record<string,unknown>;
    const identity=await finishDiscordOAuth({config:config.oauth,states:config.states,now:config.now(),
      state:query.state,code:query.code,binding,allowedReturnPaths:config.allowedReturnPaths});
    const session=await createSession(config.sessions,{userId:identity.userId,locale:identity.locale,now:config.now(),
      ttlSeconds:config.sessionTtlSeconds,previousToken:readSessionToken(request,config)});
    setCookies(reply,cookie(stateCookieName(config.secureCookies),'',0,config.secureCookies),
      cookie(sessionCookieName(config.secureCookies),session.token,config.sessionTtlSeconds,config.secureCookies));
    return reply.redirect(identity.returnTo);
  });
  app.get('/api/v1/auth/me',async(request,reply)=>{
    noStore(reply);
    const actor=await requireActor(request);
    const token=readSessionToken(request,config);
    if(!token)throw new AppError('UNAUTHENTICATED','Sign in required');
    return ok({userId:actor.userId,locale:actor.locale,csrfToken:csrfToken(token,config.csrfSecret)},request.id);
  });
  app.post('/api/v1/auth/logout',async(request,reply)=>{
    noStore(reply);
    const actor=await requireActor(request);
    await config.sessions.revoke(actor.sessionHash,config.now());
    setCookies(reply,cookie(sessionCookieName(config.secureCookies),'',0,config.secureCookies));
    return ok({loggedOut:true},request.id);
  });
  app.get('/api/v1/guilds',async(request,reply)=>{
    noStore(reply);
    return ok(await listAuthorizedGuilds(config.roles,await requireActor(request)),request.id);
  });
}
