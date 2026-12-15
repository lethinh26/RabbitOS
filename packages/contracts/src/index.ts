import { z } from 'zod';

export const snowflakeSchema = z.string().regex(/^[1-9][0-9]{0,19}$/).refine(value => BigInt(value) <= 18446744073709551615n, 'Invalid Discord ID');
export const uuidSchema = z.string().uuid();
export const decimalSchema = z.string().regex(/^-?(0|[1-9][0-9]*)$/);
export const nonnegativeDecimalSchema = z.string().regex(/^(0|[1-9][0-9]*)$/);
export const revisionSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const timestampSchema = z.iso.datetime({offset:true});
export const localeSchema = z.enum(['vi','en']);
export const idempotencyKeySchema = z.string().min(1).max(128).regex(/^[a-zA-Z0-9._:-]+$/);
export const paginationSchema = z.object({limit:z.coerce.number().int().min(1).max(100).default(25),cursor:z.string().min(1).max(512).optional()}).strict();
export const actorKindSchema = z.enum(['member','staff','admin','owner','system']);
export const actorSchema = z.object({kind:actorKindSchema,id:snowflakeSchema, guildId:snowflakeSchema}).strict();
export type Actor = z.infer<typeof actorSchema>;
export const moderationModeSchema = z.enum(['off','shadow','assist','guarded_auto']);
export const permissions = ['guild.read','guild.configure','guild.permissions','members.read','levels.read','levels.configure','levels.adjust','economy.read','economy.adjust','reports.create','reports.read','reports.review','reports.identity','evidence.read','warnings.read','warnings.write','jail.write','appeals.review','memory.self','knowledge.manage','rules.manage','personality.manage','ai.manage','ai.usage','learning.manage','audit.read','system.read','engagement.manage','admin.plan'] as const;
export const permissionSchema=z.enum(permissions);
export type Permission = z.infer<typeof permissionSchema>;

export const eventEnvelopeSchema = z.object({eventId:uuidSchema,type:z.string().regex(/^[a-z][a-z0-9_.-]{2,100}$/),schemaVersion:z.literal(1),guildId:snowflakeSchema,entityId:z.string().min(1).max(128),actor:z.object({kind:actorKindSchema,id:z.string().min(1).max(64)}).strict(),correlationId:uuidSchema,causationId:uuidSchema.optional(),occurredAt:timestampSchema,payload:z.record(z.string(),z.unknown())}).strict();
export type EventEnvelope=z.infer<typeof eventEnvelopeSchema>;
export const errorCodes=['VALIDATION','UNAUTHENTICATED','FORBIDDEN','NOT_FOUND','CONFLICT','RATE_LIMITED','UNAVAILABLE','INTERNAL'] as const;
export type ErrorCode=typeof errorCodes[number];
const statuses:Record<ErrorCode,number>={VALIDATION:400,UNAUTHENTICATED:401,FORBIDDEN:403,NOT_FOUND:404,CONFLICT:409,RATE_LIMITED:429,UNAVAILABLE:503,INTERNAL:500};
export class AppError extends Error {
  readonly statusCode:number;
  constructor(readonly code:ErrorCode,message:string,readonly retryAfter?:number) {
    super(message); this.name='AppError'; this.statusCode=statuses[code];
  }
}
export type ApiResponse<T>={data:T;meta:{requestId:string;nextCursor?:string|null}};
export type ApiErrorResponse={error:{code:ErrorCode;message:string};requestId:string};
export function ok<T>(data:T,requestId:string,nextCursor?:string|null):ApiResponse<T> {
  return {data,meta:{requestId,...(nextCursor===undefined?{}:{nextCursor})}};
}
export function decimal(value:bigint):string {return value.toString(10);}
export function parseNonnegative(value:unknown):bigint {return BigInt(nonnegativeDecimalSchema.parse(value));}

export const featureFlagsSchema=z.object({chat:z.boolean(),moderation:moderationModeSchema,leveling:z.boolean(),reports:z.boolean(),economy:z.boolean(),voiceXp:z.boolean(),knowledgeVector:z.boolean()}).strict();
export const disabledFeatures=Object.freeze({chat:false,moderation:'off',leveling:false,reports:false,economy:false,voiceXp:false,knowledgeVector:false} satisfies z.infer<typeof featureFlagsSchema>);
export const guildSettingsSchema=z.object({
  locale:localeSchema,timezone:z.string().min(1).max(100).refine(value=>{try{new Intl.DateTimeFormat('en',{timeZone:value});return true;}catch{return false;}}),
  version:revisionSchema,features:featureFlagsSchema,
  channels:z.object({aiChat:z.array(snowflakeSchema).max(100),moderationEnabled:z.array(snowflakeSchema).max(100),xpEnabled:z.array(snowflakeSchema).max(100),excluded:z.array(snowflakeSchema).max(100),staffInbox:snowflakeSchema.nullable(),levelUp:snowflakeSchema.nullable()}).strict(),
  roles:z.object({staff:z.array(snowflakeSchema).max(100),member:snowflakeSchema.nullable(),jail:snowflakeSchema.nullable(),rankRewards:z.array(z.object({level:z.number().int().positive(),roleId:snowflakeSchema}).strict()).max(100)}).strict(),
  leveling:z.object({xpPerMessage:z.number().int().positive().max(1000),cooldownSeconds:z.number().int().min(2).max(3600),thresholdBase:z.number().int().positive().max(100000),coinPerLevel:z.number().int().nonnegative().max(100000),maxMultiplier:z.number().min(1).max(5)}).strict(),
  reports:z.object({rewardCoin:z.number().int().nonnegative().max(100000),rewardDailyCap:z.number().int().nonnegative().max(100),maxPer10min:z.number().int().positive().max(100),anonymousDefault:z.boolean(),appealDays:z.number().int().positive().max(90)}).strict(),
  warnings:z.object({expiryDays:z.number().int().positive().max(3650).nullable(),jailEvery:z.number().int().positive().max(100),durationMode:z.literal('active_count_minutes'),extension:z.literal('max_due')}).strict(),
  privacy:z.object({noticeVersion:z.string().min(1).max(64).nullable(),contextTtlSeconds:z.number().int().min(1).max(600),evidenceAfterResolutionDays:z.number().int().min(1).max(30),auditDays:z.number().int().min(1).max(90),requireExplicitOptIn:z.literal(true)}).strict()
}).strict();
export type GuildSettings=z.infer<typeof guildSettingsSchema>;
export function developmentGuildSettings():GuildSettings {
  return guildSettingsSchema.parse({locale:'vi',timezone:'Asia/Ho_Chi_Minh',version:1,features:{...disabledFeatures},channels:{aiChat:[],moderationEnabled:[],xpEnabled:[],excluded:[],staffInbox:null,levelUp:null},roles:{staff:[],member:null,jail:null,rankRewards:[]},leveling:{xpPerMessage:5,cooldownSeconds:2,thresholdBase:100,coinPerLevel:10,maxMultiplier:5},reports:{rewardCoin:50,rewardDailyCap:3,maxPer10min:3,anonymousDefault:true,appealDays:7},warnings:{expiryDays:null,jailEvery:5,durationMode:'active_count_minutes',extension:'max_due'},privacy:{noticeVersion:null,contextTtlSeconds:600,evidenceAfterResolutionDays:30,auditDays:90,requireExplicitOptIn:true}});
}
