import {describe,it,expect} from 'vitest';
import {randomUUID} from 'node:crypto';
import {PermissionsBitField,PermissionFlagsBits} from 'discord.js';
import {planRankRoles,planJailApply,planJailRelease,isSafeAssignableRole,sealBrokerMessage,openBrokerMessage,taskSchema} from './index.js';
import {jobSchema,stableJobId,queueFor} from '@rabbit/queue';
const G='100000000000000001',H='100000000000000002',U='200000000000000001',C='300000000000000001',M='400000000000000001';
describe('Discord and queue boundaries',()=>{
  it('role planner preserves unrelated roles and only restores confirmed removals',()=>{
    expect(planRankRoles(12,[{level:5,roleId:'1'},{level:10,roleId:'2'}],new Set(['1','3']))).toEqual({add:['2'],remove:['1']});
    expect(planJailApply({current:new Set(['1','3']),allowed:new Set(['1','2'])},'2','1')).toEqual({add:['2'],remove:['1']});
    expect(planJailRelease({current:new Set(['2','3']),allowed:new Set(['1','2'])},'2','1',[])).toEqual({add:[],remove:['2']});
    expect(planJailRelease({current:new Set(['2','3']),allowed:new Set(['1','2'])},'2','1',['1','3'])).toEqual({add:['1'],remove:['2']});
    expect(()=>planJailApply({current:new Set(['1']),allowed:new Set(['1'])},'2','1')).toThrow();
  });
  it('blocks elevated and managed roles including the everyone role',()=>{
    const role={managed:false,id:'1',permissions:new PermissionsBitField(PermissionFlagsBits.ViewChannel)};
    expect(isSafeAssignableRole(role,G)).toBe(true);
    expect(isSafeAssignableRole({...role,id:G},G)).toBe(false);
    expect(isSafeAssignableRole({...role,managed:true},G)).toBe(false);
    expect(isSafeAssignableRole({...role,permissions:new PermissionsBitField(PermissionFlagsBits.ManageRoles)},G)).toBe(false);
  });
  it('HMAC rejects tampering, wrong keys and request-response confusion',()=>{
    const secret='test-secret-only-'.repeat(3),body={id:'request',scope:G};
    const wire=sealBrokerMessage(secret,'request',body);
    expect(openBrokerMessage(secret,'request',wire)).toEqual(body);
    expect(openBrokerMessage(secret,'response',wire)).toBeNull();
    expect(openBrokerMessage(secret+'x','request',wire)).toBeNull();
    expect(openBrokerMessage(secret,'request',wire.replace(G,H))).toBeNull();
    expect(openBrokerMessage(secret,'request','{}')).toBeNull();
  });
  it('metadata-only job schema rejects raw content and keys IDs by tenant',()=>{
    const j={kind:'ai.chat',schemaVersion:1,guildId:G,requestId:randomUUID(),contextRef:randomUUID(),revision:0,deadline:new Date(Date.now()+10000).toISOString()} as const;
    const parsed=jobSchema.parse(j);
    expect(queueFor(parsed)).toBe('ai-chat');
    expect(stableJobId(parsed)).not.toEqual(stableJobId(jobSchema.parse({...j,guildId:H})));
    expect(jobSchema.safeParse({...j,prompt:'private content'}).success).toBe(false);
    expect(jobSchema.safeParse({...j,token:'secret'}).success).toBe(false);
  });
  it('AI task rejects another tenant and another chat user',()=>{
    const ref={guildId:G,channelId:C,messageId:M,authorId:U,revision:0,scope:'public_chat',required:true} as const;
    const t={guildId:G,channelId:C,id:randomUUID(),kind:'chat',userId:U,refs:[ref],revision:0,configVersion:1,deadlineAt:Date.now()+10000,urgent:false};
    expect(taskSchema.safeParse(t).success).toBe(true);
    expect(taskSchema.safeParse({...t,refs:[{...ref,guildId:H}]}).success).toBe(false);
    expect(taskSchema.safeParse({...t,refs:[{...ref,authorId:'200000000000000002'}]}).success).toBe(false);
  });
});
