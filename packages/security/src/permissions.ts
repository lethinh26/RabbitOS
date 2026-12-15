import {AppError, permissionSchema, permissions, snowflakeSchema} from '@rabbit/contracts';
import type {Actor} from './session.js';
import type {Permission} from '@rabbit/contracts';

export interface GuildMembership {
  guildId: string;
  userId: string;
  name: string;
  permissions: readonly string[];
  owner: boolean;
  roleIds: readonly string[];
}
// Implementations must query current installed guild membership and roles;
// never derive permissions from stale OAuth guild lists or client claims.
export interface RoleBroker {
  getMembership(guildId: string, userId: string): Promise<GuildMembership | null>;
  listGuilds(userId: string): Promise<GuildMembership[]>;
}
const memberPermissions: readonly Permission[] = ['guild.read','levels.read','economy.read','reports.create','memory.self'];
export function resolveGuildPermissions(input: {
  owner: boolean; activeMember: boolean; roleIds: readonly string[];
  grants: readonly {roleId: string; permission: string}[];
}): Permission[] {
  if (!input.activeMember) return [];
  if (input.owner) return [...permissions];
  const roles = new Set(input.roleIds);
  const result = new Set<Permission>(memberPermissions);
  for (const grant of input.grants) {
    const parsed = permissionSchema.safeParse(grant.permission);
    if (roles.has(grant.roleId) && parsed.success) result.add(parsed.data);
  }
  return [...result];
}
function validMembership(m: GuildMembership, guildId: string, userId: string): boolean {
  return m.guildId === guildId && m.userId === userId &&
    snowflakeSchema.safeParse(m.guildId).success && snowflakeSchema.safeParse(m.userId).success;
}
function sanitizedMembership(m: GuildMembership): GuildMembership {
  return {
    guildId:m.guildId,userId:m.userId,name:m.name.slice(0,100),owner:m.owner === true,
    roleIds:[...new Set(m.roleIds.filter(id=>snowflakeSchema.safeParse(id).success))],
    permissions:[...new Set(m.permissions.filter(p=>permissionSchema.safeParse(p).success))],
  };
}
export async function authorizeGuild(broker: RoleBroker, actor: Pick<Actor,'userId'>, guildId: string, permission = 'guild.read'): Promise<GuildMembership> {
  if (!snowflakeSchema.safeParse(guildId).success || !permissionSchema.safeParse(permission).success) {
    throw new AppError('FORBIDDEN', 'Guild or permission not accessible');
  }
  let member: GuildMembership | null;
  try { member = await broker.getMembership(guildId,actor.userId); }
  catch { throw new AppError('UNAVAILABLE', 'Current guild permissions unavailable'); }
  if (!member || !validMembership(member,guildId,actor.userId)) {
    throw new AppError('FORBIDDEN', 'Guild not accessible');
  }
  const safe = sanitizedMembership(member);
  if (!safe.permissions.includes(permission)) throw new AppError('FORBIDDEN', 'Insufficient guild permissions');
  return safe;
}
export async function listAuthorizedGuilds(broker: RoleBroker, actor: Pick<Actor,'userId'>): Promise<GuildMembership[]> {
  let memberships: GuildMembership[];
  try { memberships = await broker.listGuilds(actor.userId); }
  catch { throw new AppError('UNAVAILABLE','Current guild permissions unavailable'); }
  const unique = new Map<string,GuildMembership>();
  for (const member of memberships) {
    if (validMembership(member,member.guildId,actor.userId)) {
      const safe = sanitizedMembership(member);
      if (safe.permissions.includes('guild.read')) unique.set(safe.guildId,safe);
    }
  }
  return [...unique.values()];
}
// Positions come from a fresh trusted Discord guild snapshot. A tie is denied.
export function assertModerationHierarchy(input: {
  actorId: string; targetId: string; actorIsOwner: boolean; targetIsOwner: boolean;
  actorPosition: number; targetPosition: number; botPosition: number; botCanAct: boolean;
}): void {
  if (input.actorId === input.targetId || input.targetIsOwner || !input.botCanAct ||
      ![input.actorPosition,input.targetPosition,input.botPosition].every(n=>Number.isInteger(n)&&n>=0) ||
      input.botPosition <= input.targetPosition || (!input.actorIsOwner && input.actorPosition <= input.targetPosition)) {
    throw new AppError('FORBIDDEN','Current Discord hierarchy does not permit this action');
  }
}
