import {readFileSync} from 'node:fs';
import {z} from 'zod';
export type ProcessKind='api'|'bot'|'worker'|'migrate';
const bool=z.enum(['true','false']).default('false').transform(x=>x==='true');
const bounded=(fallback:number,min:number,max:number)=>z.coerce.number().int().min(min).max(max).default(fallback);
// Only a single explicitly assigned Caddy peer, never an entire network or hop count.
export const trustedProxyIpSchema=z.ipv4().refine(ip=>{
  const [a,b]=ip.split('.').map(Number);
  return a===10||a===172&&b!>=16&&b!<=31||a===192&&b===168;
},'Expected an exact private IPv4 address');
const schema=z.object({
  APP_ENV:z.enum(['development','test','production']).default('development'),
  NODE_ENV:z.enum(['development','test','production']).default('development'),
  RELEASE_VERSION:z.string().min(1).max(100).default('local'),
  DATABASE_URL:z.string().url().refine(v=>/^postgres(ql)?:\/\//.test(v),'Invalid database protocol'),
  REDIS_URL:z.string().url().refine(v=>/^rediss?:\/\//.test(v),'Invalid Redis protocol').optional(),
  API_HOST:z.string().min(1).default('127.0.0.1'),
  API_PORT:bounded(3000,1,65535),
  API_TRUSTED_PROXY_IP:trustedProxyIpSchema.optional(),
  APP_BASE_URL:z.string().url().default('http://localhost:3000'),
  CORS_ALLOWED_ORIGIN:z.string().url().optional(),
  SESSION_TTL_SECONDS:bounded(28800,60,86400),
  DISCORD_APPLICATION_ID:z.string().regex(/^[1-9]\d{0,19}$/).optional(),
  DISCORD_CLIENT_ID:z.string().regex(/^[1-9]\d{0,19}$/).optional(),
  DISCORD_OAUTH_REDIRECT_URI:z.string().url().optional(),
  DISCORD_TEST_GUILD_ID:z.string().regex(/^[1-9]\d{0,19}$/).optional(),
  DISCORD_BOT_TOKEN:z.string().min(20).optional(),
  DISCORD_CLIENT_SECRET:z.string().min(16).optional(),
  SESSION_SECRET:z.string().min(32).optional(),
  ROLE_BROKER_SECRET:z.string().min(32).optional(),
  BOT_WORKER_SECRET:z.string().min(32).optional(),
  AI_MASTER_KEY:z.string().min(32).optional(),
  EVIDENCE_MASTER_KEY:z.string().regex(/^(?:[a-fA-F0-9]{64}|[A-Za-z0-9+/]{43}=)$/).optional(),
  EVIDENCE_KEY_VERSION:bounded(1,1,2147483647),
  AI_KEY_VERSION:z.string().min(1).default('1'),
  DISCORD_LIVE_ENABLED:bool,
  DISCORD_MESSAGE_CONTENT_ENABLED:bool,
  DISCORD_GUILD_MEMBERS_ENABLED:bool,
  AI_ENABLED:bool,
  ALLOW_TEST_AUTH:bool,
  AI_MOCK_BASE_URL:z.string().url().optional(),
  AI_GLOBAL_CONCURRENCY:bounded(4,1,4),
  AI_QUEUE_MAX:bounded(1000,1,1000),
  AI_GUILD_QUEUE_MAX:bounded(100,1,100),
  AI_DEFAULT_DAY_BUDGET_MICRO_USD:bounded(2000000,0,1000000000),
  CONTEXT_TTL_SECONDS:bounded(600,1,600),
  CONTEXT_MAX_MESSAGES:bounded(100,1,100),
  SESSION_IDLE_SECONDS:bounded(300,1,300),
  SESSION_MAX_SECONDS:bounded(1800,1,1800),
  CHAT_DEBOUNCE_MS:bounded(2000,1500,2500),
  CHAT_MAX_WAIT_MS:bounded(5000,2500,5000),
  CHAT_MAX_FRAGMENTS:bounded(8,1,8),
  MOD_BATCH_MS:bounded(4000,3000,5000),
  MOD_MAX_TARGETS:bounded(10,1,10),
  IMAGE_RENDER_CONCURRENCY:bounded(1,1,1),
  ASSET_MAX_BYTES:bounded(8388608,1024,8388608),
  LOG_LEVEL:z.enum(['fatal','error','warn','info','debug','trace','silent']).default('info'),
});
export type RuntimeConfig=z.infer<typeof schema>;
export class ConfigError extends Error {constructor(fields:readonly string[]){super('Invalid or missing configuration: '+fields.join(', '));this.name='ConfigError';}}
const fileKeys=['DATABASE_URL','REDIS_URL','DISCORD_BOT_TOKEN','DISCORD_CLIENT_SECRET','SESSION_SECRET','ROLE_BROKER_SECRET','BOT_WORKER_SECRET','AI_MASTER_KEY','EVIDENCE_MASTER_KEY'] as const;
export function loadConfig(kind:ProcessKind,source:NodeJS.ProcessEnv=process.env):RuntimeConfig {
  const values:Record<string,string|undefined>={...source};
  for(const key of fileKeys){
    const authorized=key==='DATABASE_URL'||key==='REDIS_URL'||(key==='DISCORD_BOT_TOKEN'&&kind==='bot')||((key==='DISCORD_CLIENT_SECRET'||key==='SESSION_SECRET'||key==='EVIDENCE_MASTER_KEY')&&kind==='api')||(key==='ROLE_BROKER_SECRET'&&(kind==='api'||kind==='bot'))||(key==='BOT_WORKER_SECRET'&&(kind==='bot'||kind==='worker'))||(key==='AI_MASTER_KEY'&&(kind==='api'||kind==='worker'));
    if(!authorized){delete values[key];continue;}
    const file=source[key+'_FILE'];
    if(file!==undefined){
      if(source[key]!==undefined)throw new ConfigError([key+'/_FILE conflict']);
      try{const data=readFileSync(file,{encoding:'utf8'});if(Buffer.byteLength(data)>8192)throw new Error();values[key]=data.trim();}catch{throw new ConfigError([key+'_FILE']);}
    }
  }
  // Ignore secrets belonging to another process rather than retaining them in its config.
  if(kind!=='bot')delete values.DISCORD_BOT_TOKEN;
  if(kind!=='api'){delete values.DISCORD_CLIENT_SECRET;delete values.SESSION_SECRET;}
  if(kind!=='api'&&kind!=='worker')delete values.AI_MASTER_KEY;
  const parsed=schema.safeParse(values);
  if(!parsed.success)throw new ConfigError([...new Set(parsed.error.issues.map(issue=>String(issue.path[0]??'environment')))]);
  const c=parsed.data;const errors:string[]=[];
  if(kind!=='migrate'&&!c.REDIS_URL)errors.push('REDIS_URL');
  if(c.APP_ENV==='production'){
    if(c.NODE_ENV!=='production')errors.push('NODE_ENV');
    if(c.ALLOW_TEST_AUTH||c.AI_MOCK_BASE_URL||c.DISCORD_TEST_GUILD_ID)errors.push('test configuration forbidden in production');
    if(new URL(c.APP_BASE_URL).protocol!=='https:')errors.push('APP_BASE_URL');
  }
  if(c.CORS_ALLOWED_ORIGIN&&new URL(c.CORS_ALLOWED_ORIGIN).origin!==new URL(c.APP_BASE_URL).origin)errors.push('CORS_ALLOWED_ORIGIN');
  if(c.SESSION_IDLE_SECONDS>c.SESSION_MAX_SECONDS||c.CHAT_DEBOUNCE_MS>c.CHAT_MAX_WAIT_MS||c.AI_GUILD_QUEUE_MAX>c.AI_QUEUE_MAX)errors.push('inconsistent limits');
  if(kind==='api'&&c.APP_ENV==='production'&&!c.SESSION_SECRET)errors.push('SESSION_SECRET');
  if(kind==='bot'&&c.DISCORD_LIVE_ENABLED&&(!c.DISCORD_BOT_TOKEN||!c.DISCORD_APPLICATION_ID))errors.push('Discord bot configuration');
  if(kind==='api'&&c.DISCORD_LIVE_ENABLED&&(!c.DISCORD_CLIENT_ID||!c.DISCORD_CLIENT_SECRET||!c.DISCORD_OAUTH_REDIRECT_URI||!c.SESSION_SECRET))errors.push('Discord OAuth configuration');
  if((kind==='api'||kind==='bot')&&c.DISCORD_LIVE_ENABLED&&!c.ROLE_BROKER_SECRET)errors.push('ROLE_BROKER_SECRET');
  if(((kind==='bot'&&c.DISCORD_LIVE_ENABLED)||(kind==='worker'&&c.AI_ENABLED))&&!c.BOT_WORKER_SECRET)errors.push('BOT_WORKER_SECRET');
  if(kind==='api'&&c.DISCORD_OAUTH_REDIRECT_URI&&new URL(c.DISCORD_OAUTH_REDIRECT_URI).origin!==new URL(c.APP_BASE_URL).origin)errors.push('DISCORD_OAUTH_REDIRECT_URI');
  if((kind==='api'||kind==='worker')&&c.AI_ENABLED&&!c.AI_MASTER_KEY)errors.push('AI_MASTER_KEY');
  if(c.APP_ENV==='production'&&c.DISCORD_LIVE_ENABLED&&kind==='bot'&&!source.DISCORD_BOT_TOKEN_FILE)errors.push('DISCORD_BOT_TOKEN_FILE');
  if(errors.length)throw new ConfigError(errors);
  return c;
}
