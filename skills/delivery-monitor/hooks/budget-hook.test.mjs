import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { handleStop } from './dispatch-hook.mjs';
import { codexLaunch, launchCwd, launchStage } from './budget-hook.mjs';
import { main } from '../scripts/delivery.mjs';
import { doctorReport } from '../scripts/install-hooks.mjs';
import { PLAN_LINK_DEFAULT } from '../scripts/lib/plan-link.mjs';
import { saveRun } from '../scripts/lib/plan.mjs';
import { makeRoster } from '../scripts/lib/roster.mjs';
import { deliveryDir, sessionPath } from '../scripts/lib/paths.mjs';
import { resolveObservations } from '../scripts/lib/events.mjs';
import { taskCosts, taskKey } from '../scripts/lib/task-costs.mjs';
import { assemble, renderStatus } from '../scripts/lib/report.mjs';
import { appendObservation, makeObservation } from '../scripts/lib/events.mjs';
import { collect } from '../scripts/lib/calibrate.mjs';
const SCRIPT=fileURLToPath(new URL('./budget-hook.mjs',import.meta.url));
const NOW=Date.parse('2026-11-20T12:00:00Z'), R='budget/r1';
const est={unit:'usd',low:2,high:3,tier:'budgetary',proposed_by:'test',proposed_at:'2026-11-01T00:00:00Z'};
function fixture() {
 const repo=mkdtempSync(join(tmpdir(),'dm-budget-')), d=deliveryDir(repo);
 mkdirSync(d,{recursive:true});mkdirSync(join(repo,'.claude/agents/js-dev'),{recursive:true});writeFileSync(join(repo,'.claude/agents/js-dev/AGENT.md'),'role');
 const run={run:R,campaign_id:'budget',run_id:'r1',status:'open',version:1,observation_start:'2026-11-01T00:00:00Z',roster:makeRoster(repo,['feature-development']),items:[
 {item_id:`${R}/campaign`,ref:'budget',level:'campaign'},
 ...['T','U','H'].map(ref=>({item_id:`${R}/task-${ref}`,ref,level:'task',estimate:ref==='H'?{...est,unit:'h'}:est}))]};
 saveRun(repo,run);mkdirSync(join(d,'sessions'),{recursive:true});
 writeFileSync(sessionPath(repo,'claude','s'),JSON.stringify({plan:R}));
 writeFileSync(join(d,'prices.json'),JSON.stringify({models:{test:{input:0,output:1,cache_write:0,cache_read:0}}}));
 return {repo,run,d};
}
function child(f,aid,usd,ref='T') {
 const parent=join(f.repo,'transcripts','s.jsonl'),dir=join(f.repo,'transcripts','s','subagents');mkdirSync(dir,{recursive:true});
 const toolUseId=`tool-${aid}`;
 appendFileSync(parent,JSON.stringify({type:'assistant',message:{content:[{type:'tool_use',id:toolUseId,name:'Agent',input:{description:`Build ${ref}`,subagent_type:'js-dev'}}]}})+'\n');
 const path=join(dir,`agent-${aid}.jsonl`);
 writeFileSync(path,JSON.stringify({type:'user',timestamp:'2026-11-20T10:00:00Z',message:{content:`Build ${ref}`}})+'\n');
 writeFileSync(path.replace('.jsonl','.meta.json'),JSON.stringify({description:`Build ${ref}`,agentType:'js-dev',toolUseId}));
 const payload={hook_event_name:'PreToolUse',tool_name:'Bash',tool_input:{command:'echo hi'},session_id:'s',agent_id:aid,agent_type:'js-dev',transcript_path:parent,cwd:f.repo};
 usage(path,usd,aid);
 return {path,payload};
}
function usage(path,usd,id='more',tail='\n') {appendFileSync(path,JSON.stringify({type:'assistant',timestamp:'2026-11-20T11:00:00Z',message:{id,model:'test',content:'progress',usage:{output_tokens:Math.round(usd*1e6)}}})+tail);}
function hook(f,payload) {
 const p=spawnSync(process.execPath,[SCRIPT],{input:JSON.stringify(payload),encoding:'utf8',env:{...process.env,DELIVERY_NO_SYNC:'1',CLAUDE_PROJECT_DIR:f.repo}});
 assert.equal(p.status,0,p.stderr);assert.equal(p.stderr,'');return p.stdout.trim()?JSON.parse(p.stdout):{};
}
const denied=r=>r.hookSpecificOutput?.permissionDecision==='deny';
const budgets=f=>resolveObservations(f.repo).active.filter(o=>o.event.startsWith('budget_'));
const stop=(f,c)=>handleStop({...c.payload,hook_event_name:'SubagentStop',agent_transcript_path:c.path},{repo:f.repo,now:NOW});
const pre=(ref='T')=>({hook_event_name:'PreToolUse',tool_name:'Agent',tool_use_id:'next',tool_input:{description:`Build ${ref}`,subagent_type:'js-dev'},session_id:'s'});

test('SubagentStop soft crossing 2.5 + 1.0 records exactly once with second key',()=>{
 const f=fixture();stop(f,child(f,'a',2.5));assert.equal(budgets(f).length,0);
 const b=child(f,'b',1);stop(f,b);stop(f,b);
 const rows=budgets(f);assert.equal(rows.length,1);assert.equal(rows[0].event,'budget_exceeded');
 assert.equal(rows[0].meta.budget.cost_at_crossing,3.5);assert.equal(rows[0].meta.budget.dispatch_key,'claude:s:b');assert.equal(rows[0].meta.budget.source,'subagent-stop');
});
test('in-run first writer survives stop and a re-cut renaming T',()=>{
 const f=fixture();stop(f,child(f,'a',2.5));const b=child(f,'b',1);
 assert.equal(denied(hook(f,b.payload)),false);assert.equal(budgets(f)[0]?.meta.budget.source,'in-run');stop(f,b);
 assert.equal(budgets(f).length,1);assert.equal(budgets(f)[0].meta.budget.source,'in-run');
 f.run.items.find(i=>i.ref==='T').item_id=`${R}/task-renamed`;f.run.items.find(i=>i.ref==='T').ref='T-new';
 f.run.supersedes={run:R,item_map:{[`${R}/task-T`]:`${R}/task-renamed`}};f.run.version++;saveRun(f.repo,f.run);
 stop(f,child(f,'c',1,'T-new'));assert.equal(budgets(f).length,1);
 const doc=assemble(f.repo,{now:NOW});assert.equal(doc.plans[0].budget.budget_exceeded,1);
});
test('pre-dispatch strict > 9, reason names ref cost cap; U unaffected; Task alias',()=>{
 const f=fixture();stop(f,child(f,'a',9));assert.equal(denied(hook(f,pre())),false);
 stop(f,child(f,'b',0.01));const r=hook(f,pre());assert.equal(denied(r),true);
 assert.match(r.hookSpecificOutput.permissionDecisionReason,/T.*9\.01.*9/);assert.equal(denied(hook(f,pre('U'))),false);
 assert.equal(denied(hook(f,{...pre(),tool_name:'Task'})),true);
 // SubagentStop already saw the hard crossing; pre-dispatch must preserve that first writer.
 assert.equal(budgets(f).filter(o=>o.event==='budget_stopped').length,1);
});
test('pre-dispatch first observer records budget_stopped with pre-dispatch source',()=>{
 const f=fixture();const c=child(f,'a',9.01);stop(f,c);
 // Withdraw stop budget observations to represent cost captured by an older hook.
 const file=readdirSync(f.d).find(n=>n.startsWith('events-'));writeFileSync(join(f.d,file),readFileSync(join(f.d,file),'utf8').split('\n').filter(l=>!l.includes('budget_')).join('\n'));
 assert.equal(denied(hook(f,pre())),true);assert.equal(budgets(f).find(o=>o.event==='budget_stopped').meta.budget.source,'pre-dispatch');
});
test('in-run incremental usage denies second and all later calls before end; prior cost cached once',()=>{
 const f=fixture();stop(f,child(f,'a',2.5));const c=child(f,'b',1);
 assert.equal(denied(hook(f,c.payload)),false);
 const cache=()=>JSON.parse(readFileSync(join(f.d,readdirSync(f.d).find(n=>n.startsWith('.pending-budget-'))),'utf8'));
 const before=cache();usage(c.path,7,'next');assert.equal(denied(hook(f,c.payload)),true);
 assert.equal(denied(hook(f,c.payload)),true);assert.equal(cache().computed_at,before.computed_at);
 appendFileSync(c.path,JSON.stringify({type:'result',timestamp:'2099-01-01T00:00:00Z'})+'\n');
 const row=budgets(f).find(o=>o.event==='budget_stopped');assert.equal(row.meta.budget.source,'in-run');assert.equal(row.meta.budget.cost_at_crossing,10.5);assert.ok(row.at<'2099-01-01T00:00:00.000Z');stop(f,c);assert.equal(budgets(f).length,2);
});
test('a stopped subagent can still hand back its report: SubagentHandback is never refused',()=>{
 const f=fixture();stop(f,child(f,'a',2.5));const c=child(f,'b',1);
 usage(c.path,7,'next');assert.equal(denied(hook(f,c.payload)),true);
 const handback={...c.payload,tool_name:'SubagentHandback',tool_input:{message:'report'}};
 assert.deepEqual(hook(f,handback),{});assert.equal(denied(hook(f,c.payload)),true);
});
test('parent non-dispatch calls exit without reading ledger, even broken repo/cwd',()=>{
 assert.deepEqual(hook({repo:'/does-not-exist'},{tool_name:'Bash',session_id:'s'}),{});
});
test('unbudgeted refs, hours, missing estimates and Codex never denied or recorded',()=>{
 for(const ref of ['unknown','H','U']) {
 const f=fixture();if(ref==='U') {delete f.run.items.find(i=>i.ref==='U').estimate;saveRun(f.repo,f.run);}
 const c=child(f,'a',100,ref);assert.equal(denied(hook(f,c.payload)),false);stop(f,c);assert.equal(budgets(f).length,0);
 const doc=assemble(f.repo,{now:NOW});assert.equal(doc.budget.coverage.unbudgeted.count,1);assert.equal(doc.budget.coverage.unbudgeted.usd,100);
 }
 const f=fixture();assert.deepEqual(hook(f,{...pre(),host:'codex'}),{});assert.equal(budgets(f).length,0);
});
const cacheFile=f=>join(f.d,readdirSync(f.d).find(n=>/^\.pending-budget-[0-9a-f]+\.json$/.test(n)));
test('a torn cache file does not switch the check off: the next call re-evaluates and still denies',()=>{
 // Parallel tool calls of one subagent used to rewrite the cache in place; a reader could find it cut short, and
 // every later call for that dispatch then failed open, so a recorded stop was no longer enforced.
 const f=fixture();stop(f,child(f,'a',2.5));const c=child(f,'b',1);
 assert.equal(denied(hook(f,c.payload)),false);usage(c.path,7,'next');assert.equal(denied(hook(f,c.payload)),true);
 const whole=readFileSync(cacheFile(f),'utf8');writeFileSync(cacheFile(f),whole.slice(0,Math.floor(whole.length/2)));
 assert.equal(denied(hook(f,c.payload)),true,'the stop is enforced again from the ledger and the live usage');
 assert.equal(JSON.parse(readFileSync(cacheFile(f),'utf8')).stopped,true,'and the cache is whole again');
 assert.equal(budgets(f).filter(o=>o.event==='budget_stopped').length,1,'no second stop record');
 const ds=readdirSync(f.d).filter(n=>n.startsWith('diagnostics-')).flatMap(n=>readFileSync(join(f.d,n),'utf8').trim().split('\n').filter(Boolean).map(JSON.parse));
 assert.equal(ds.filter(d=>d.kind==='budget-check-unavailable').length,0);
});
test('the cache is replaced by rename, never rewritten in place, and leaves no temp file',{skip:process.platform==='win32'||process.getuid?.()===0},()=>{
 // A read-only cache file cannot be rewritten in place but can be replaced by a rename in its folder.
 const f=fixture();stop(f,child(f,'a',2.5));const c=child(f,'b',1);
 assert.equal(denied(hook(f,c.payload)),false);chmodSync(cacheFile(f),0o444);
 usage(c.path,7,'next');assert.equal(denied(hook(f,c.payload)),true);
 assert.equal(JSON.parse(readFileSync(cacheFile(f),'utf8')).stopped,true);
 assert.deepEqual(readdirSync(f.d).filter(n=>n.startsWith('.pending-budget-')&&!n.endsWith('.json')),[]);
});
test('streaming repeated IDs take max, partial last lines wait; existing key is not double counted',()=>{
 const f=fixture();const c=child(f,'a',2);stop(f,c);
 usage(c.path,2.5,'a');assert.equal(denied(hook(f,c.payload)),false);assert.equal(budgets(f).length,0);
 usage(c.path,1,'b','');assert.equal(denied(hook(f,c.payload)),false);assert.equal(budgets(f).length,0);
 appendFileSync(c.path,'\n');hook(f,c.payload);assert.equal(budgets(f)[0].meta.budget.cost_at_crossing,3.5);
});
for(const broken of ['prices.json','profile.json','plan','events']) test(`fail open ${broken}: one diagnostic per session on all hook paths`,()=>{
 const f=fixture();stop(f,child(f,'a',2.5));const c=child(f,'b',10);
 const path=broken==='plan'?join(f.d,'plans',`${encodeURIComponent(R)}.json`):broken==='events'?join(f.d,readdirSync(f.d).find(n=>n.startsWith('events-'))):join(f.d,broken);
 writeFileSync(path,'{broken');
 for(let i=0;i<2;i++){assert.deepEqual(hook(f,c.payload),{});assert.deepEqual(hook(f,pre()),{});stop(f,c);}
 const ds=readdirSync(f.d).filter(n=>n.startsWith('diagnostics-')).flatMap(n=>readFileSync(join(f.d,n),'utf8').trim().split('\n').map(JSON.parse));
 assert.equal(ds.filter(d=>d.kind==='budget-check-unavailable').length,1);
});
test('a broken profile after caching overrides any cached deny',()=>{
 const f=fixture();const c=child(f,'a',10);assert.equal(denied(hook(f,c.payload)),true);
 writeFileSync(join(f.d,'profile.json'),'{broken');assert.deepEqual(hook(f,c.payload),{});
});
test('profile overrides thresholds and report/status show coverage and resolved counts',()=>{
 const f=fixture();writeFileSync(join(f.d,'profile.json'),JSON.stringify({budgetSoftMultiplier:2,budgetHardMultiplier:4}));
 stop(f,child(f,'a',5));assert.equal(budgets(f).length,0);const c=child(f,'b',2);hook(f,c.payload);stop(f,c);
 assert.equal(budgets(f).length,1);assert.equal(denied(hook(f,pre())),false);
 const doc=assemble(f.repo,{now:NOW});assert.equal(doc.plans[0].budget.budget_exceeded,1);assert.equal(doc.plans[0].budget.budget_stopped,0);
 assert.deepEqual(doc.budget.coverage.budgeted,{count:2,usd:7});assert.deepEqual(doc.budget.coverage.all,{count:2,usd:7});assert.deepEqual(doc.budget.coverage.codex,{count:0,usd:0});assert.match(renderStatus(doc),/BUDGET.*exceeded=1.*stopped=0/);
});
test('retracting a budget event removes its count and does not re-fire the transition',async()=>{
 const f=fixture();const c=child(f,'a',4);stop(f,c);const row=budgets(f)[0];
 const {appendObservation}=await import('../scripts/lib/events.mjs');
 appendObservation(f.repo,{...row,revision:row.revision+1,status:'retracted'},{now:NOW});
 stop(f,c);assert.equal(budgets(f).length,0);assert.equal(assemble(f.repo,{now:NOW}).plans[0].budget.budget_exceeded,0);
});
test('unattributed dispatches remain in their open plan coverage, and diagnostics vocabulary accepts unavailable',()=>{
 const f=fixture();stop(f,child(f,'a',4,'unknown'));
 const doc=assemble(f.repo,{now:NOW});assert.equal(doc.plans[0].budget.coverage.unbudgeted.count,1);assert.equal(doc.plans[0].budget.coverage.all.usd,4);
 writeFileSync(join(f.d,'profile.json'),'{broken');hook(f,pre());
 const after=assemble(f.repo,{now:NOW});assert.equal(after.envelope.coverage.diagnostics['budget-check-unavailable'],1);assert.equal(after.envelope.coverage.diagnostics.malformed,0);
});
test('in-run cache keeps prior task cost fixed when other dispatches arrive',()=>{
 const f=fixture();stop(f,child(f,'a',2));const c=child(f,'b',0.5);hook(f,c.payload);
 stop(f,child(f,'c',6));usage(c.path,1,'extra');hook(f,c.payload);
 const row=budgets(f).find(o=>o.event==='budget_exceeded');
 // The stop writer saw the other dispatch first; the live check must not recalculate or double-charge it.
 assert.equal(row.meta.budget.cost_at_crossing,8);
 const cache=JSON.parse(readFileSync(join(f.d,readdirSync(f.d).find(n=>n.startsWith('.pending-budget-'))),'utf8'));assert.equal(cache.prior.prior,2);
 assert.equal(denied(hook(f,c.payload)),false);
});
test('diagnostic remains once per session beyond the existing 1 MiB diagnostic tail',()=>{
 const f=fixture();writeFileSync(join(f.d,'profile.json'),'{broken');hook(f,pre());
 const path=join(f.d,readdirSync(f.d).find(n=>n.startsWith('diagnostics-')));appendFileSync(path,' '.repeat(1024*1024)+'\n');hook(f,pre());
 const rows=readFileSync(path,'utf8').split('\n').filter(l=>l.trim()).map(JSON.parse);assert.equal(rows.filter(d=>d.kind==='budget-check-unavailable').length,1);
});
test('dispatch without a named task stays unbudgeted even if role fallback allocates its cost',()=>{
 const f=fixture();f.run.items.find(i=>i.ref==='T').role='js-dev';saveRun(f.repo,f.run);
 const c=child(f,'a',100,'unknown');assert.equal(denied(hook(f,c.payload)),false);stop(f,c);
 assert.equal(budgets(f).length,0);assert.equal(assemble(f.repo,{now:NOW}).budget.coverage.unbudgeted.usd,100);
});
test('a nested Agent call checks the requested task as well as the running caller',()=>{
 const f=fixture();stop(f,child(f,'u',10,'U'));const c=child(f,'t',0.5,'T');
 const result=hook(f,{...c.payload,tool_name:'Agent',tool_use_id:'nested',tool_input:{description:'Build U',subagent_type:'js-dev'}});
 assert.equal(denied(result),true);assert.match(result.hookSpecificOutput.permissionDecisionReason,/U.*10.*9/);
});
// The check never reads calibration: a task's budget is the USD range saved on the plan item at registration.
test('a corrupt calibration file does not disable the check on any hook path',()=>{
 const f=fixture();writeFileSync(join(f.d,'calibration.json'),'{broken');
 stop(f,child(f,'a',9.01));assert.equal(budgets(f).filter(o=>o.meta.budget.source==='subagent-stop').length,2);
 assert.equal(denied(hook(f,pre())),true);
 const c=child(f,'b',1);assert.equal(denied(hook(f,c.payload)),true);
 assert.deepEqual(readdirSync(f.d).filter(n=>n.startsWith('diagnostics-')),[]);
});
// The hook is wired with matcher *, so it starts for every tool call of every session. A copy of the entry file runs beside a
// stub engine whose modules leave a marker file when they are imported, so the test sees whether a call loaded the engine.
test('an uninteresting call does not load the engine; an interesting call does',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'dm-budget-stub-')),hooks=join(dir,'hooks'),lib=join(dir,'scripts','lib'),marker=join(dir,'engine-loaded');
 mkdirSync(hooks);mkdirSync(lib,{recursive:true});copyFileSync(SCRIPT,join(hooks,'budget-hook.mjs'));
 const stub=name=>`import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(name+'\n')});\n`;
 writeFileSync(join(hooks,'dispatch-hook.mjs'),stub('dispatch-hook'));
 for(const name of ['budget','paths','task-costs','transcript-usage','codex-import']) writeFileSync(join(lib,`${name}.mjs`),stub(name));
 const run=payload=>{rmSync(marker,{force:true});const p=spawnSync(process.execPath,[join(hooks,'budget-hook.mjs')],{input:typeof payload==='string'?payload:JSON.stringify(payload),encoding:'utf8',cwd:dir,env:{...process.env,CLAUDE_PROJECT_DIR:dir}});
  assert.deepEqual([p.status,p.stdout,p.stderr],[0,'',''],JSON.stringify(payload));return existsSync(marker)?readFileSync(marker,'utf8').trim().split('\n'):[];};
 const quiet=[{tool_name:'Bash',session_id:'s'},{tool_name:'Read',session_id:'s',tool_input:{file_path:'x'}},{tool_name:'Agent',session_id:'s',host:'codex'},{tool_name:'Bash',agent_id:'a',session_id:'s',host:'codex'},{tool_name:'Agent'},{tool_name:'Bash',agent_id:'a'},{tool_name:'Bash',session_id:'s',tool_input:{command:"grep 'codex exec' f"}},{tool_name:'Bash',session_id:'s',tool_input:{command:'echo codex exec'}},{tool_name:'Bash',tool_input:{command:'codex exec x'}},{tool_name:'Bash',session_id:'s',host:'codex',tool_input:{command:'codex exec x'}},'not json',''];
 for(const payload of quiet) assert.deepEqual(run(payload),[],`engine loaded for ${JSON.stringify(payload)}`);
 for(const payload of [{tool_name:'Agent',session_id:'s'},{tool_name:'Task',session_id:'s'},{tool_name:'Bash',agent_id:'a',session_id:'s'},{tool_name:'Agent',session_id:'s',host:'claude'},{tool_name:'Bash',session_id:'s',tool_input:{command:'codex exec -m gpt-6.1-sol "Build T"'}},{tool_name:'Bash',session_id:'s',tool_input:{command:'cd .worktrees/x && codex exec "Build T"'}},{tool_name:'Bash',session_id:'s',tool_input:{command:'cd /no/such/dir; codex exec -C sub "Build T"'}}])
  assert.deepEqual(run(payload),['dispatch-hook','budget','paths','task-costs','transcript-usage','codex-import'],`engine not loaded for ${JSON.stringify(payload)}`);
 // With no engine beside it at all, an interesting call cannot load it: still no decision, exit 0.
 const alone=mkdtempSync(join(tmpdir(),'dm-budget-lone-')),lone=join(alone,'budget-hook.mjs');copyFileSync(SCRIPT,lone);
 const p=spawnSync(process.execPath,[lone],{input:JSON.stringify({tool_name:'Agent',session_id:'s'}),encoding:'utf8',cwd:alone,env:{...process.env,CLAUDE_PROJECT_DIR:alone}});
 assert.deepEqual([p.status,p.stdout,p.stderr],[0,'','']);
 // The real file, imported: handleBudget is ready and synchronous, with the same guards.
 const {handleBudget}=await import('./budget-hook.mjs');
 assert.deepEqual(handleBudget({tool_name:'Bash',session_id:'s'}),{});assert.deepEqual(handleBudget({tool_name:'Agent',session_id:'s',host:'codex'}),{});
 const f=fixture();stop(f,child(f,'a',9.01));assert.equal(denied(handleBudget(pre(),{repo:f.repo,now:NOW})),true);
});
test('the denial names a guard threshold, not a cap or a limit',()=>{
 const f=fixture();stop(f,child(f,'a',9.01));const r=hook(f,pre());
 assert.equal(r.hookSpecificOutput.permissionDecisionReason,'T: task cost USD 9.01 exceeds the budget guard threshold USD 9');
});
const unavailable=f=>existsSync(f.d)?readdirSync(f.d).filter(n=>n.startsWith('diagnostics-')).flatMap(n=>readFileSync(join(f.d,n),'utf8').split('\n').filter(l=>l.includes('budget-check-unavailable'))).length:0;
const breakLedger=f=>writeFileSync(join(f.d,'events-broken.jsonl'),'{not json\n');
test('a call the hook does not budget never reads the events ledger; a budgeted one still reports a ledger it cannot read',()=>{
 // No open plan.
 let f=fixture();f.run.status='closed';f.run.updated_at='2026-11-19T00:00:00Z';saveRun(f.repo,f.run);breakLedger(f);
 assert.deepEqual(hook(f,child(f,'a',100).payload),{});assert.deepEqual(hook(f,pre()),{});assert.equal(unavailable(f),0,'no open plan');
 // A session bound to no plan.
 f=fixture();rmSync(sessionPath(f.repo,'claude','s'));breakLedger(f);
 assert.deepEqual(hook(f,child(f,'a',100).payload),{});assert.equal(unavailable(f),0,'unbound session');
 // A role outside the roster, a task in hours, a task without an estimate, a description that names no task.
 f=fixture();breakLedger(f);const other=child(f,'r',100);writeFileSync(other.path.replace('.jsonl','.meta.json'),JSON.stringify({description:'Build T',agentType:'not-installed',toolUseId:'tool-r'}));
 assert.deepEqual(hook(f,{...other.payload,agent_type:'not-installed'}),{});
 delete f.run.items.find(i=>i.ref==='U').estimate;saveRun(f.repo,f.run);
 for(const ref of ['H','U','unknown']) {assert.deepEqual(hook(f,child(f,`a-${ref}`,100,ref).payload),{});assert.deepEqual(hook(f,pre(ref)),{});}
 assert.equal(unavailable(f),0,'unbudgeted calls');
 // The same broken ledger and a budgeted task: allowed, and the reason is on record.
 assert.deepEqual(hook(f,child(f,'b',100).payload),{});assert.equal(unavailable(f),1,'budgeted call');
});
test('a subagent the hook does not budget is evaluated once: later calls do not read its transcript',()=>{
 const f=fixture(),c=child(f,'a',100,'H');
 assert.deepEqual(hook(f,c.payload),{});
 const state=JSON.parse(readFileSync(cacheFile(f),'utf8'));assert.equal(state.unbudgeted,true);assert.equal(state.run,R);
 rmSync(c.path);
 assert.deepEqual(hook(f,c.payload),{});assert.equal(unavailable(f),0,'no re-evaluation, so nothing to fail on');
 assert.equal(budgets(f).length,0);
});
test('dispatch metadata that changes after a subagent was found unbudgeted makes the hook evaluate it again',()=>{
 const f=fixture(),c=child(f,'a',100,'unknown'),meta=c.path.replace('.jsonl','.meta.json');
 writeFileSync(meta,JSON.stringify({agentType:'js-dev',toolUseId:'tool-a'}));
 assert.deepEqual(hook(f,c.payload),{});assert.equal(JSON.parse(readFileSync(cacheFile(f),'utf8')).unbudgeted,true);
 writeFileSync(meta,JSON.stringify({description:'Build T',agentType:'js-dev',toolUseId:'tool-a'}));
 assert.equal(denied(hook(f,c.payload)),true,'the task the metadata now names is checked');
 // Same size, modification time set back, other content: still a change.
 const h=fixture(),e=child(h,'a',100,'H'),m=e.path.replace('.jsonl','.meta.json'),at=statSync(m);
 assert.deepEqual(hook(h,e.payload),{});assert.equal(JSON.parse(readFileSync(cacheFile(h),'utf8')).unbudgeted,true);
 writeFileSync(m,readFileSync(m,'utf8').replace('Build H','Build T'));utimesSync(m,at.atime,at.mtime);
 assert.equal(statSync(m).size,at.size);
 assert.equal(denied(hook(h,e.payload)),true,'content decides, not size and time');
 // Metadata that is gone is a change too: the call is evaluated, cannot be, and that is on record.
 const g=fixture(),d=child(g,'a',100,'H');assert.deepEqual(hook(g,d.payload),{});rmSync(d.path.replace('.jsonl','.meta.json'));
 assert.deepEqual(hook(g,d.payload),{});assert.equal(unavailable(g),1);
});
test('a plan that changes after a subagent was found unbudgeted is evaluated again, and a stop is enforced',()=>{
 const f=fixture(),c=child(f,'a',100,'H');
 assert.deepEqual(hook(f,c.payload),{});assert.equal(JSON.parse(readFileSync(cacheFile(f),'utf8')).unbudgeted,true);
 f.run.items.find(i=>i.ref==='H').estimate=est;f.run.version=2;saveRun(f.repo,f.run);
 assert.equal(denied(hook(f,c.payload)),true);assert.equal(JSON.parse(readFileSync(cacheFile(f),'utf8')).unbudgeted,undefined);
 assert.equal(denied(hook(f,c.payload)),true);
});
test('an unbudgeted verdict is not kept while the subagent has no first message yet',()=>{
 const f=fixture(),c=child(f,'a',0,'unknown');
 writeFileSync(c.path,'');writeFileSync(c.path.replace('.jsonl','.meta.json'),JSON.stringify({description:'',agentType:'js-dev',toolUseId:'tool-a'}));
 assert.deepEqual(hook(f,c.payload),{});assert.equal(readdirSync(f.d).some(n=>n.startsWith('.pending-budget-')),false,'nothing cached');
 writeFileSync(c.path,JSON.stringify({type:'user',timestamp:'2026-11-20T10:00:00Z',message:{content:'Build T'}})+'\n');usage(c.path,100,'a');
 assert.equal(denied(hook(f,c.payload)),true,'the task named by the first message is checked');
});
test('SubagentStop removes the cache of an unbudgeted subagent too',()=>{
 const f=fixture(),c=child(f,'a',1,'H');hook(f,c.payload);assert.equal(readdirSync(f.d).some(n=>n.startsWith('.pending-budget-')),true);
 stop(f,c);assert.equal(readdirSync(f.d).some(n=>n.startsWith('.pending-budget-')),false);
});
test('a call in a bound session that the hook does not budget does not ask git who the user is',{skip:process.platform==='win32'},()=>{
 const f=fixture(),bin=mkdtempSync(join(tmpdir(),'dm-budget-git-')),marker=join(bin,'git-ran');
 writeFileSync(join(bin,'git'),`#!/bin/sh\necho "$@" >> ${JSON.stringify(marker)}\nexit 1\n`);chmodSync(join(bin,'git'),0o755);
 const run=payload=>{const p=spawnSync(process.execPath,[SCRIPT],{input:JSON.stringify(payload),encoding:'utf8',env:{...process.env,PATH:`${bin}:${process.env.PATH}`,DELIVERY_NO_SYNC:'1',CLAUDE_PROJECT_DIR:f.repo}});assert.equal(p.status,0,p.stderr);return p.stdout.trim()?JSON.parse(p.stdout):{};};
 const c=child(f,'a',100,'H');
 assert.deepEqual(run(c.payload),{});assert.deepEqual(run(c.payload),{});assert.deepEqual(run(pre('H')),{});
 const calls=existsSync(marker)?readFileSync(marker,'utf8'):'';
 assert.doesNotMatch(calls,/config|branch/,calls);
});
test('a bound session with a plan file or a ledger that cannot be read: a dispatch for a budgeted task is allowed, with one diagnostic per session',()=>{
 // The plan file itself is broken: the hook cannot know what is budgeted, so every concerned call counts.
 let f=fixture();writeFileSync(join(f.d,'plans',readdirSync(join(f.d,'plans'))[0]),'{broken');
 assert.deepEqual(hook(f,pre()),{});assert.deepEqual(hook(f,pre()),{});assert.deepEqual(hook(f,child(f,'a',100).payload),{});
 assert.equal(unavailable(f),1,'broken plan file');
 // The ledger is broken and the dispatch names a budgeted task.
 f=fixture();breakLedger(f);
 assert.deepEqual(hook(f,pre()),{});assert.deepEqual(hook(f,pre()),{});assert.deepEqual(hook(f,{...pre(),tool_name:'Task'}),{});
 assert.equal(unavailable(f),1,'broken ledger');
 assert.equal(budgets(f).length,0);
});
// A Codex run that Claude starts through Bash: the launch is recorded before the run, so the importer can link the run to it.
const launch=(f,command,id='toolu_1')=>({hook_event_name:'PreToolUse',tool_name:'Bash',tool_use_id:id,tool_input:{command},session_id:'s',cwd:f.repo});
const launches=f=>resolveObservations(f.repo).active.filter(o=>String(o.source_record_id).startsWith('codex-launch:'));
test('Bash "codex exec -m gpt-6.1-sol …" in a bound session records dispatched with a codex-launch id',()=>{
 const f=fixture();
 assert.deepEqual(hook(f,launch(f,'codex exec -m gpt-6.1-sol "Build T, then report"')),{});
 const [o]=launches(f);assert.ok(o,'launch recorded');
 assert.equal(o.event,'dispatched');assert.equal(o.host,'claude');assert.equal(o.source,'hook');assert.equal(o.source_record_id,'codex-launch:s:toolu_1');
 assert.equal(o.item_id,`${R}/task-T`);assert.equal(o.level,'task');assert.equal(o.session,'s');
 assert.equal(o.meta.launch.cwd,'','the repo root, stored relative to the repo');assert.equal(Date.parse(o.meta.launch.at),Date.parse(o.at));
 assert.doesNotMatch(JSON.stringify(o),/report/,'the command text is not stored');
 assert.equal(o.meta.launch.stage,'build','the stage the command names, for report --runs');
 // A line of a multi-line command, with environment assignments before it, is a launch too. A command that names no task is
 // recorded at plan level; a task in hours is still the launch's task.
 assert.deepEqual(hook(f,launch(f,'cd x\nOPENAI_LOG=1 codex exec "tidy the docs"','toolu_2')),{});
 assert.deepEqual(hook(f,launch(f,'codex exec "Build H"','toolu_3')),{});
 const plan=launches(f).filter(o=>o.source_record_id!=='codex-launch:s:toolu_1');
 assert.deepEqual(plan.map(o=>[o.source_record_id,o.item_id,o.level]).sort(),[['codex-launch:s:toolu_2',`${R}/campaign`,'campaign'],['codex-launch:s:toolu_3',`${R}/task-H`,'task']]);
 assert.equal(budgets(f).length,0);
});
test('a codex launch for a task above the guard threshold is refused, with a pre-dispatch stop on record',()=>{
 const f=fixture();stop(f,child(f,'a',9.01));
 const r=hook(f,launch(f,'codex exec "Build T"','toolu_9'));
 assert.equal(denied(r),true);assert.equal(r.hookSpecificOutput.permissionDecisionReason,'T: task cost USD 9.01 exceeds the budget guard threshold USD 9');
 assert.equal(denied(hook(f,launch(f,'codex exec "Build U"','toolu_10'))),false,'another task is not refused');
});
test('a busy lock released within the retry window: the codex launch is recorded and no budget-check-unavailable is written',async()=>{
 const {handleBudget}=await import('./budget-hook.mjs');
 const f=fixture(),lock=join(f.d,'.lock');mkdirSync(lock);
 let waits=0;
 assert.deepEqual(handleBudget(launch(f,'codex exec "Build T"','toolu_l'),{repo:f.repo,now:NOW,lockRetry:{sleep:()=>{if(++waits===2)rmSync(lock,{recursive:true});}}}),{});
 assert.equal(waits,2);assert.deepEqual(launches(f).map(o=>o.source_record_id),['codex-launch:s:toolu_l']);assert.equal(unavailable(f),0);
 // Held through every retry: the launch is lost, on record (the diagnostic retries the lock too; released before its first retry).
 mkdirSync(lock);waits=0;
 assert.deepEqual(handleBudget(launch(f,'codex exec "Build U"','toolu_m'),{repo:f.repo,now:NOW,lockRetry:{sleep:()=>{if(++waits===6)rmSync(lock,{recursive:true});}}}),{});
 assert.equal(waits,6);assert.equal(launches(f).length,1);assert.equal(unavailable(f),1);
});
test('Bash "grep \'codex exec\' f" and "echo codex exec" are not launches',()=>{
 const f=fixture();
 for(const command of ["grep 'codex exec' f",'echo codex exec','git log --grep="codex exec"','mycodex exec x','codex execute','# codex exec']) assert.deepEqual(hook(f,launch(f,command)),{},command);
 assert.equal(launches(f).length,0);
});
// The launch pattern runs on every Bash call. A child process with a time limit keeps a catastrophic backtrack from hanging the run.
test('a line of 30 "a=b=c=d" words without "codex exec" is classified at once and is not a launch',()=>{
 const command=Array(30).fill('a=b=c=d').join(' ');
 const code=`const {handleBudget}=await import(${JSON.stringify(SCRIPT)});const t=performance.now();const r=handleBudget({tool_name:'Bash',session_id:'s',tool_input:{command:${JSON.stringify(command)}}});process.stdout.write(JSON.stringify({r,ms:performance.now()-t}));`;
 const p=spawnSync(process.execPath,['--input-type=module','-e',code],{encoding:'utf8',timeout:10000});
 assert.equal(p.status,0,`classification did not finish: ${p.signal??p.stderr}`);
 const {r,ms}=JSON.parse(p.stdout);assert.deepEqual(r,{});
 // Wall-clock limits are opt-in (BENCH=1); the 10 s child kill above is the always-on guard.
 if(process.env.BENCH==='1') assert.ok(ms<100,`took ${ms} ms`);
});
test('a launch line may start with "cd <dir> &&" or "cd <dir>;", and "-C"/"--cd" name the folder: the launch folder is the effective one',()=>{
 const f=fixture();mkdirSync(join(f.repo,'.worktrees','x'),{recursive:true});mkdirSync(join(f.repo,'sub','deep'),{recursive:true});
 const cases=[['cd .worktrees/x && codex exec "Build T"','.worktrees/x'],['cd "sub"; codex exec "Build T"','sub'],['codex exec -C sub "Build T"','sub'],
  ['codex exec --model m --cd sub/deep "Build T"','sub/deep'],['codex exec --cd=sub "Build T"','sub'],['cd sub && codex exec -C deep "Build T"','sub/deep'],
  ['cd .worktrees/x && FOO=1 codex exec "Build T"','.worktrees/x'],['codex exec "compile with gcc -C sub" ','']];
 cases.forEach(([command],i)=>assert.deepEqual(hook(f,launch(f,command,`toolu_c${i}`)),{},command));
 const byId=new Map(launches(f).map(o=>[o.source_record_id,o.meta.launch.cwd]));
 cases.forEach(([command,cwd],i)=>assert.equal(byId.get(`codex-launch:s:toolu_c${i}`),cwd,command));
 // Still not launches: cd to a folder and then something else; a cd on its own line is not part of the launch line.
 for(const command of ['cd sub && echo codex exec','cd sub && grep "codex exec" f']) assert.deepEqual(hook(f,launch(f,command,'toolu_no')),{},command);
 assert.equal(byId.size,cases.length);assert.equal(launches(f).length,cases.length);
});
test('the launch record names no absolute path: a folder outside the repo is stored as a hash',()=>{
 const f=fixture(),outside=mkdtempSync(join(tmpdir(),'dm-budget-outside-'));
 assert.deepEqual(hook(f,launch(f,`cd ${outside} && codex exec "Build T"`,'toolu_o')),{});
 assert.deepEqual(hook(f,launch(f,'codex exec "Build U"','toolu_r')),{});
 const byId=new Map(launches(f).map(o=>[o.source_record_id,o.meta.launch.cwd]));
 assert.match(byId.get('codex-launch:s:toolu_o'),/^sha256:[0-9a-f]{16}$/);assert.equal(byId.get('codex-launch:s:toolu_r'),'');
 const text=readdirSync(f.d).filter(n=>n.startsWith('events-')).map(n=>readFileSync(join(f.d,n),'utf8')).join('');
 for(const p of [f.repo,realpathSync(f.repo),outside,realpathSync(outside),homedir(),tmpdir()]) assert.equal(text.includes(p),false,`events file holds ${p}`);
});
test('unbound session: launch writes nothing',()=>{
 const f=fixture();writeFileSync(join(f.d,'profile.json'),JSON.stringify({planLink:'off'}));rmSync(sessionPath(f.repo,'claude','s'));
 assert.deepEqual(hook(f,launch(f,'codex exec "Build T"')),{});
 assert.equal(launches(f).length,0);assert.equal(readdirSync(f.d).some(n=>n.startsWith('events-')),false);
 // A session bound to a closed plan is outside the factory as well.
 const g=fixture();writeFileSync(join(g.d,'profile.json'),JSON.stringify({planLink:'off'}));g.run.status='closed';g.run.updated_at='2026-11-19T00:00:00Z';saveRun(g.repo,g.run);
 assert.deepEqual(hook(g,launch(g,'codex exec "Build T"')),{});assert.equal(launches(g).length,0);
});
test('a subagent\'s codex launch is recorded under its agent and its own in-run check still runs',()=>{
 const f=fixture();stop(f,child(f,'a',2.5));const c=child(f,'b',7);
 const r=hook(f,{...c.payload,tool_use_id:'toolu_s',tool_input:{command:'codex exec "Build U"'}});
 const [o]=launches(f);assert.equal(o.source_record_id,'codex-launch:s:toolu_s');assert.equal(o.agentId,'b');assert.equal(o.item_id,`${R}/task-U`);
 assert.equal(denied(r),true,'the subagent works on T, now above its guard threshold');
});
test('a launch naming a task with no USD range records dispatched on that task and denies nothing',()=>{
 const f=fixture();delete f.run.items.find(i=>i.ref==='U').estimate;saveRun(f.repo,f.run);
 // H (hours) and U (no estimate) each have a finished subagent dispatch and have landed, so both are calibration samples.
 for(const [aid,ref] of [['a','H'],['b','U']]) stop(f,child(f,aid,100,ref));
 for(const ref of ['H','U']) appendObservation(f.repo,makeObservation({host:'cli',plan:R,item_id:`${R}/task-${ref}`,ref,level:'task',event:'done',source:'cli',source_record_id:`done-${ref}`,transition_id:`${R}/task-${ref}/done`,at:'2026-11-20T11:30:00Z'},{now:NOW}),{now:NOW});
 const view=()=>{const doc=assemble(f.repo,{now:NOW});return doc.plans[0].items.filter(i=>['H','U'].includes(i.ref)).map(i=>[i.ref,i.cost_usd,i.cost_gaps]).sort();};
 const before=view(),samples=collect(f.repo,{now:NOW});
 assert.deepEqual(before,[['H',100,[]],['U',100,[]]]);assert.deepEqual(samples.samples.map(s=>s.ref).sort(),['H','U']);
 for(const [ref,id] of [['H','toolu_h'],['U','toolu_u']]) assert.deepEqual(hook(f,launch(f,`codex exec "Build ${ref}"`,id)),{},ref);
 assert.deepEqual(launches(f).map(o=>[o.source_record_id,o.item_id,o.level]).sort(),[['codex-launch:s:toolu_h',`${R}/task-H`,'task'],['codex-launch:s:toolu_u',`${R}/task-U`,'task']]);
 assert.equal(budgets(f).length,0,'no budget check, no crossing');
 assert.deepEqual(view(),before,'no dispatch-not-ended gap, cost unchanged');
 assert.deepEqual(collect(f.repo,{now:NOW}),samples,'calibration unchanged');
});

test('the launch detector: shapes it takes, with the folders after expansion, and lines that only mention codex exec',()=>{
 const dirs=c=>codexLaunch(c)?.dirs,S='/tmp/x/scratchpad';
 assert.deepEqual(dirs(`S=${S}; T=/p/.worktrees/t2; cd $T && (codex exec -m m -C $T --json -o $S/a.md "Follow $S/b.md" < /dev/null > $S/c.jsonl 2>&1; echo $? > $S/d.exit)`),['/p/.worktrees/t2','/p/.worktrees/t2']);
 assert.deepEqual(dirs(`S=${S}; T=/p/.worktrees/t3; cd $T && git status --short; codex exec -m m -C $T --json "Follow $S/b.md" < /dev/null > $S/c.jsonl 2>&1`),['/p/.worktrees/t3','/p/.worktrees/t3']);
 assert.deepEqual(dirs('cd /p/.worktrees/t3 && git branch --show-current && codex exec -m m "Build T"'),['/p/.worktrees/t3']);
 assert.deepEqual(dirs('cd /p && X=1 && codex exec -m m "Build T"'),['/p']);
 assert.deepEqual(dirs('codex exec -C $UNSET_VAR "Build T"'),[null]);
 assert.deepEqual(dirs('T=/a; (codex exec -C $T)'),['/a']);
 assert.deepEqual(dirs('T=/a; (cd /b; codex exec -C $T)'),['/b','/a']);
 assert.equal(launchCwd({cwd:'/base',tool_input:{command:'codex exec -C $UNSET_VAR "Build T"'}}),null);
 assert.equal(launchCwd({cwd:'/base',tool_input:{command:'T=/abs/wt; codex exec -C ${T} "Build T"'}}),'/abs/wt');
 for(const c of ['echo codex exec',"grep 'codex exec' f",'echo "a; codex exec b"']) assert.equal(codexLaunch(c),null,c);
});
test('the launch folder: $PWD is the folder at that point of the command (the shape coach launches Codex with)',()=>{
 const cwd=c=>launchCwd({cwd:'/base',tool_input:{command:c}});
 assert.equal(cwd('cd /p/.worktrees/t12 && codex exec -m m -C "$PWD" --json "Follow b.md" < /dev/null'),'/p/.worktrees/t12');
 assert.equal(cwd('codex exec -C ${PWD} "Build T"'),'/base');
 assert.equal(cwd('cd /p && codex exec -C "$PWD/.worktrees/t3" "Build T"'),'/p/.worktrees/t3');
 assert.equal(cwd('PWD=/abs/wt; codex exec -C $PWD "Build T"'),'/abs/wt');
 assert.equal(launchCwd({tool_input:{command:'codex exec -C "$PWD" "Build T"'}}),null,'no session folder: still unknown');
 assert.equal(cwd('codex exec -C "$PWD/$UNSET_VAR" "Build T"'),null,'another unknown variable keeps it unknown');
});
test('the launch detector follows shell structure: heredoc text, the next command\'s flags and a cd on an earlier line',()=>{
 const cwd=c=>launchCwd({cwd:'/base',tool_input:{command:c}});
 assert.equal(codexLaunch("cat > brief.md <<'EOF'\ncodex exec \"Build T\"\nEOF\necho done"),null,'heredoc text is not a launch');
 assert.equal(codexLaunch('cat <<-EOF > b.md\n\tcodex exec x\n\tEOF'),null);
 assert.deepEqual(codexLaunch("cat > b.md <<'EOF'\ncd /nowhere\nEOF\ncodex exec -C /p/wt x")?.dirs,['/p/wt'],'a launch after a heredoc still counts, without its text');
 assert.equal(cwd('codex exec "Build T"; git -C /other status'),'/base','flags of the next command are not the launch\'s');
 assert.equal(cwd('codex exec "Build T" | tee -C /other'),'/base');
 assert.equal(cwd('cd /p/.worktrees/t4\ncodex exec "Build T"'),'/p/.worktrees/t4','a cd on an earlier line applies');
 assert.equal(cwd('(cd /elsewhere; make)\ncodex exec "Build T"'),'/base','a cd inside a closed subshell does not');
 assert.equal(cwd('cd /other | cat\ncodex exec "Build T"'),'/base','nor a cd in a pipeline');
 assert.equal(cwd('echo x | cd /other; codex exec "Build T"'),'/base');
 assert.equal(codexLaunch("cat <<'123'\ncodex exec x\n123"),null,'any word is a heredoc delimiter');
 assert.equal(codexLaunch('cat <<END.md\ncodex exec x\nEND.md'),null);
 assert.deepEqual(codexLaunch('cat <<E"OF"\nplain text\nEOF\ncodex exec -C /p/wt x')?.dirs,['/p/wt'],'quote removal applies to the delimiter');
 assert.equal(cwd('echo x |\ncd /other; codex exec "Build T"'),'/base','a pipeline continues past a line break');
});
test('a launch from a folder inside the .agents/telemetry submodule records in the project ledger, and nothing under .git/modules',{skip:process.platform==='win32'},()=>{
 const f=fixture(),env={...process.env,GIT_AUTHOR_NAME:'t',GIT_AUTHOR_EMAIL:'t@x',GIT_COMMITTER_NAME:'t',GIT_COMMITTER_EMAIL:'t@x'};
 const git=(cwd,...a)=>execFileSync('git',['-C',cwd,...a],{env,stdio:['ignore','pipe','pipe']});
 const sub=mkdtempSync(join(tmpdir(),'dm-budget-sub-'));git(sub,'init','-q','-b','main');mkdirSync(join(sub,'experiments','x'),{recursive:true});writeFileSync(join(sub,'experiments','x','f'),'1');git(sub,'add','.');git(sub,'commit','-q','-m','s');
 git(f.repo,'init','-q','-b','main');writeFileSync(join(f.repo,'.gitignore'),'.agents/telemetry/delivery\n');git(f.repo,'add','.gitignore');git(f.repo,'commit','-q','-m','i');
 rmSync(join(f.repo,'.agents','telemetry','experiments'),{recursive:true,force:true});
 // The ledger lives in the submodule's folder: move it aside, add the submodule, and put it back.
 const keep=mkdtempSync(join(tmpdir(),'dm-budget-keep-'));execFileSync('cp',['-R',join(f.repo,'.agents','telemetry','delivery'),join(keep,'delivery')]);rmSync(join(f.repo,'.agents','telemetry'),{recursive:true});
 git(f.repo,'-c','protocol.file.allow=always','submodule','add','-q',sub,'.agents/telemetry');
 execFileSync('cp',['-R',join(keep,'delivery'),join(f.repo,'.agents','telemetry','delivery')]);
 const cwd=join(f.repo,'.agents','telemetry','experiments','x');
 assert.deepEqual(hook(f,{...launch(f,'codex exec -m m "Build T"','toolu_sm'),cwd}),{});
 assert.deepEqual(launches(f).map(o=>o.source_record_id),['codex-launch:s:toolu_sm']);
 assert.equal(launches(f)[0].meta.launch.cwd,'.agents/telemetry/experiments/x');
 assert.equal(existsSync(join(f.repo,'.git','modules','.agents','telemetry','.agents')),false,'no stray ledger under .git/modules');
});
test('T=/abs/wt; codex exec -C $T records the place of /abs/wt, not a $T path; an unknown $VAR folder records null',()=>{
 const f=fixture(),wt=join(f.repo,'.worktrees','wt');mkdirSync(wt,{recursive:true});
 assert.deepEqual(hook(f,launch(f,`T=${wt}; codex exec -C $T "Build T"`,'toolu_v1')),{});
 assert.deepEqual(hook(f,launch(f,'codex exec -C $UNSET_VAR "Build U"','toolu_v2')),{});
 assert.deepEqual(hook(f,launch(f,`T=${wt}; cd $T && (codex exec "Build U"; echo $?)`,'toolu_v3')),{});
 const byId=new Map(launches(f).map(o=>[o.source_record_id,o.meta.launch.cwd]));
 assert.equal(byId.get('codex-launch:s:toolu_v1'),'.worktrees/wt');assert.equal(byId.get('codex-launch:s:toolu_v2'),null);assert.equal(byId.get('codex-launch:s:toolu_v3'),'.worktrees/wt');
});

// ---- plan link: a top-level dispatch or Codex launch from a session linked to no open plan (profile planLink) ----
const setMode = (f, mode) => writeFileSync(join(f.d, 'profile.json'), JSON.stringify({ planLink: mode }));
const gitRepo = (repo, branch) => { for (const a of [['init', '-q', '-b', branch], ['config', 'user.email', 't@x'], ['config', 'user.name', 'Tester'], ['commit', '-q', '--allow-empty', '-m', 'root']]) execFileSync('git', a, { cwd: repo, stdio: 'ignore' }); };
/** Session `s` is bound; `u` has no binding; `b` has none either, but its folder is on a branch that is task T's alias. */
function linkFixture(mode) {
  const f = fixture(); f.run.items.find((i) => i.ref === 'T').branch = 'feat/t'; saveRun(f.repo, f.run);
  gitRepo(f.repo, 'feat/t'); if (mode) setMode(f, mode); return f;
}
const dispatchOf = (session, extra = {}) => ({ ...pre(), session_id: session, ...extra });
const context = (r) => r.hookSpecificOutput?.additionalContext;
const diagnostics = (f) => readdirSync(f.d).filter((n) => n.startsWith('diagnostics-')).flatMap((n) => readFileSync(join(f.d, n), 'utf8').trim().split('\n').map(JSON.parse));
const cliMain = (f, argv, env = {}) => { let stdout = '', stderr = ''; return main(argv, { repo: f.repo, now: NOW, stdout: { write: (s) => { stdout += s; } }, stderr: { write: (s) => { stderr += s; } }, env: { DELIVERY_NO_SYNC: '1', ...env } }).then((code) => ({ code, stdout, stderr })); };

for (const [mode, linked, unlinked] of [['off', 'allowed', 'allowed'], ['warn', 'allowed', 'warned'], ['require', 'allowed', 'refused']]) {
  test(`planLink ${mode}: bound session ${linked}; unbound ${unlinked}; branch that maps to one task is linked (and binds)`, () => {
    const f = linkFixture(mode);
    assert.deepEqual(hook(f, dispatchOf('s')), {});
    const r = hook(f, dispatchOf('u'));
    if (unlinked === 'allowed') assert.deepEqual(r, {});
    if (unlinked === 'warned') { assert.equal(denied(r), false); assert.match(context(r), /linked to no open delivery plan/); assert.equal(context(r).includes('\n'), false, 'one line'); }
    if (unlinked === 'refused') { assert.equal(denied(r), true); assert.match(r.hookSpecificOutput.permissionDecisionReason, /may not start agents/); }
    // The branch rule is bindByBranch's: the call is linked, whatever the mode, even with no session file yet.
    const viaBranch = { ...dispatchOf('b'), cwd: f.repo };
    assert.deepEqual(hook(f, viaBranch), {}); assert.equal(JSON.parse(readFileSync(sessionPath(f.repo, 'claude', 'b'), 'utf8')).plan, R);
  });
}
test('effort: an Agent call refused by the plan link leaves no effort note; an allowed one leaves one', () => {
  const f = linkFixture('require'), notes = () => readdirSync(f.d).filter((n) => n.startsWith('.pending-effort-')).length;
  const call = (session, id) => dispatchOf(session, { tool_use_id: id, tool_input: { ...pre().tool_input, effort: 'high' } });
  assert.equal(denied(hook(f, call('u', 'toolu_denied'))), true); assert.equal(notes(), 0);
  assert.deepEqual(hook(f, call('s', 'toolu_allowed')), {}); assert.equal(notes(), 1);
});
test('launchStage: only the Codex prompt names the stage; a prompt not on the command line is unknown', () => {
  assert.equal(launchStage('cd review && codex exec "Build T1"'), 'build', 'a folder named review is not the request');
  assert.equal(launchStage('codex exec -m gpt-6.3-astra -C review "Review T1, then report"'), 'review');
  assert.equal(launchStage('codex exec --model review --sandbox read-only "fix round 2 for T1"'), 'fix', 'an option value is not the prompt');
  assert.equal(launchStage("codex exec - <<'EOF'\nReview T1\nEOF"), 'unknown');
  assert.equal(launchStage('cat brief.md | codex exec -m x'), 'unknown');
  assert.equal(launchStage('codex exec > review.log 2>&1 "Build T1"'), 'build', 'a redirect target is not the prompt');
  assert.equal(launchStage('codex exec "tidy the docs"'), 'other');
  assert.equal(launchStage('codex exec resume --last "Review T1"'), 'review', 'resume and --last are not the prompt');
  assert.equal(launchStage('codex exec resume 01a2-b3c4 "fix round 1 for T1"'), 'fix', 'nor is the session id');
  assert.equal(launchStage('codex exec resume --last'), 'unknown');
});
test('planLink: with no profile the default is warn; the default is one constant and the template carries it', () => {
  const f = linkFixture(); assert.equal(PLAN_LINK_DEFAULT, 'warn');
  assert.match(context(hook(f, dispatchOf('u'))), /linked to no open delivery plan/);
  assert.equal(JSON.parse(readFileSync(new URL('../templates/profile.template.json', import.meta.url), 'utf8')).planLink, PLAN_LINK_DEFAULT);
});
test('planLink: the warning and the refusal list the open plans and name the link command; the refusal names the escape', () => {
  const f = linkFixture('require');
  const second = { ...f.run, run: 'budget/r2', run_id: 'r2', items: f.run.items.map((i) => ({ ...i, item_id: i.item_id.replace(R, 'budget/r2'), branch: undefined })) }; saveRun(f.repo, second);
  const refused = hook(f, dispatchOf('u')).hookSpecificOutput.permissionDecisionReason;
  for (const want of ['budget/r1', 'budget/r2', 'delivery.mjs session set <campaign>/<run>', 'session set --none --reason "<why>"']) assert.ok(refused.includes(want), `${want}\n${refused}`);
  setMode(f, 'warn'); const warned = context(hook(f, dispatchOf('u')));
  for (const want of ['budget/r1', 'budget/r2', 'delivery.mjs session set <campaign>/<run>']) assert.ok(warned.includes(want), warned);
});
test('planLink: a project with no open plan is left alone in every mode', () => {
  for (const mode of ['off', 'warn', 'require']) {
    const f = linkFixture(mode); f.run.status = 'closed'; f.run.updated_at = '2026-11-19T00:00:00Z'; saveRun(f.repo, f.run);
    assert.deepEqual(hook(f, dispatchOf('u')), {}, mode);
  }
});
test('planLink: a subagent\'s own tool call is never checked, in every mode', () => {
  for (const mode of ['off', 'warn', 'require']) {
    const f = linkFixture(mode);
    assert.deepEqual(hook(f, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'echo hi' }, session_id: 'u', agent_id: 'a1', agent_type: 'js-dev', cwd: f.repo }), {}, mode);
  }
});
test('planLink: a Codex launch through Bash is checked like a dispatch, and a plain Bash call is not', () => {
  for (const [mode, expect] of [['off', 'allowed'], ['warn', 'warned'], ['require', 'refused']]) {
    const f = linkFixture(mode), bash = (command) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'toolu_1', tool_input: { command }, session_id: 'u', cwd: f.repo });
    execFileSync('git', ['checkout', '-q', '-b', 'scratch'], { cwd: f.repo }); // a branch that maps to no task
    const r = hook(f, bash('codex exec "Build T"'));
    assert.equal(expect === 'refused' ? denied(r) : Boolean(context(r)), expect !== 'allowed', mode);
    assert.deepEqual(hook(f, bash('echo hi')), {}, 'not a launch');
    assert.deepEqual(hook(f, { ...bash('codex exec "Build T"'), session_id: 's' }), {}, 'a bound session');
  }
});
test('planLink escape: `session set --none --reason` is recorded and ends the warning and the refusal; it needs a reason, a session and no plan', async () => {
  const f = linkFixture('require');
  assert.equal(denied(hook(f, dispatchOf('u'))), true);
  for (const argv of [['session', 'set', '--none'], ['session', 'set', '--none', '--reason', '  '], ['session', 'set', '--none', '--reason', 'why', '--plan', R]]) assert.equal((await cliMain(f, argv, { CLAUDE_CODE_SESSION_ID: 'u' })).code, 2, argv.join(' '));
  assert.equal((await cliMain(f, ['session', 'set', '--none', '--reason', 'one-off audit']).then((r) => r.code)), 2, 'no session to bind');
  const r = await cliMain(f, ['session', 'set', '--none', '--reason', 'one-off audit'], { CLAUDE_CODE_SESSION_ID: 'u' });
  assert.equal(r.code, 0, r.stderr); assert.match(r.stdout, /SESSION claude:u -> none \(one-off audit\)/);
  const file = JSON.parse(readFileSync(sessionPath(f.repo, 'claude', 'u'), 'utf8'));
  assert.equal(file.bound_by, 'none'); assert.equal(file.reason, 'one-off audit'); assert.equal(file.plan, null);
  const history = readdirSync(f.d).filter((n) => n.startsWith('history-')).flatMap((n) => readFileSync(join(f.d, n), 'utf8').trim().split('\n')).join('\n');
  assert.match(history, /one-off audit/, 'the reason is in the write history');
  assert.deepEqual(hook(f, dispatchOf('u')), {});
  setMode(f, 'warn'); assert.deepEqual(hook(f, dispatchOf('u')), {});
  assert.equal(denied(hook(f, dispatchOf('other'))), false); assert.ok(context(hook(f, dispatchOf('other'))), 'another session is still warned');
  // Doctor says so, and does not call the binding missing.
  const lines = doctorReport(f.repo, '.claude/skills/delivery-monitor').lines;
  assert.ok(lines.includes('session: claude:u -> none (dispatches outside any plan on purpose: one-off audit)'), lines.join('\n'));
  assert.ok(lines.includes('plan link: warn (default unless the profile sets planLink)') || lines.includes('plan link: warn'), lines.join('\n'));
});
test('planLink: unreadable evidence never refuses; it writes one plan-link-unavailable diagnostic per session', () => {
  for (const broken of ['profile', 'value', 'session']) {
    const f = linkFixture('require');
    if (broken === 'profile') writeFileSync(join(f.d, 'profile.json'), '{broken');
    if (broken === 'value') setMode(f, 'sometimes');
    if (broken === 'session') writeFileSync(sessionPath(f.repo, 'claude', 'u'), '{broken');
    for (let i = 0; i < 2; i++) assert.deepEqual(hook(f, dispatchOf('u')), {}, broken);
    assert.equal(diagnostics(f).filter((d) => d.kind === 'plan-link-unavailable').length, 1, broken);
    assert.equal(diagnostics(f).filter((d) => d.kind === 'budget-check-unavailable').length, 0, broken);
  }
});
test('planLink: validateProfile accepts off, warn and require and rejects anything else', async () => {
  const f = linkFixture();
  for (const [value, code] of [['off', 0], ['warn', 0], ['require', 0], ['sometimes', 2], [true, 2], [null, 2]]) {
    const file = join(f.repo, 'p.json'); writeFileSync(file, JSON.stringify({ planLink: value }));
    const r = await cliMain(f, ['profile', 'set', '--from', file]); assert.equal(r.code, code, `${JSON.stringify(value)}: ${r.stderr}`);
    if (code) assert.match(r.stderr, /planLink must be one of "off", "warn", "require"/);
  }
});
