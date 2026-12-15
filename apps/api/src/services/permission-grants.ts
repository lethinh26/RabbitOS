import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {AppError,permissionSchema,snowflakeSchema,revisionSchema,type Actor,type Permission} from '@rabbit/contracts';
import {type Database} from '@rabbit/database';
import {PgIdempotencyStore,idempotencyBinding,authorizeGuild,type RoleBroker} from '@rabbit/security';

const grantSchema=z.object({roleId:snowflakeSchema,permission:permissionSchema}).strict();
export const permissionUpdateSchema=z.object({expectedVersion:revisionSchema,grants:z.array(grantSchema).max(500)}).strict();
type CheckRole=(guildId:string,actorId:string,roleId:string)=>Promise<boolean>;
type Grant={roleId:string;permission:Permission};
export class PermissionGrants{
  private readonly receipts:PgIdempotencyStore;
  constructor(private readonly db:Database,private readonly roles:RoleBroker,private readonly checkRole?:CheckRole){this.receipts=new PgIdempotencyStore(db);}
  private async owner(a:Actor){
    const m=await authorizeGuild(this.roles,{userId:a.id},a.guildId,'guild.permissions');
    if(!m.owner)throw new AppError('FORBIDDEN','Only the current guild owner may manage role grants');
  }
  async list(a:Actor){
    await this.owner(a);
    const row=(await this.db.query<{version:number;grants:Grant[]}>("SELECT COALESCE(v.version,1) AS version,COALESCE((SELECT jsonb_agg(jsonb_build_object('roleId',p.role_id,'permission',p.permission) ORDER BY p.role_id,p.permission) FROM staff_permissions p WHERE p.guild_id=g.id),'[]'::jsonb) AS grants FROM guilds g LEFT JOIN guild_permission_versions v ON v.guild_id=g.id WHERE g.id=$1 AND g.active",[a.guildId])).rows[0];
    if(!row)throw new AppError('NOT_FOUND','Guild unavailable');
    return {version:row.version,grants:row.grants.map(g=>grantSchema.parse(g))};
  }
  async replace(a:Actor,input:z.infer<typeof permissionUpdateSchema>,key:string){
    await this.owner(a);
    const body=permissionUpdateSchema.parse(input);
    const grants=[...body.grants].sort((x,y)=>x.roleId.localeCompare(y.roleId)||x.permission.localeCompare(y.permission));
    const roles=[...new Set(grants.map(g=>g.roleId))];
    if(roles.length>100||new Set(grants.map(g=>g.roleId+':'+g.permission)).size!==grants.length||grants.some(g=>g.roleId===a.guildId||g.permission==='guild.permissions'))throw new AppError('VALIDATION','Invalid or owner-only permission grant');
    if(roles.length&&!this.checkRole)throw new AppError('UNAVAILABLE','Current role verification unavailable');
    for(const roleId of roles)if(!await this.checkRole!(a.guildId,a.id,roleId))throw new AppError('FORBIDDEN','Role is not currently safe to grant');
    const binding=idempotencyBinding({guildId:a.guildId,actorId:a.id,actionType:'guild.permissions.replace',key,payload:{expectedVersion:body.expectedVersion,grants}});
    return this.receipts.execute(binding,async client=>{
      await client.query('INSERT INTO guild_permission_versions(guild_id) VALUES($1) ON CONFLICT DO NOTHING',[a.guildId]);
      const row=(await client.query<{version:number}>('SELECT version FROM guild_permission_versions WHERE guild_id=$1 FOR UPDATE',[a.guildId])).rows[0];
      if(!row||row.version!==body.expectedVersion)throw new AppError('CONFLICT','Permission grants changed');
      await this.owner(a);
      await client.query('DELETE FROM staff_permissions WHERE guild_id=$1',[a.guildId]);
      for(const grant of grants)await client.query('INSERT INTO staff_permissions(guild_id,role_id,permission) VALUES($1,$2,$3)',[a.guildId,grant.roleId,grant.permission]);
      const version=row.version+1;
      await client.query('UPDATE guild_permission_versions SET version=$2 WHERE guild_id=$1',[a.guildId,version]);
      await client.query("INSERT INTO audit_logs(guild_id,actor_kind,actor_id,action,resource_type,resource_id,request_id,before_after,outcome) VALUES($1,$2,$3,'guild.permissions.replace','guild',$1,$4,$5,'success')",[a.guildId,a.kind,a.id,key,{fromVersion:row.version,toVersion:version,grants}]);
      await client.query("INSERT INTO outbox_events(guild_id,type,entity_id,actor,correlation_id,payload) VALUES($1,'guild.settings.updated',$1,$2,$3,$4)",[a.guildId,{kind:a.kind,id:a.id},randomUUID(),{permissionVersion:version}]);
      return {version,grants};
    });
  }
}
