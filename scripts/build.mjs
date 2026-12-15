import { build } from 'esbuild';
import { existsSync } from 'node:fs';
import { build as viteBuild } from 'vite';
const entries = ['apps/api/src/index.ts','apps/bot/src/index.ts','apps/worker/src/index.ts','packages/database/src/migrate.ts','scripts/db-check.ts'];
for (const entry of entries) if (!existsSync(entry)) throw new Error('Missing entrypoint: '+entry);
await build({entryPoints:entries, bundle:true, platform:'node', target:'node26', format:'esm', outdir:'dist', outbase:'.', sourcemap:true, plugins:[{name:'external-dependencies',setup(b){b.onResolve({filter:/^[^./]/},args=>args.kind==='entry-point'||args.path.startsWith('@rabbit/')?undefined:{path:args.path,external:true});}}]});
await viteBuild({configFile:'apps/dashboard/vite.config.ts'});
