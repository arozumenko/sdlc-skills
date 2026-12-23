import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deliveryDir } from './paths.mjs';
import { knownFactories, planAgents, planFactories, planParticipants, rosterNews, versionFactories } from './plan-agents.mjs';
import { validRoster } from './roster.mjs';

const project = (t) => { const d = realpathSync(mkdtempSync(join(tmpdir(), 'dm-agents-'))); t.after(() => rmSync(d, { recursive: true, force: true })); execFileSync('git', ['init', '-q', '-b', 'main', d]); return d; };
const agents = (root, names, host = '.claude') => { for (const n of names) { const d = join(root, host, 'agents', n); mkdirSync(d, { recursive: true }); writeFileSync(join(d, 'AGENT.md'), n); } };
const lock = (root, roles, factories = []) => { mkdirSync(join(root, '.agents'), { recursive: true }); writeFileSync(join(root, '.agents', 'sdlc-skills.lock.json'), JSON.stringify({ v: 1, factories, roles })); };
const profile = (root, factories) => { mkdirSync(deliveryDir(root), { recursive: true }); writeFileSync(join(deliveryDir(root), 'profile.json'), JSON.stringify({ factories })); };
const from = (factory, version = '1') => ({ factory, version });
/** The check of version 0.3.11, copied: an older monitor may read the same plan. */
const readBy0311 = (run) => (validRoster(run.roster) ? run.roster.agents : null);

test('a factory of the project: its agents take part, and an older monitor still reads the ones it knows', (t) => {
  const repo = project(t); agents(repo, ['js-dev', 'etl-dev', 'analyst']);
  lock(repo, { claude: { 'etl-dev': from('data-team') } }, ['feature-development', 'data-team']);
  assert.ok(knownFactories(repo).includes('data-team')); assert.ok(!knownFactories(repo).includes('ops'));
  const run = planParticipants(repo, ['feature-development', 'data-team']);
  assert.deepEqual(run.added, { factories: ['data-team'], roles: { 'etl-dev': 'data-team' } });
  assert.deepEqual(planFactories(run), ['data-team', 'feature-development']);
  assert.deepEqual([...planAgents(run)].sort(), ['etl-dev', 'js-dev']);
  assert.deepEqual(readBy0311(run), ['js-dev']);
  assert.throws(() => planParticipants(repo, ['ops']), /unknown participating factory/);
});
test('a plan without additions is saved exactly as before', (t) => {
  const repo = project(t); agents(repo, ['js-dev', 'security-lead']);
  assert.deepEqual(Object.keys(planParticipants(repo, ['feature-development'])), ['roster']);
});
test('product-management and security-testing: by the install record, or by the shipped list when there is no record', (t) => {
  const repo = project(t); agents(repo, ['security-lead', 'designer', 'product-owner', 'js-dev']);
  assert.deepEqual(planParticipants(repo, ['security-testing']).added, { factories: [], roles: { 'security-lead': 'security-testing' } });
  assert.deepEqual(readBy0311(planParticipants(repo, ['security-testing'])), []);
  assert.deepEqual(planParticipants(repo, ['product-management']).added.roles, { designer: 'product-management', 'product-owner': 'product-management' });
  lock(repo, { claude: { designer: from('feature-development'), 'product-owner': from('product-management') } });
  assert.deepEqual(planParticipants(repo, ['product-management']).added.roles, { 'product-owner': 'product-management' }, 'the installed designer is another factory\'s');
  lock(repo, { claude: { designer: from('product-management') } });
  assert.deepEqual([...planAgents(planParticipants(repo, ['feature-development']))], ['designer', 'js-dev'], 'a shared role the old rule admits stays admitted');
});
test('the record of another host, a disputed role and an agent with no file do not take part', (t) => {
  const repo = project(t); agents(repo, ['reviewer', 'builder']); agents(repo, ['reviewer', 'cursor-only'], '.cursor');
  lock(repo, { cursor: { reviewer: from('a'), 'cursor-only': from('a') }, claude: { reviewer: from('b'), builder: from('a') } });
  profile(repo, [{ name: 'c', owner: 'T', roles: ['builder', 'ghost'] }]);
  const a = planParticipants(repo, ['a']);
  assert.deepEqual(a.added, { factories: ['a'], roles: {} });
  assert.deepEqual(rosterNews(repo)(a).disputed, [{ role: 'builder', claims: ['a', 'c'] }]);
  assert.deepEqual(planParticipants(repo, ['b']).added.roles, { reviewer: 'b' });
  assert.deepEqual(planParticipants(repo, ['c']).added.roles, {});
});
test('an install that only the worktree has counts when the plan is registered from there', (t) => {
  const repo = project(t); execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-q', '--allow-empty', '-m', 'x']);
  const tree = join(repo, 'wt'); execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', tree]);
  agents(tree, ['etl-dev']); lock(tree, { claude: { 'etl-dev': from('data-team') } });
  assert.deepEqual(planParticipants(repo, ['data-team'], { checkout: tree }).added.roles, { 'etl-dev': 'data-team' });
  assert.throws(() => planParticipants(repo, ['data-team']), /unknown participating factory/);
});
test('an unreadable install record gives no agent a factory of the project', (t) => {
  const repo = project(t); agents(repo, ['etl-dev', 'js-dev']); profile(repo, [{ name: 'data-team', owner: 'T', roles: ['etl-dev'] }]);
  writeFileSync(join(repo, '.agents', 'sdlc-skills.lock.json'), '<<<<');
  const run = planParticipants(repo, ['feature-development', 'data-team']);
  assert.deepEqual(run.added, { factories: ['data-team'], roles: {} }); assert.deepEqual([...planAgents(run)], ['js-dev']);
});
test('what is saved decides: a later install changes nothing, damage is left out, the old rule still judges the roster', (t) => {
  const repo = project(t); agents(repo, ['js-dev', 'etl-dev']); profile(repo, [{ name: 'data-team', owner: 'T', roles: ['etl-dev'] }]);
  const run = planParticipants(repo, ['feature-development', 'data-team']); rmSync(join(repo, '.claude'), { recursive: true }); profile(repo, []);
  assert.deepEqual([...planAgents(run)].sort(), ['etl-dev', 'js-dev']);
  for (const added of ['x', [], null, { factories: 'data-team', roles: {} }, { factories: [], roles: { 'etl-dev': 'data-team' } }, { factories: ['data-team'], roles: { 'etl-dev': 'ops' } }, { factories: [''], roles: {} }, { factories: ['data-team'], roles: { '': 'data-team' } }]) {
    assert.deepEqual([...planAgents({ ...run, added })], ['js-dev'], JSON.stringify(added)); if (added != null) assert.equal(rosterNews(repo)({ ...run, added }).damaged, true, JSON.stringify(added));
  }
  assert.equal(planAgents({ ...run, roster: { ...run.roster, map_sha256: 'x' } }), null);
  const own = planParticipants(repo, ['feature-development']); assert.deepEqual([...planAgents(own)], []);
});
test('a plan of only a project factory is valid here; an empty roster without one is not', (t) => {
  const repo = project(t); agents(repo, ['etl-dev']); profile(repo, [{ name: 'data-team', owner: 'T', roles: ['etl-dev'] }]);
  const run = planParticipants(repo, ['data-team']); assert.deepEqual([...planAgents(run)], ['etl-dev']); assert.equal(readBy0311(run), null);
  assert.equal(planAgents({ roster: run.roster }), null);
});
test('news: agents installed since, and a project factory an older monitor dropped; not one left out on purpose', (t) => {
  const repo = project(t); profile(repo, [{ name: 'data-team', owner: 'T', roles: ['etl-dev'] }]); agents(repo, ['js-dev']);
  const v1 = planParticipants(repo, ['feature-development', 'data-team']), e1 = versionFactories(v1, []); assert.deepEqual(e1, { added_factories: ['data-team'] });
  const run = { ...v1, versions: [e1] }; assert.deepEqual(rosterNews(repo)(run), { agents: [], factories: [], disputed: [], without: ['data-team'], damaged: false });
  agents(repo, ['etl-dev', 'tech-lead']); assert.deepEqual(rosterNews(repo)(run).agents, ['etl-dev', 'tech-lead']);
  // 0.3.11 registers the next version, with manual-qa in place of feature-development.
  agents(repo, ['qa-auditor']); const old = { roster: planParticipants(repo, ['manual-qa']).roster, versions: [e1, {}] };
  assert.deepEqual(rosterNews(repo)(old), { agents: ['etl-dev'], factories: ['data-team'], disputed: [], without: [], damaged: false });
  assert.deepEqual(planFactories(old, { recover: true }), ['data-team', 'manual-qa']);
  const left = planParticipants(repo, ['feature-development']), e3 = versionFactories(left, run.versions); assert.deepEqual(e3, { added_factories: [] });
  assert.deepEqual(rosterNews(repo)({ ...left, versions: [e1, e3] }).factories, []);
  assert.deepEqual(versionFactories(left, [{}]), {}, 'a plan that never had one is saved exactly as before');
});
test('an agent a plan of shipped factories loses to a dispute is named; a dispute between others is not', (t) => {
  const repo = project(t); agents(repo, ['js-dev', 'builder']); lock(repo, { claude: { builder: from('feature-development') } });
  const run = planParticipants(repo, ['feature-development']); assert.ok(planAgents(run).has('builder'));
  profile(repo, [{ name: 'ops', owner: 'T', roles: ['builder'] }]);
  const after = planParticipants(repo, ['feature-development']); assert.ok(!planAgents(after).has('builder'));
  for (const r of [run, after]) assert.deepEqual(rosterNews(repo)(r).disputed, [{ role: 'builder', claims: ['feature-development', 'ops'] }]);
  assert.deepEqual(rosterNews(repo)(planParticipants(repo, ['manual-qa'])).disputed, []);
});
test('a plan of only a project factory whose `added` is lost or damaged is repaired from its versions', (t) => {
  const repo = project(t); agents(repo, ['etl-dev']); profile(repo, [{ name: 'data-team', owner: 'T', roles: ['etl-dev'] }]);
  const run = planParticipants(repo, ['data-team']), versions = [versionFactories(run, [])];
  for (const added of [undefined, 'x']) { const broken = { roster: run.roster, added, versions }; assert.equal(planAgents(broken), null); assert.deepEqual(planFactories(broken, { recover: true }), ['data-team']); }
  const turned = Object.fromEntries(Object.entries(run.roster).reverse()); assert.ok(planAgents({ ...run, roster: turned }), 'the order of the fields does not matter');
});
test('an unreadable install record is said to be the trouble, not a missing agent', (t) => {
  const repo = project(t); agents(repo, ['security-lead', 'js-dev']); mkdirSync(join(repo, '.agents')); writeFileSync(join(repo, '.agents', 'sdlc-skills.lock.json'), '<<<<');
  const news = (...f) => rosterNews(repo)(planParticipants(repo, f));
  assert.deepEqual([news('security-testing').disputed, news('security-testing').without], [[{ role: 'security-lead', claims: [] }], []]);
  assert.deepEqual([news('feature-development').disputed, news('manual-qa').without], [[], ['manual-qa']]);
});
test('a factory whose only agent the roster already admits for another one is not called empty', (t) => {
  const repo = project(t); agents(repo, ['designer', 'js-dev']); lock(repo, { claude: { designer: from('product-management') } });
  profile(repo, [{ name: 'data-team', owner: 'T', roles: ['js-dev'] }]);
  const run = planParticipants(repo, ['feature-development', 'product-management', 'data-team', 'security-testing']);
  assert.deepEqual(run.roster.agents, ['designer', 'js-dev']); assert.deepEqual(rosterNews(repo)(run).without, ['security-testing']);
});
