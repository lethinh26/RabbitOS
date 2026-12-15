import {beforeEach,describe,expect,it} from 'vitest';
import {ApiFailure,clearPendingKeys,guildScope,mutationIdentity,retryKey,settleRetryKey,type Membership} from './api';
describe('dashboard mutation identities',()=>{
 beforeEach(clearPendingKeys);
 it('retains the key on ambiguous transport, 503, and 429 failures, replaces it only after definitive response',async()=>{
  const identity=await mutationIdentity('member','/guilds/A/economy/purchase','POST',{itemId:'item'});
  const key=retryKey(identity);settleRetryKey(identity,key,new TypeError('Network error'));expect(retryKey(identity)).toBe(key);
  settleRetryKey(identity,key,new ApiFailure(503,'UNAVAILABLE','Lost response'));expect(retryKey(identity)).toBe(key);
  settleRetryKey(identity,key,new ApiFailure(429,'RATE_LIMITED','Retry later'));expect(retryKey(identity)).toBe(key);
  settleRetryKey(identity,key);expect(retryKey(identity)).not.toBe(key);
 });
 it('separates user, tenant, method and body and drops a definitively rejected intent',async()=>{
  const identity=await mutationIdentity('member','/guilds/A/reports/1/accept','POST',{expectedVersion:1});
  const key=retryKey(identity);expect(await mutationIdentity('member','/guilds/A/reports/1/accept','POST',{expectedVersion:1})).toBe(identity);
  for(const next of [await mutationIdentity('other','/guilds/A/reports/1/accept','POST',{expectedVersion:1}),await mutationIdentity('member','/guilds/B/reports/1/accept','POST',{expectedVersion:1}),await mutationIdentity('member','/guilds/A/reports/1/accept','PATCH',{expectedVersion:1}),await mutationIdentity('member','/guilds/A/reports/1/accept','POST',{expectedVersion:2})])expect(retryKey(next)).not.toBe(key);
  settleRetryKey(identity,key,new ApiFailure(409,'CONFLICT','Changed'));expect(retryKey(identity)).not.toBe(key);
 });
 it('isolates scope after membership changes without treating permission order as a change',()=>{
  const membership:Membership={guildId:'A',userId:'u',name:'Guild',owner:false,roleIds:['2','1'],permissions:['memory.self','guild.read']};
  expect(guildScope(membership)).toBe(guildScope({...membership,permissions:['guild.read','memory.self'],roleIds:['1','2']}));
  expect(guildScope(membership)).not.toBe(guildScope({...membership,permissions:['guild.read']}));
  expect(guildScope(membership)).not.toBe(guildScope({...membership,userId:'other'}));
 });
});
