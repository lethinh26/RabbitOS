import { build } from 'esbuild';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const entries = ['apps/api/src/index.ts','apps/bot/src/index.ts','apps/worker/src/index.ts','packages/database/src/migrate.ts'];
for (const entry of entries) if (!existsSync(entry)) throw new Error('Missing entrypoint: '+entry);
await build({entryPoints:entries, bundle:true, platform:'node', target:'node26', format:'esm', outdir:'dist', outbase:'.', sourcemap:true, plugins:[{name:'external-dependencies',setup(b){b.onResolve({filter:/^[^./]/},args=>args.kind==='entry-point'||args.path.startsWith('@rabbit/')?undefined:{path:args.path,external:true});}}]});
const cmd = process.platform==='win32'?'pnpm.cmd':'pnpm';
const result=spawnSync(cmd,['run','build:dashboard'],{stdio:'inherit',shell:process.platform==='win32'});
if (result.status!==0) process.exit(result.status??1);
