// The links file: one line per step stop, only ever appended. A later reader puts a step's lines together and settles what two steps both claim.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendLinks, factoryOf, linksOn, readLinks } from './links.mjs';
import { deliveryDir, withLock } from './paths.mjs';
import { ShellRuns } from './shell-runs.mjs';

const tmp = (t) => { const d = mkdtempSync(join(tmpdir(), 'dm-links-')); t.after(() => rmSync(d, { recursive: true, force: true })); mkdirSync(deliveryDir(d), { recursive: true }); return d; };
const NOW = Date.parse('2026-11-02T10:00:00Z'), sha = (c) => c.repeat(40);
const rec = (agent, evidence, o = {}) => ({ step: `claude:s:${agent}`, role: 'js-dev', factory: 'f', factory_version: '1', evidence, ...o });
const commit = (s, kind = 'wrote', how = 'message', o = {}) => ({ t: 'commit', sha: s, kind, how, at: NOW, branch: 'b', ...o });
const kinds = (repo) => Object.fromEntries([...readLinks(repo).steps].map(([k, s]) => [k.split(':').pop(), s.evidence.map((e) => [e.sha ?? e.pr ?? null, e.kind ?? e.t])]));

test('a step is written once, also without evidence, and again only when it has something new', (t) => {
  const repo = tmp(t);
  assert.equal(appendLinks(repo, rec('a', []), { now: NOW }), true); assert.equal(appendLinks(repo, rec('a', []), { now: NOW + 1 }), false);
  assert.equal(appendLinks(repo, rec('a', [commit(sha('1'))]), { now: NOW + 2 }), true); assert.equal(appendLinks(repo, rec('a', [commit(sha('1'))]), { now: NOW + 3 }), false);
  const file = readdirSync(deliveryDir(repo)).filter((f) => f.startsWith('links-')); assert.equal(file.length, 1);
  assert.equal(readFileSync(join(deliveryDir(repo), file[0]), 'utf8').trim().split('\n').length, 2);
});
test('later lines add to a step; what was proven once is not lost when its folder is gone', (t) => {
  const repo = tmp(t); appendLinks(repo, rec('a', [commit(sha('1'))]), { now: NOW }); appendLinks(repo, rec('a', [commit(null, 'unclear', 'log gone', { from: NOW, to: NOW }), commit(sha('2'), 'wrote', 'message', { at: NOW + 5000 })]), { now: NOW + 1 });
  assert.deepEqual(kinds(repo), { a: [[sha('1'), 'wrote'], [sha('2'), 'wrote']] });
});
test('the factory and version of the first capture stay, also after an update', (t) => {
  const repo = tmp(t); appendLinks(repo, rec('a', []), { now: NOW }); appendLinks(repo, rec('a', [commit(sha('1'))], { factory_version: '2' }), { now: NOW + 1 });
  const s = readLinks(repo).steps.get('claude:s:a'); assert.deepEqual([s.factory, s.factory_version, s.role], ['f', '1', 'js-dev']);
});
test('a commit two steps claim: the one whose message or id shows it has it; otherwise it is unclear for both', (t) => {
  const repo = tmp(t); appendLinks(repo, rec('a', [commit(sha('1')), commit(sha('2'), 'wrote', 'time')]), { now: NOW }); appendLinks(repo, rec('b', [commit(sha('1'), 'wrote', 'time'), commit(sha('2'), 'wrote', 'time')]), { now: NOW });
  assert.deepEqual(kinds(repo), { a: [[sha('1'), 'wrote'], [sha('2'), 'unclear']], b: [[sha('2'), 'unclear']] });
});
test('an agent the host copied into a resumed session is one step, not two that claim the same commit', (t) => {
  const repo = tmp(t), act = { t: 'act', verb: 'diff', pr: 7, repo: null }; appendLinks(repo, rec('a1', [commit(sha('1')), act]), { now: NOW });
  appendLinks(repo, rec('a1', [commit(sha('1')), act, commit(sha('2'))], { step: 'claude:later:a1' }), { now: NOW + 1 }); appendLinks(repo, rec('a1', [commit(sha('3'))], { step: 'claude:other:a1' }), { now: NOW + 2 });
  const { steps } = readLinks(repo), of = (k) => steps.get(k).evidence.map((e) => [e.sha ?? e.pr, e.kind ?? e.t]);
  assert.deepEqual(of('claude:s:a1'), [[sha('1'), 'wrote'], [7, 'act'], [sha('2'), 'wrote']]); assert.deepEqual([of('claude:later:a1'), steps.get('claude:later:a1').copy_of], [[], 'claude:s:a1']);
  assert.deepEqual([of('claude:other:a1'), steps.get('claude:other:a1').copy_of], [[[sha('3'), 'wrote']], undefined], 'the same id with nothing in common is another agent');
});
test('a line that is torn, or of a later version, is counted and passed', (t) => {
  const repo = tmp(t); appendLinks(repo, rec('a', []), { now: NOW });
  appendFileSync(join(deliveryDir(repo), 'links-x.jsonl'), '{"v":"link.v9","step":"claude:s:b"}\n{"v":\n'); const r = readLinks(repo);
  assert.deepEqual([[...r.steps.keys()], r.malformed], [['claude:s:a'], 2]);
});

const lock = (repo, roles) => writeFileSync(join(repo, '.agents', 'sdlc-skills.lock.json'), JSON.stringify({ v: 1, roles })), profile = (repo, factories) => writeFileSync(join(deliveryDir(repo), 'profile.json'), JSON.stringify({ factories }));
test('a role belongs to the factory the installer recorded for that host, or to the project\'s own', (t) => {
  const repo = tmp(t); lock(repo, { claude: { 'js-dev': { factory: 'feature-development', version: '1.2' } } }); profile(repo, [{ name: 'data-team', owner: 'Data', roles: ['etl-dev'] }]);
  assert.deepEqual(factoryOf(repo, 'claude', 'js-dev'), { factory: 'feature-development', factory_version: '1.2' });
  assert.deepEqual(factoryOf(repo, 'claude', 'etl-dev'), { factory: 'data-team', factory_version: null });
  for (const [h, r] of [['codex', 'js-dev'], ['claude', 'Explore'], ['claude', null]]) assert.deepEqual(factoryOf(repo, h, r), { factory: null, factory_version: null });
});
test('a role two factories claim, or an unreadable lock or profile, gives no factory', (t) => {
  const repo = tmp(t); lock(repo, { claude: { 'js-dev': { factory: 'feature-development', version: '1.2' } } }); profile(repo, [{ name: 'mine', owner: 'x', roles: ['js-dev'] }]);
  assert.equal(factoryOf(repo, 'claude', 'js-dev').factory, null);
  writeFileSync(join(repo, '.agents', 'sdlc-skills.lock.json'), '<<<<'); writeFileSync(join(deliveryDir(repo), 'profile.json'), '<<<'); assert.equal(factoryOf(repo, 'claude', 'js-dev').factory, null);
});

const call = (id, command, at, o = {}) => ({ type: 'assistant', timestamp: at, cwd: '/p', gitBranch: 'b', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] }, ...o });
const result = (id, content, at, { error = false, ...r } = {}) => ({ type: 'user', timestamp: at, message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error: error }] }, toolUseResult: { stdout: content, stderr: '', interrupted: false, ...r } });
test('shell calls are read from the transcript with their folder, time, output and success', () => {
  const s = new ShellRuns(); for (const r of [call('1', 'ls', '2026-11-02T10:00:00.500Z'), result('1', 'f', '2026-11-02T10:00:02Z'), call('2', 'x', '2026-11-02T10:01:00Z'), result('2', 'no', '2026-11-02T10:01:01Z', { error: true })]) s.add(r);
  assert.deepEqual(s.runs, [{ command: 'ls', cwd: '/p', branch: 'b', start: Date.parse('2026-11-02T10:00:00.500Z'), end: Date.parse('2026-11-02T10:00:02Z'), text: 'f', ok: true, background: false },
    { command: 'x', cwd: '/p', branch: 'b', start: Date.parse('2026-11-02T10:01:00Z'), end: Date.parse('2026-11-02T10:01:01Z'), text: 'no', ok: false, background: false }]);
});
test('a hidden failure, an interruption, a missing result and a background call are no success', () => {
  const s = new ShellRuns(); const at = '2026-11-02T10:00:00Z';
  for (const r of [call('1', 'a', at), result('1', '', at, { hiddenRunFailure: 'tests' }), call('2', 'b', at), result('2', '', at, { interrupted: true }), call('3', 'c', at), result('3', '', at, { backgroundTaskId: 'x' }), call('4', 'd', at)]) s.add(r);
  assert.deepEqual(s.runs.map((r) => [r.command, r.ok, r.background, r.end == null]), [['a', false, false, false], ['b', false, false, false], ['c', false, true, false], ['d', false, false, true]]);
});
test('a commit without a log goes only when a proven one is of the same command', (t) => {
  const repo = tmp(t), lost = (from) => commit(null, 'unclear', 'log gone', { from, to: from + 1000 }); appendLinks(repo, rec('a', [commit(sha('1')), lost(NOW), lost(NOW + 60_000)]), { now: NOW });
  assert.deepEqual(readLinks(repo).steps.get('claude:s:a').evidence.map((e) => e.sha ?? e.from), [sha('1'), NOW + 60_000]);
});
test('a write after one that broke off starts on its own line', (t) => {
  const repo = tmp(t); appendLinks(repo, rec('a', []), { now: NOW }); const file = join(deliveryDir(repo), readdirSync(deliveryDir(repo)).find((f) => f.startsWith('links-'))); appendFileSync(file, '{"v":"link.v1","st');
  appendLinks(repo, rec('b', []), { now: NOW }); const r = readLinks(repo); assert.deepEqual([[...r.steps.keys()], r.malformed], [['claude:s:a', 'claude:s:b'], 1]);
});
test('a profile that cannot be read does not switch links on', (t) => {
  const repo = tmp(t); assert.equal(linksOn(repo), true); writeFileSync(join(deliveryDir(repo), 'profile.json'), '{"captureBranch": fal'); assert.throws(() => linksOn(repo), /profile\.json/);
});
test('a record the collector cannot read is remembered, not thrown', () => {
  const s = new ShellRuns(), at = '2026-11-02T10:00:00Z'; s.add({ timestamp: at, message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command: 'ls' } }] } });
  s.add({ timestamp: at, message: { content: [{ type: 'tool_result', tool_use_id: 't', content: [{ text: { toString: null } }] }] } }); assert.equal(s.runs.length, 1); assert.match(s.failed, /./);
});
test('writing links does not hold the lock the other records need, and waits for its own', (t) => {
  const repo = tmp(t), rec = { step: 'claude:s:a', role: 'js-dev', evidence: [] }; withLock(repo, () => assert.equal(appendLinks(repo, rec), true));
  mkdirSync(join(deliveryDir(repo), '.links.lock')); assert.throws(() => appendLinks(repo, { ...rec, step: 'claude:s:b' }), (e) => e.code === 'LOCK-BUSY');
});
test('a session continued as a copy has not done again what the first one did', (t) => {
  const repo = tmp(t), old = { t: 'act', verb: 'diff', pr: 7, repo: null, at: NOW }, own = { t: 'act', verb: 'diff', pr: 8, repo: null, at: NOW + 9 };
  appendLinks(repo, { step: 'claude:a:main.unbound', evidence: [old] }, { now: NOW }); appendLinks(repo, { step: 'claude:b:main.p', evidence: [old, own] }, { now: NOW + 10 }); appendLinks(repo, { step: 'claude:c:main.p', evidence: [{ ...old, at: NOW + 20 }] }, { now: NOW + 20 });
  assert.deepEqual([...readLinks(repo).steps.values()].map((s) => [s.step, s.evidence.map((e) => e.pr)]), [['claude:a:main.unbound', [7]], ['claude:b:main.p', [8]], ['claude:c:main.p', [7]]]);
});
test('the folder the agent ran in was installed from another factory: disputed', (t) => {
  const repo = tmp(t), tree = tmp(t); lock(repo, { claude: { scout: { factory: 'a', version: '1' } } }); lock(tree, { claude: { scout: { factory: 'b', version: '1' } } });
  assert.equal(factoryOf(repo, 'claude', 'scout', tree).disputed, true); lock(tree, { claude: { scout: { factory: 'a', version: '2' } } }); assert.deepEqual(factoryOf(repo, 'claude', 'scout', tree), { factory: 'a', factory_version: '2' }, 'the copy it ran from');
});
test('rows a continued session copied from the one before are not its own', () => {
  const runs = new ShellRuns(); runs.add({ ...call('t1', 'gh pr diff 7', new Date(NOW).toISOString()), forkedFrom: { sessionId: 'a', messageUuid: 'u' } }); runs.add(call('t2', 'gh pr diff 7', new Date(NOW + 9).toISOString())); assert.deepEqual(runs.runs.map((r) => r.start), [NOW + 9]);
});
test('two sessions claim one commit with different commands: neither copied the other', (t) => {
  const repo = tmp(t), one = { t: 'commit', sha: sha('1'), kind: 'wrote', at: NOW, branch: 'b' }; appendLinks(repo, { step: 'claude:a:main.x', evidence: [{ ...one, how: 'time', run: NOW - 5 }] }, { now: NOW }); appendLinks(repo, { step: 'claude:b:main.x', evidence: [{ ...one, how: 'id', run: NOW - 3 }] }, { now: NOW + 1 });
  assert.deepEqual([...readLinks(repo).steps.values()].map((s) => s.evidence.map((e) => e.how)), [[], ['id']]);
});
test('an install record that cannot be read may name another factory: disputed, also when a later stop reads it', (t) => {
  const repo = tmp(t), tree = tmp(t); lock(repo, { claude: { scout: { factory: 'a', version: '1' } } }); writeFileSync(join(tree, '.agents', 'sdlc-skills.lock.json'), '<<<<<<< HEAD'); const f = factoryOf(repo, 'claude', 'scout', tree); assert.deepEqual([f.factory, f.disputed], [null, true]);
  appendLinks(repo, { step: 'claude:s:z', role: 'scout', ...f, evidence: [] }, { now: NOW }); appendLinks(repo, { step: 'claude:s:z', role: 'scout', factory: 'a', factory_version: '1', evidence: [] }, { now: NOW + 1 }); assert.equal(readLinks(repo).steps.get('claude:s:z').factory, null);
});
test('the installer and the project name the same factory: that one; a disputed step is not written again and again', (t) => {
  const repo = tmp(t); lock(repo, { claude: { ba: { factory: 'a', version: '1' } } }); profile(repo, [{ name: 'a', owner: 'x', roles: ['ba'] }]); assert.deepEqual(factoryOf(repo, 'claude', 'ba'), { factory: 'a', factory_version: '1' });
  const rec = { step: 'claude:s:y', role: 'ba', evidence: [] }; appendLinks(repo, { ...rec, disputed: true }); assert.equal(appendLinks(repo, { ...rec, factory: 'a' }), false);
});
