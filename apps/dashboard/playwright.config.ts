import {defineConfig} from '@playwright/test';
import {fileURLToPath} from 'node:url';
import rootConfig from '../../playwright.config';

const root=fileURLToPath(new URL('../../',import.meta.url));
const servers=Array.isArray(rootConfig.webServer)?rootConfig.webServer:rootConfig.webServer?[rootConfig.webServer]:[];
export default defineConfig({
 ...rootConfig,testDir:'./e2e',outputDir:'../../test-results/dashboard-regressions',
 webServer:servers.map(server=>({...server,cwd:root})),
});
