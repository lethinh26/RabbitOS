import {describe,it,expect} from 'vitest';
import {loadConfig} from './index';
const env={APP_ENV:'test',NODE_ENV:'test',DATABASE_URL:'postgres://test:test@127.0.0.1:5432/rabbit_test',REDIS_URL:'redis://127.0.0.1:6379'};
describe('process config',()=>{
 it('defaults to disabled external integrations',()=>{const c=loadConfig('worker',env);expect(c.DISCORD_LIVE_ENABLED).toBe(false);expect(c.AI_ENABLED).toBe(false);expect(c.AI_GLOBAL_CONCURRENCY).toBe(4);});
 it('rejects production test auth, unsafe origin and unbounded settings',()=>{expect(()=>loadConfig('api',{...env,APP_ENV:'production',NODE_ENV:'production',APP_BASE_URL:'https://rabbit.example',ALLOW_TEST_AUTH:'true'})).toThrow(/test configuration/);expect(()=>loadConfig('worker',{...env,AI_GLOBAL_CONCURRENCY:'5'})).toThrow(/AI_GLOBAL_CONCURRENCY/);expect(()=>loadConfig('api',{...env,CORS_ALLOWED_ORIGIN:'https://another.example'})).toThrow(/CORS_ALLOWED_ORIGIN/);});
 it('does not expose secrets in errors or retain bot token in worker',()=>{expect(()=>loadConfig('worker',{...env,DATABASE_URL:'private-secret'})).toThrow('Invalid or missing configuration: DATABASE_URL');expect(loadConfig('worker',{...env,DISCORD_BOT_TOKEN:'x'.repeat(32)}).DISCORD_BOT_TOKEN).toBeUndefined();});
 it('permits only an exact private IPv4 proxy, with no proxy trust by default',()=>{
  expect(loadConfig('api',env).API_TRUSTED_PROXY_IP).toBeUndefined();
  for(const ip of ['172.30.250.2','192.168.10.2','10.10.0.2'])expect(loadConfig('api',{...env,API_TRUSTED_PROXY_IP:ip}).API_TRUSTED_PROXY_IP).toBe(ip);
  for(const ip of ['true','1','0.0.0.0','127.0.0.1','172.30.250.0/28','172.15.1.1','172.32.1.1','203.0.113.1','::1','172.30.250.2,172.30.250.3'])expect(()=>loadConfig('api',{...env,API_TRUSTED_PROXY_IP:ip})).toThrow(/API_TRUSTED_PROXY_IP/);
 });
});
