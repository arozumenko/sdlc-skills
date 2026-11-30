import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeObservation, appendObservation } from './events.mjs';
import { deliveryDir } from './paths.mjs';
import { snapshotFromTranscript, ingestDispatch, tombstone, isOrchestratorOrExternalKey } from './dispatches.mjs';
const module = await import('./spend.mjs').catch(() => ({}));
const report = (...args) => { assert.equal(typeof module.spendReport, 'function', 'spendReport implemented'); return module.spendReport(...args); };
const T = '2026-11-01T00:00:00.000Z';
const repo = () => { const r = mkdtempSync(join(tmpdir(), 'dm-spend-')); mkdirSync(deliveryDir(r), {recursive:true}); writeFileSync(join(deliveryDir(r),'prices.json'), JSON.stringify({models:{m:{input:1,output:2,cache_write:3,cache_read:0.1}}})); return r; };
const usage = (n) => ({m:{input:n*1e6,output:0,cache_write:0,cache_write_1h:0,cache_read:0}});
function allocation(r,{id='a',item='t1',n=2,event='dispatch_ended',revision=0,status='active',at=T}={}) { const o=makeObservation({host:'claude',plan:'c/r',item_id:item,ref:item,level:item?'task':null,event,transition_id:`${item}/${event}/a`,source:'hook',source_record_id:`claude:s:${id}`,at,revision,status,meta:{...(item?{}:{unattributed:true}),agent:{split:2,...(n===null?{}:{usage:usage(n)})}}}); appendObservation(r,o); return o; }
function snapshot(r,n=1,id='a',extra={}) { const p={firstTs:T,lastRecordAt:T,records:2,complete:true,last_uuid:'u',messages:{x:{model:'m',...usage(n).m}},anon:{records:0,usage:{}},...extra}; ingestDispatch(r,snapshotFromTranscript(p,{repo:r,session:'s',agent_id:id})); }

test('legacy bridge: split and duplicate item allocations count once, inconsistent usage flagged',()=>{const r=repo(); allocation(r); allocation(r,{item:'t2'}); assert.equal(report(r).total_usd,2); allocation(r,{item:'t3',n:3}); const d=report(r); assert.equal(d.total_usd,3); assert.equal(d.legacy_inconsistent,1);});
test('legacy bridge: revisions resolve, end-only retraction withdraws allocation, start remains coverage only',()=>{const r=repo(); allocation(r,{event:'dispatched'}); allocation(r); allocation(r,{n:4,revision:1}); assert.equal(report(r).total_usd,4); allocation(r,{n:4,revision:2,status:'retracted'}); const d=report(r); assert.equal(d.total_usd,0); assert.equal(d.legacy_start_only,1);});
for(const [store,legacy] of [[1,2],[3,2]]) test(`legacy bridge: max store=${store} legacy=${legacy} with discrepancy`,()=>{const r=repo();snapshot(r,store);allocation(r,{n:legacy});const d=report(r);assert.equal(d.total_usd,Math.max(store,legacy));assert.deepEqual(d.discrepancy,{count:1,usd:1});});
test('legacy bridge: unpriced store keeps legacy, missing usage is unpriced',()=>{const r=repo();snapshot(r,1,'a',{messages:{x:{model:'unknown',...usage(1).m}}});allocation(r);allocation(r,{id:'b',n:null});const d=report(r);assert.equal(d.total_usd,2);assert.equal(d.unpriced,2);});
test('spend: classes sum, partial prices, unknown starts, zero plans, null zero share and flag',()=>{const r=repo(); assert.equal(report(r).unattributed_share,null);snapshot(r,1);allocation(r,{id:'b',item:null,n:2});allocation(r,{id:'c',n:3});snapshot(r,4,'d',{firstTs:null});snapshot(r,1,'e',{messages:{x:{model:'m',...usage(1).m},y:{model:'missing',...usage(1).m}}});const d=report(r);assert.equal(d.total_usd,11);assert.equal(Object.values(d.by_class).reduce((n,c)=>n+c.usd,0),11);assert.equal(d.by_class.item.usd,3);assert.equal(d.unknown_start,3);assert.equal(d.unpriced,1);assert.equal(d.flag,true);assert.ok(d.inputs.every(f=>/^[a-f0-9]{64}$/.test(f.sha256)));});
test('spend: cohort uses earliest resolved legacy start before snapshot with half-open boundaries',()=>{const r=repo();snapshot(r,3);allocation(r,{event:'dispatched',at:'2026-10-01T00:00:00.000Z'});assert.equal(report(r,{since:T}).total_usd,0);assert.equal(report(r,{until:T}).total_usd,3);assert.equal(report(r,{since:'2026-10-01',until:T}).total_usd,3);});
test('spend: tombstone removes both store and legacy totals forever',()=>{const r=repo();snapshot(r);allocation(r);tombstone(r,'claude:s:a','mistake');assert.equal(report(r).total_usd,0);});
test('spend: anonymous estimate apart from exact, model and evidence conflicts counted',()=>{const r=repo();snapshot(r,1,'a',{anon:{records:1,usage:usage(2)}});const d=report(r);assert.equal(d.total_usd,3);assert.equal(d.exact_usd,1);assert.equal(d.estimated_usd,2);assert.equal(d.identity_uncertain,1);});
test('spend: observation conflicts shown and quarantined',()=>{const r=repo();const o=allocation(r);appendFileSync(join(deliveryDir(r),'events-conflict.jsonl'),JSON.stringify({...o,at:'2026-11-02T00:00:00.000Z'})+'\n');assert.equal(report(r).observation_conflicts,1);assert.equal(report(r).total_usd,0);});
test('spend: anonymous estimate remains visible when legacy wins',()=>{const r=repo();snapshot(r,1,'a',{anon:{records:1,usage:usage(2)}});allocation(r,{n:4});const d=report(r);assert.equal(d.total_usd,4);assert.equal(d.estimated_usd,2);assert.equal(d.exact_usd,2);});
test('legacy: malformed usage stays unpriced and missing allocation usage makes legacy unknown',()=>{const r=repo();allocation(r,{item:'one',n:3});allocation(r,{item:'two',n:null});assert.equal(report(r).unpriced,1);assert.equal(report(r).total_usd,0);const resolved={active:[{source:'hook',source_record_id:'claude:s:a',event:'dispatch_ended',meta:{agent:{usage:{m:[]}}}}]};assert.equal(module.legacyBridge(resolved,{}).get('claude:s:a').unpriced,true);});
test('spend: unreadable price override reports unpriced without throwing',()=>{const r=repo();snapshot(r);const path=join(deliveryDir(r),'prices.json'); rmSync(path);mkdirSync(path);const d=report(r);assert.equal(d.unpriced,1);assert.match(d.prices_problem,/unreadable/);});
test('legacy bridge: withdrawing allocation retains captured spend as not-in-ledger',()=>{const r=repo();snapshot(r,2);allocation(r);allocation(r,{revision:1,status:'retracted'});const d=report(r);assert.deepEqual(d.by_class['not-in-ledger'],{usd:2,count:1});assert.equal(d.by_class.item.count,0);});
test('spend: partially priced legacy retains priced amount and marks unknown models',()=>{const r=repo();const o=allocation(r);const a={...o,revision:1,meta:{agent:{usage:{...usage(2),missing:{input:100}}}}};appendObservation(r,a);const d=report(r);assert.equal(d.total_usd,2);assert.equal(d.unpriced,1);});
test('spend: strict discrepancy boundary, zero costs, and exactly ten percent share',()=>{const r=repo();snapshot(r,0.99);allocation(r,{n:1});assert.equal(report(r).discrepancy.count,0);snapshot(r,0,'z');allocation(r,{id:'z',n:0});assert.equal(report(r).discrepancy.count,0);const s=repo();snapshot(s,1);allocation(s,{id:'allocated',n:9});const d=report(s);assert.equal(d.unattributed_share,0.1);assert.equal(d.flag,false);});
test('spend: reports model and scalar conflict counts',()=>{const r=repo();snapshot(r,1,'a',{branch:'first'});snapshot(r,1,'a',{branch:'other',records:3,messages:{x:{model:'claude-sonnet-5-5',...usage(1).m}}});const d=report(r);assert.equal(d.model_conflict,1);assert.equal(d.evidence_conflict,1);});
test('spend: legacy allocation without usage does not flag a dispatch the store prices in full',()=>{const r=repo();snapshot(r,3);allocation(r,{n:null});let d=report(r);assert.equal(d.total_usd,3);assert.equal(d.unpriced,0);
  // An unknown model on either side still flags it; legacy alone without usage stays unpriced.
  snapshot(r,1,'b',{messages:{x:{model:'unknown',...usage(1).m}}});allocation(r,{id:'b',n:null});allocation(r,{id:'c',n:null});d=report(r);assert.equal(d.unpriced,2);
  const s=repo();snapshot(s,3);const o=allocation(s);appendObservation(s,{...o,revision:1,meta:{agent:{usage:{...usage(2),missing:{input:100}}}}});assert.equal(report(s).unpriced,1);});

test('spend: the report and its text say the total covers subagent dispatches only',()=>{const r=repo();snapshot(r,3);const d=report(r);
  assert.equal(d.scope,'sub-agent dispatches, the orchestrating session and imported Codex runs; a task is charged for its sub-agents only');
  const lines=module.renderSpend(d).split('\n');assert.equal(lines[1],'  total_usd=3.000000 exact_usd=3.000000 estimated_usd=0.000000');
  assert.equal(lines[2],'  scope: sub-agent dispatches, the orchestrating session and imported Codex runs; a task is charged for its sub-agents only');
  assert.match(module.statusSpend(r,{now:Date.parse('2026-11-02T00:00:00Z')}),/^SPEND 7d: total_usd=3\.000000 unattributed_share=1 unpriced=0 FLAG unattributed spend exceeds 10% \(sub-agent dispatches, the orchestrating session and imported Codex runs; a task is charged for its sub-agents only\)\n$/);
  // An archived spend document from before the field renders the same line.
  const old={...d};delete old.scope;assert.equal(module.renderSpend(old),module.renderSpend(d));});

test('spend: main-session spend is in the total but not in the unattributed share or its flag',()=>{const r=repo();snapshot(r,2);allocation(r,{n:2});
  const before=report(r);assert.equal(before.unattributed_share,0);assert.equal(before.flag,false);
  ingestDispatch(r,snapshotFromTranscript({firstTs:T,lastRecordAt:T,records:2,complete:true,last_uuid:'u',messages:{big:{model:'m',...usage(50).m}},anon:{records:0,usage:{}}},{repo:r,session:'s',agent_id:'main.unbound',agent_type:'orchestrator'}));
  const after=report(r);assert.equal(after.total_usd,52);assert.ok(after.keys.some(k=>k.dispatch_key==='claude:s:main.unbound'&&k.usd===50));
  assert.equal(after.unattributed_share,before.unattributed_share);assert.equal(after.flag,false);
  assert.doesNotMatch(module.statusSpend(r,{now:Date.parse('2026-11-02T00:00:00Z')}),/FLAG/);
  // With an unattributed sub-agent as well, the share is the sub-agent-only value.
  snapshot(r,2,'b');assert.equal(report(r).unattributed_share,0.5);
  assert.ok(isOrchestratorOrExternalKey('claude:s:main.0a1b2c3d'));assert.ok(isOrchestratorOrExternalKey('codex:thread:none'));
  assert.ok(!isOrchestratorOrExternalKey('claude:s:agent-main.x'));assert.ok(!isOrchestratorOrExternalKey('claude:s:a'));});
test('spend: main-session spend stays out of every sub-agent attribution measure',async()=>{const {attributeSpend,renderAttribution}=await import('./attribution.mjs');const r=repo();snapshot(r,2);allocation(r,{n:2});snapshot(r,1,'b');
  const before=attributeSpend(r,report(r),{byPlan:true}).attribution;
  ingestDispatch(r,snapshotFromTranscript({firstTs:T,lastRecordAt:T,records:2,complete:true,last_uuid:'u',messages:{big:{model:'m',...usage(50).m}},anon:{records:0,usage:{}}},{repo:r,session:'s',agent_id:'main.unbound',agent_type:'orchestrator'}));
  const doc=attributeSpend(r,report(r),{byPlan:true}),after=doc.attribution;
  assert.equal(doc.total_usd,53,'the main key stays in the spend total');
  for(const f of ['attributed_share','attributed_share_incl_heuristic','by_level','by_evidence','by_plan','project'])assert.deepEqual(after[f],before[f],f);
  assert.deepEqual(after.excluded,{count:1,usd:50});assert.equal(before.excluded,undefined,'no new field when nothing is left out');
  assert.equal(doc.keys.find(k=>k.dispatch_key==='claude:s:main.unbound').attribution.evidence,'orchestrator-or-external');
  assert.match(renderAttribution(doc),/\(of not-in-ledger \$1\.000000; orchestrator and external \$50\.000000 left out\)/);});
