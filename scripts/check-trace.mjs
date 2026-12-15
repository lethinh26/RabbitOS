import {readFileSync,writeFileSync} from 'node:fs';
const root=new URL('../',import.meta.url);
const read=p=>readFileSync(new URL(p,root),'utf8');
const board=JSON.parse(read('docs/implementation/tasks.json'));
const requirements=read('docs/01-product-spec.md').split(/\r?\n/).map(l=>l.match(/^\| (R-\d{2}) \| (.*?) \| (.*?) \|$/)).filter(Boolean);
const cases=read('docs/21-acceptance-test-cases.md').split(/\r?\n/).map(l=>l.match(/^\| (A-[A-Z]+-\d{2}) \| (.*?) \| (.*?) \| (.*?) \|$/)).filter(Boolean);
const rids=new Set(requirements.map(r=>r[1])), aids=new Set(cases.map(a=>a[1])), tids=new Set(board.tasks.map(t=>t.id));
if(rids.size!==24||aids.size!==69||tids.size!==42||board.tasks.length!==42)throw new Error('Baseline count mismatch');
for(const t of board.tasks){
 for(const id of t.requirements)if(!rids.has(id))throw new Error('Unknown requirement '+id);
 for(const id of t.acceptance)if(!aids.has(id))throw new Error('Unknown acceptance '+id);
 for(const id of t.dependsOn)if(!tids.has(id))throw new Error('Unknown dependency '+id);
 if(t.status==='VERIFIED'&&!t.evidence.length)throw new Error('Missing evidence '+t.id);
}
for(const id of rids)if(!board.tasks.some(t=>t.requirements.includes(id)))throw new Error('Unmapped requirement '+id);
for(const id of aids)if(!board.tasks.some(t=>t.acceptance.includes(id)))throw new Error('Unmapped acceptance '+id);
const visit=(id,path=[])=>{if(path.includes(id))throw new Error('Dependency cycle '+[...path,id].join(' -> '));for(const dep of board.tasks.find(t=>t.id===id).dependsOn)visit(dep,[...path,id]);};
for(const id of tids)visit(id);
if(process.argv.includes('--write')){
 const lines=['# Requirement traceability','', 'Generated from baseline specs and task registry by `node scripts/check-trace.mjs --write`. A mapping is not proof of acceptance.','', '| Requirement | Scope | Tasks |','|---|---|---|'];
 for(const r of requirements)lines.push('| '+r[1]+' | '+r[2]+' | '+board.tasks.filter(t=>t.requirements.includes(r[1])).map(t=>t.id).join(', ')+' |');
 lines.push('','| Acceptance ID | Original requirement | Tasks | Status/evidence |','|---|---|---|---|');
 for(const a of cases)lines.push('| '+a[1]+' | '+a[2]+' | '+board.tasks.filter(t=>t.acceptance.includes(a[1])).map(t=>t.id).join(', ')+' | UNVERIFIED |');
 lines.push('','| Regression | Task | Scenario | Status |','|---|---|---|---|');
 for(const x of board.regressions)lines.push('| '+x.id+' | '+x.task+' | '+x.description+' | '+x.status+' |');
 writeFileSync(new URL('docs/implementation/traceability.md',root),lines.join('\n')+'\n');
}
console.log('Trace registry: '+rids.size+' requirements, '+aids.size+' acceptance cases, '+tids.size+' tasks, '+board.regressions.length+' audit regressions. Mappings and dependency graph valid; no runtime acceptance inferred.');
