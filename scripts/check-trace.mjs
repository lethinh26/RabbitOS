import {existsSync,readFileSync,writeFileSync} from 'node:fs';
const root=new URL('../',import.meta.url);
const read=p=>readFileSync(new URL(p,root),'utf8');
const board=JSON.parse(read('docs/implementation/tasks.json'));
const requirements=read('docs/01-product-spec.md').split(/\r?\n/).map(l=>l.match(/^\| (R-\d{2}) \| (.*?) \| (.*?) \|$/)).filter(Boolean);
const cases=read('docs/21-acceptance-test-cases.md').split(/\r?\n/).map(l=>l.match(/^\| (A-[A-Z]+-\d{2}) \| (.*?) \| (.*?) \| (.*?) \|$/)).filter(Boolean);
const rids=new Set(requirements.map(r=>r[1])), aids=new Set(cases.map(a=>a[1])), tids=new Set(board.tasks.map(t=>t.id));
if(rids.size!==24||aids.size!==69||tids.size!==42||board.tasks.length!==42)throw new Error('Baseline count mismatch');
const statuses=new Set(['TODO','IN_PROGRESS','VERIFIED','BLOCKED']);
const evidenceStatuses=new Set(['UNVERIFIED','PARTIAL','VERIFIED','BLOCKED']);
const checkEvidence=(id,entry,allowed)=>{
 if(!allowed.has(entry.status)||!Array.isArray(entry.evidence))throw new Error('Invalid status/evidence '+id);
 if((entry.status==='VERIFIED'||entry.status==='PARTIAL'||entry.status==='IN_PROGRESS')&&!entry.evidence.length)throw new Error('Missing evidence '+id);
 for(const p of entry.evidence){if(typeof p!=='string'||p.includes('..')||!existsSync(new URL(p,root)))throw new Error('Missing evidence path '+id+': '+p);}
};
const results=board.acceptanceResults??{};
for(const [id,entry] of Object.entries(results)){
 if(!aids.has(id))throw new Error('Unknown acceptance result '+id);
 checkEvidence(id,entry,evidenceStatuses);
 if(entry.status!=='VERIFIED'&&!entry.remaining)throw new Error('Missing remaining gate '+id);
}
if(board.acceptanceResults&&Object.keys(results).length!==69)throw new Error('Incomplete acceptance result registry');
for(const t of board.tasks){
 for(const id of t.requirements)if(!rids.has(id))throw new Error('Unknown requirement '+id);
 for(const id of t.acceptance)if(!aids.has(id))throw new Error('Unknown acceptance '+id);
 for(const id of t.dependsOn)if(!tids.has(id))throw new Error('Unknown dependency '+id);
 checkEvidence(t.id,t,statuses);
}
for(const x of board.regressions){if(!tids.has(x.task))throw new Error('Unknown regression task '+x.id);checkEvidence(x.id,x,statuses);}
for(const id of rids)if(!board.tasks.some(t=>t.requirements.includes(id)))throw new Error('Unmapped requirement '+id);
for(const id of aids)if(!board.tasks.some(t=>t.acceptance.includes(id)))throw new Error('Unmapped acceptance '+id);
const visit=(id,path=[])=>{if(path.includes(id))throw new Error('Dependency cycle '+[...path,id].join(' -> '));for(const dep of board.tasks.find(t=>t.id===id).dependsOn)visit(dep,[...path,id]);};
for(const id of tids)visit(id);
if(process.argv.includes('--write')){
 const lines=['# Requirement traceability','', 'Generated from baseline specs and task registry by `node scripts/check-trace.mjs --write`. Acceptance status is explicit, not inferred from a mapping or a passing suite.','', '| Requirement | Scope | Tasks |','|---|---|---|'];
 for(const r of requirements)lines.push('| '+r[1]+' | '+r[2]+' | '+board.tasks.filter(t=>t.requirements.includes(r[1])).map(t=>t.id).join(', ')+' |');
 const detail=x=>[x.status,...x.evidence.map(p=>'[`'+p.split('/').at(-1)+'`](../../'+p+')'),x.remaining].filter(Boolean).join('; ');
 lines.push('','| Acceptance ID | Original requirement | Tasks | Status/evidence and remaining gate |','|---|---|---|---|');
 for(const a of cases)lines.push('| '+a[1]+' | '+a[2]+' | '+board.tasks.filter(t=>t.acceptance.includes(a[1])).map(t=>t.id).join(', ')+' | '+detail(results[a[1]]??{status:'UNVERIFIED',evidence:[]})+' |');
 lines.push('','| Regression | Task | Scenario | Status/evidence and remaining gate |','|---|---|---|---|');
 for(const x of board.regressions)lines.push('| '+x.id+' | '+x.task+' | '+x.description+' | '+detail(x)+' |');
 writeFileSync(new URL('docs/implementation/traceability.md',root),lines.join('\n')+'\n');
}
console.log('Trace registry: '+rids.size+' requirements, '+aids.size+' acceptance cases, '+tids.size+' tasks, '+board.regressions.length+' audit regressions. Mappings, evidence paths and dependency graph valid.');
