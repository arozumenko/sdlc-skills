import { test } from 'node:test';
import assert from 'node:assert/strict';
import { associate, wordHit, expandRef, namesCampaign } from './associate.mjs';
import { validatePlan } from './plan.mjs';

const R = 'bp/run-1';
const it = (ref, level, extra = {}) => ({ item_id: `${R}/${level}-${ref}`, ref, level, parent_item_id: null, ...extra });
const run = { run: R, branch_prefix: 'bookmark-polish', branch_map: [{ pattern: '-m(?<m>\\d+)-t(?<t>\\d+)$', ref: 'T{m}.{t}' }, { pattern: '-m(?<m>\\d+)(?:-r\\d+)?$', ref: 'M{m}' }], items: [
  it('bp', 'campaign'), it('M1', 'mission'), it('M2', 'mission'), it('T1.4', 'task', { branch: 'feat/bookmark-polish-odd' }), it('T1.5', 'task'), it('T2.1', 'task', { cancelled: true })] };

test('wordHit: whole token, case-insensitive', () => { assert.ok(wordHit('fix task-1', 'TASK-1')); assert.ok(!wordHit('TASK-10', 'TASK-1')); });
test('expandRef: fills named groups, null when a group is missing', () => { assert.equal(expandRef('T{m}.{t}', { m: '1', t: '4' }), 'T1.4'); assert.equal(expandRef('T{m}.{x}', { m: '1' }), null); });

test('associate: (a) exact alias beats title and map', () => {
  const r = associate(run, { head: 'feat/bookmark-polish-odd', title: 'T1.5 something' }); assert.deepEqual(r.items.map((i) => i.ref), ['T1.4']); assert.equal(r.how, 'alias');
});
test('associate: (b) title whole token; ambiguity yields nothing plus a note', () => {
  assert.deepEqual(associate(run, { head: 'feat/bookmark-polish-x', title: 'bp: Land T1.5 now' }).items.map((i) => i.ref), ['T1.5']);
  const amb = associate(run, { head: 'feat/bookmark-polish-x', title: 'bp: T1.4 and T1.5' }); assert.equal(amb.items.length, 0); assert.equal(amb.how, 'ambiguous'); assert.match(amb.note, /ambiguous/);
});
test('associate: (c) branch_map task, mission, and -r2 suffix', () => {
  const t = associate(run, { head: 'feat/bookmark-polish-m1-t4' }); assert.deepEqual(t.items.map((i) => i.ref), ['T1.4']); assert.equal(t.how, 'branch_map');
  assert.deepEqual(associate(run, { head: 'feat/bookmark-polish-m1' }).items.map((i) => i.ref), ['M1']);
  assert.deepEqual(associate(run, { head: 'feat/bookmark-polish-m2-r2' }).items.map((i) => i.ref), ['M2']);
});
test('associate: branch_prefix gates the whole run; cancelled items and unknown refs never match', () => {
  assert.equal(associate(run, { head: 'feat/other-m1-t4' }).items.length, 0);
  assert.equal(associate(run, { head: 'feat/bookmark-polish-m2-t1' }).items.length, 0, 'T2.1 is cancelled');
  assert.equal(associate(run, { head: 'feat/bookmark-polish-m9' }).items.length, 0, 'M9 not in plan');
});
test('associate: levels option restricts candidates', () => { assert.equal(associate(run, { head: 'feat/bookmark-polish-m1', levels: ['task'] }).items.length, 0); });
test('associate: a bad regex in branch_map is skipped, not thrown', () => { assert.equal(associate({ ...run, branch_map: [{ pattern: '(', ref: 'M1' }] }, { head: 'x-m1' }).items.length, 0); });

test('validatePlan: branch_map / branch_prefix shape', () => {
  const base = { campaign_id: 'c', run_id: 'r', version: 1, factory: 'feature-development', observation_start: '2026-01-01T00:00:00Z', source_epoch: { from: '2026-01-01T00:00:00Z', until: null, integration_ref: 'main' }, mission_kind: 'group', campaign: { ref: 'c' }, missions: [] };
  assert.deepEqual(validatePlan({ ...base, branch_prefix: 'x', branch_map: [{ pattern: '-m(?<m>\\d+)$', ref: 'M{m}' }] }), []);
  assert.ok(validatePlan({ ...base, branch_map: 'nope' }).some((e) => /branch_map must be an array/.test(e)));
  assert.ok(validatePlan({ ...base, branch_map: [{ pattern: '(', ref: 'M1' }] }).some((e) => /branch_map\[0\]\.pattern/.test(e)));
  assert.ok(validatePlan({ ...base, branch_map: [{ pattern: 'a' }] }).some((e) => /branch_map\[0\]\.ref/.test(e)));
  assert.ok(validatePlan({ ...base, branch_prefix: 3 }).some((e) => /branch_prefix/.test(e)));
});

test('associate D1: order is alias, branch_map, title; an ambiguous title never beats an unambiguous branch_map hit (PR #331 shape)', () => {
  const rp = { run: 'ra/run-1', branch_map: [{ pattern: '-m(?<m>\\d+)(?:-[a-z][\\w-]*)?$', ref: 'M{m}' }], items: [it('ra', 'campaign'), it('M1', 'mission'), it('M2', 'mission')] };
  const r = associate(rp, { head: 'feat/replay-a-m2-live-tail-source', title: 'M2: live tail source (follows M1)' });
  assert.deepEqual(r.items.map((i) => i.ref), ['M2']); assert.equal(r.how, 'branch_map');
});
test('associate D1: alias beats branch_map; ambiguity falls through; the note says "ambiguous title" only when nothing earlier matched', () => {
  const two = { ...run, items: [...run.items, it('T1.9', 'task', { branch: 'feat/bookmark-polish-m1-t4' })] };
  assert.deepEqual(associate(two, { head: 'feat/bookmark-polish-m1-t4' }).items.map((i) => i.ref), ['T1.9'], 'alias wins over the map');
  const amb = associate({ ...run, branch_map: [] }, { head: 'feat/bookmark-polish-x', title: 'bp: T1.4 and T1.5' }); assert.equal(amb.items.length, 0); assert.match(amb.note, /ambiguous title match/);
  assert.equal(associate({ ...run, branch_map: [] }, { head: 'feat/bookmark-polish-x', title: 'nothing' }).note, null);
});

test('associate D3: branch_prefix may be an array — a head matching ANY entry (case-insensitive) is considered', () => {
  const two = { ...run, branch_prefix: ['demo-app-c6', 'Feature-Deferred'], branch_map: [{ pattern: '-m(?<m>\\d+)(?:-[a-z][\\w-]*)?$', ref: 'M{m}' }] };
  assert.deepEqual(associate(two, { head: 'feat/demo-app-c6-m1' }).items.map((i) => i.ref), ['M1']);
  assert.deepEqual(associate(two, { head: 'feat/feature-deferred-defects-m2' }).items.map((i) => i.ref), ['M2']);
});
test('associate D3: with a prefix set, the repo-wide title step cannot claim an unrelated PR (#476 shape)', () => {
  const pre = { ...run, branch_prefix: ['lm-deferred'], branch_map: [] };
  assert.equal(associate(pre, { head: 'chore/board-replay-a-buffering-carry', title: 'board: bp M1 carry' }).items.length, 0);
  assert.equal(associate({ ...pre, branch_prefix: null }, { head: 'chore/board-replay-a-buffering-carry', title: 'board: bp M1 carry' }).items[0].ref, 'M1', 'no prefix: title is repo-wide');
});
test('validatePlan D3: branch_prefix is a non-empty string or a non-empty array of non-empty strings', () => {
  const base = { campaign_id: 'c', run_id: 'r', version: 1, factory: 'feature-development', observation_start: '2026-01-01T00:00:00Z', source_epoch: { from: '2026-01-01T00:00:00Z', until: null, integration_ref: 'main' }, mission_kind: 'group', campaign: { ref: 'c' }, missions: [] };
  for (const ok of ['x', ['x'], ['x', 'y']]) assert.deepEqual(validatePlan({ ...base, branch_prefix: ok }), [], JSON.stringify(ok));
  for (const bad of ['', [], [''], ['x', 3], 3, {}]) assert.ok(validatePlan({ ...base, branch_prefix: bad }).some((e) => /branch_prefix/.test(e)), JSON.stringify(bad));
});

test('namesCampaign: -, / and ( bound the slug at the start and the end, case-insensitively', () => {
  for (const t of ['bp', 'BP', 'bp-x', 'x-bp', 'feat/bp', 'bp/x', '(bp) x', 'x (bp', 'fix(bp): y']) assert.ok(namesCampaign(t, 'bp', ['bp']), t);
});
test('namesCampaign: a slug inside a longer word is no match', () => {
  for (const t of ['bpx', 'xbp', 'feat/abp-1', 'bp2', '2bp', null]) assert.ok(!namesCampaign(t, 'bp', ['bp']), String(t));
});
test('namesCampaign: a longer known campaign that contains the slug and also matches takes the text', () => {
  const known = ['cart', 'cart-retry-flow'];
  assert.ok(!namesCampaign('fix/cart-retry-flow-m1', 'cart', known));
  assert.ok(namesCampaign('fix/cart-retry-flow-m1', 'cart-retry-flow', known));
  assert.ok(namesCampaign('fix/cart-m1', 'cart', known));
  assert.ok(namesCampaign('fix/cart-retry-flow-m1', 'cart', ['cart']), 'not a known campaign: no override');
});

const open = { ...run, branch_prefix: null, branch_map: [] };
test('associate: a title ref counts when the head or the title names the campaign', () => {
  const h = associate(open, { head: 'feat/bp-misc', title: 'Land T1.5' }); assert.deepEqual(h.items.map((i) => i.ref), ['T1.5']); assert.equal(h.how, 'title');
  assert.deepEqual(associate(open, { head: 'feat/misc', title: 'bp: Land T1.5' }).items.map((i) => i.ref), ['T1.5']);
});
test('associate: a title ref without the campaign is refused with a note', () => {
  const r = associate(open, { head: 'feat/misc', title: 'Land T1.5' });
  assert.deepEqual(r.items, []); assert.equal(r.how, 'no-campaign'); assert.equal(r.note, 'title names T1.5 but not campaign bp');
  assert.equal(associate(open, { head: 'feat/misc', title: 'nothing here' }).note, null, 'no ref in the title: no note');
});
test('associate: alias and branch_map need no campaign; head-only calls are unchanged', () => {
  assert.equal(associate(run, { head: 'feat/bookmark-polish-odd', title: 'no campaign' }).items[0].ref, 'T1.4');
  assert.equal(associate(run, { head: 'feat/bookmark-polish-m1-t4', title: 'T1.5 no campaign' }).items[0].ref, 'T1.4');
  assert.deepEqual(associate(open, { head: 'feat/T1.5' }), { items: [], how: null, note: null }, 'the head alone never reaches the title step');
});
