import {defineConfig,devices} from '@playwright/test';
export default defineConfig({
 testDir:'./tests/e2e',workers:1,fullyParallel:false,timeout:30000,
 reporter:'list',use:{baseURL:'http://127.0.0.1:5173',trace:'retain-on-failure',screenshot:'only-on-failure'},
 projects:[{name:'chromium',use:{...devices['Desktop Chrome'],...(process.env.RABBIT_TEST_BROWSER==='msedge'?{channel:'msedge'}:{})}}],
 webServer:[
  {command:'pnpm exec tsx scripts/test-fixture-api.ts',url:'http://127.0.0.1:3100/api/v1/health/ready',reuseExistingServer:false,timeout:60000,env:{APP_ENV:'test',NODE_ENV:'test'}},
  {command:'pnpm dev:dashboard',url:'http://127.0.0.1:5173',reuseExistingServer:false,timeout:60000,env:{RABBIT_API_PROXY:'http://127.0.0.1:3100'}}
 ]
});
