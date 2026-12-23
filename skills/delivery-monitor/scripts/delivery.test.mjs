import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, chmodSync, rmSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main, parseArgs, validateTransition } from './delivery.mjs';
import { deliveryDir, runPath } from './lib/paths.mjs';
import { resolveObservations } from './lib/events.mjs';
import { deriveGitObservations } from './lib/git-backfill.mjs';
import { PR_LIMIT } from './lib/pr-backfill.mjs';
import { buildFixtureRepo } from './lib/git-fixtures.mjs';

const CLI = fileURLToPath(new URL('./delivery.mjs', import.meta.url));
const tmp = () => mkdtempSync(join(tmpdir(), 'dm-cli-'));
export const run = (repo, args, { input, env = {} } = {}) => {
  try { return { code: 0, stdout: execFileSync('node', [CLI, ...args], { cwd: repo, encoding: 'utf8', input, env: { ...process.env, CLAUDE_CODE_SESSION_ID: '', ...env }, stdio: ['pipe', 'pipe', 'pipe'] }), stderr: '' }; }
  catch (e) { return { code: e.status, stdout: e.stdout ?? '', stderr: e.stderr ?? '' }; }
};
const git = (repo, ...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
export const initRepo = () => { const r = tmp(); git(r, 'init', '-q', '-b', 'main'); git(r, 'config', 'user.email', 't@x'); git(r, 'config', 'user.name', 'Tester'); return r; };
const EST = { unit: 'h', low: 1, high: 3, tier: 'budgetary', proposed_by: 'tech-lead', proposed_at: '2026-09-16T08:00:00Z', accepted_by: 'Daniel', accepted_at: '2026-09-16T08:30:00Z' };
export const plan = (v = 1, tasks = [{ ref: 'TASK-001', class: 'S', branch: 'task/task-001', estimate: EST }, { ref: 'TASK-002' }]) => ({
  campaign_id: 'sec', run_id: 'run-1', version: v, factory: 'feature-development', observation_start: '2026-09-16T08:00:00Z',
  source_epoch: { from: '2026-09-16T08:00:00Z', until: null, integration_ref: 'main' }, campaign: { ref: 'sec' }, mission_kind: 'group', missions: [{ ref: 'G1', sequence: 1, tasks }],
});
export const writePlan = (repo, p, name = 'plan.md') => { const f = join(repo, name); writeFileSync(f, `# p\n\`\`\`json delivery-plan\n${JSON.stringify(p)}\n\`\`\`\n`); return f; };
const commitAt = (repo, msg, at) => { writeFileSync(join(repo, `${Math.random()}.txt`), msg); git(repo, 'add', '.'); execFileSync('git', ['commit', '-q', '-m', msg], { cwd: repo, env: { ...process.env, GIT_COMMITTER_DATE: at, GIT_AUTHOR_DATE: at } }); return git(repo, 'rev-parse', 'HEAD'); };
const installAgent = (repo, name) => { const d = join(repo, '.claude', 'agents', name); mkdirSync(d, { recursive: true }); writeFileSync(join(d, 'AGENT.md'), `# ${name}\n`); };

test('parseArgs', () => {
  assert.deepEqual(parseArgs(['event', 'TASK-1', 'done', '--plan', 'p', '--keep-missing']), { cmd: 'event', sub: null, positional: ['TASK-1', 'done'], flags: { plan: 'p', 'keep-missing': true } });
  assert.equal(parseArgs(['plan', 'register', '--from', 'f']).sub, 'register');
});

test('plan register: block → run file, per-item plan-commit creation, observations; identical retry re-emits with SKIP; reused token with new input → ID-CONFLICT', () => {
  const repo = initRepo();
  writePlan(repo, plan(1, [{ ref: 'TASK-001', class: 'S', branch: 'task/task-001', estimate: EST }]));
  execFileSync('git', ['add', 'plan.md'], { cwd: repo }); execFileSync('git', ['commit', '-q', '-m', 'plan v1'], { cwd: repo, env: { ...process.env, GIT_COMMITTER_DATE: '2026-09-10T08:00:00Z', GIT_AUTHOR_DATE: '2026-09-10T08:00:00Z' } });
  const f = writePlan(repo, plan()); // adds TASK-002 later
  execFileSync('git', ['add', 'plan.md'], { cwd: repo }); execFileSync('git', ['commit', '-q', '-m', 'plan v1 + task 2'], { cwd: repo, env: { ...process.env, GIT_COMMITTER_DATE: '2026-09-12T08:00:00Z', GIT_AUTHOR_DATE: '2026-09-12T08:00:00Z' } });
  const pinnedHead = git(repo, 'rev-parse', 'HEAD');
  const r = run(repo, ['plan', 'register', '--from', f, '--id', 'reg-1']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /PLAN sec\/run-1 v1 items=4 created=4 estimated=1 stale-acceptance=0 cancelled=0 reopened=0 accepted=1 unaccepted=0 unestimated=3/);
  const rec = JSON.parse(readFileSync(runPath(repo, 'sec/run-1'), 'utf8'));
  assert.equal(rec.status, 'open'); assert.equal(rec.versions.length, 1); assert.ok(rec.requests['reg-1']); assert.ok(Array.isArray(rec.roster.agents));
  assert.equal(rec.source.head, pinnedHead); assert.equal(rec.requests['reg-1'].source_head, pinnedHead);
  const { active } = resolveObservations(repo);
  const c1 = active.find((o) => o.event === 'created' && o.ref === 'TASK-001'), c2 = active.find((o) => o.event === 'created' && o.ref === 'TASK-002');
  assert.equal(c1.basis, 'plan-commit'); assert.equal(c1.at, '2026-09-10T08:00:00.000Z'); assert.equal(c2.at, '2026-09-12T08:00:00.000Z', 'creation is per item, not per file');
  commitAt(repo, 'later branch growth', '2026-09-18T00:00:00Z');
  const again = run(repo, ['plan', 'register', '--from', f, '--id', 'reg-1']);
  assert.equal(again.code, 0, again.stderr); assert.match(again.stdout, /\(retry\)/); assert.equal((again.stdout.match(/^SKIP/gm) || []).length, 5);
  assert.equal(resolveObservations(repo).active.length, 5);
  const reused = run(repo, ['plan', 'register', '--from', writePlan(repo, plan(1, [{ ref: 'TASK-009' }]), 'other.md'), '--id', 'reg-1']);
  assert.equal(reused.code, 2); assert.match(reused.stderr, /^ID-CONFLICT\(registration token/);
});

test('plan register: v2 re-cut needs --at; cancels removed, stale acceptance on changed range; --keep-missing; lower version rejected; supersedes validated', () => {
  const repo = initRepo();
  run(repo, ['plan', 'register', '--from', writePlan(repo, plan()), '--id', 'reg-1']);
  const v2 = plan(2, [{ ref: 'TASK-001', class: 'S', branch: 'task/task-001', estimate: { ...EST, high: 5 } }]);
  assert.match(run(repo, ['plan', 'register', '--from', writePlan(repo, v2, 'p2.md'), '--id', 'reg-2']).stderr, /^USAGE\(re-cut requires --at/);
  const r2 = run(repo, ['plan', 'register', '--from', writePlan(repo, v2, 'p2.md'), '--id', 'reg-2', '--at', '2026-09-17T00:00:00Z']);
  assert.equal(r2.code, 0, r2.stderr); assert.match(r2.stdout, /v2 .*stale-acceptance=1 cancelled=1/);
  const { active } = resolveObservations(repo);
  assert.equal(active.find((o) => o.event === 'cancelled').ref, 'TASK-002');
  const ests = active.filter((o) => o.event === 'estimated' && o.ref === 'TASK-001');
  assert.equal(ests.length, 2); assert.equal(ests[1].meta.acceptance, 'stale-acceptance'); assert.equal(ests[1].transition_id, 'sec/run-1/task-task-001/estimated/rev-1');
  assert.match(run(repo, ['plan', 'register', '--from', writePlan(repo, plan(1), 'p1.md'), '--id', 'reg-3', '--at', '2026-09-18T00:00:00Z']).stderr, /^USAGE\(version must exceed 2/);
  assert.match(run(repo, ['plan', 'register', '--from', writePlan(repo, plan(3, [{ ref: 'TASK-001' }]), 'p3.md'), '--id', 'reg-4', '--at', '2026-09-18T00:00:00Z', '--keep-missing']).stdout, /cancelled=0/);
  const bad = plan(4, [{ ref: 'TASK-001' }]); bad.supersedes = { run: 'sec/run-1', item_map: { 'sec/run-1/task-nope': 'sec/run-1/task-task-001' } };
  assert.match(run(repo, ['plan', 'register', '--from', writePlan(repo, bad, 'p4.md'), '--id', 'reg-5', '--at', '2026-09-19T00:00:00Z']).stderr, /^MIGRATION-REQUIRED/);
  assert.equal(JSON.parse(readFileSync(runPath(repo, 'sec/run-1'), 'utf8')).items.find((i) => i.ref === 'TASK-002').version_added, 1);
});

test('plan register: schema error → SCHEMA-INVALID; markdown import prints block and needs --yes', () => {
  const repo = initRepo();
  const bad = plan(); bad.factory = 'ops';
  const r = run(repo, ['plan', 'register', '--from', writePlan(repo, bad), '--id', 'x']);
  assert.equal(r.code, 2); assert.match(r.stderr, /^SCHEMA-INVALID\(factory/);
  const md = join(repo, 'tasks.md'); writeFileSync(md, '## 1. Execution plan\n\n```\nG0   001 t\n```\n\n#### TASK-001: t\n**Story:** US-001 · **Assigned:** js-dev · **Depends on:** none · **Complexity:** S\n');
  const dry = run(repo, ['plan', 'register', '--from', md, '--id', 'imp-1', '--campaign', 'sec', '--run', 'run-1', '--observation-start', '2026-09-16T00:00:00Z']);
  assert.equal(dry.code, 0); assert.match(dry.stdout, /DRY-RUN/); assert.ok(!existsSync(runPath(repo, 'sec/run-1')));
  const yes = run(repo, ['plan', 'register', '--from', md, '--id', 'imp-1', '--campaign', 'sec', '--run', 'run-1', '--observation-start', '2026-09-16T00:00:00Z', '--yes']);
  assert.equal(yes.code, 0, yes.stderr); assert.match(yes.stdout, /unestimated=3/);
});

test('review fix: a freshly registered plan (created events only, no dispatch) never promotes mission/campaign to in_progress', () => {
  const repo = initRepo();
  run(repo, ['plan', 'register', '--from', writePlan(repo, plan()), '--id', 'reg-1']);
  const r = run(repo, ['report', '--json']);
  assert.equal(r.code, 0, r.stderr);
  const doc = JSON.parse(r.stdout);
  const items = doc.plans[0].items;
  for (const i of items.filter((i) => i.level !== 'task')) assert.equal(i.state, 'planned', `${i.ref} (${i.level}) should stay planned on bare registration`);
  assert.equal(doc.plans[0].metrics.wip.mission, 0);
  assert.equal(doc.plans[0].metrics.wip.campaign, 0);
  const status = run(repo, ['status']);
  assert.equal(status.code, 0, status.stderr);
  assert.doesNotMatch(status.stdout, /mission: done=\d+ in_progress=[1-9]/);
  assert.ok(!/open G1/.test(status.stdout), 'no open mission listed');
});

test('event: --sha clock, SKIP, correction via --revision, at/sha disagreement, transition validation, errors are exit 2/3 never INTERNAL', () => {
  const repo = initRepo();
  run(repo, ['plan', 'register', '--from', writePlan(repo, plan()), '--id', 'reg-1']);
  const sha = commitAt(repo, 'TASK-001: work', '2026-09-16T12:00:00Z');
  const r = run(repo, ['event', 'TASK-001', 'done', '--sha', sha, '--id', 'done-1']);
  assert.equal(r.code, 0, r.stderr); assert.match(r.stdout, /^EVENT cli:done-1:sec%2Frun-1%2Ftask-task-001:done 2026-09-16T12:00:00.000Z/);
  assert.match(run(repo, ['event', 'TASK-001', 'done', '--sha', sha, '--id', 'done-1']).stdout, /^SKIP/);
  const dis = run(repo, ['event', 'TASK-001', 'done', '--sha', sha, '--at', '2026-09-16T11:00:00Z', '--id', 'done-1']);
  assert.equal(dis.code, 2); assert.match(dis.stderr, /^USAGE\(at and sha disagree/);
  const fix = run(repo, ['event', 'TASK-001', 'done', '--sha', sha, '--at', '2026-09-16T11:00:00Z', '--id', 'done-1', '--revision', '1']);
  assert.equal(fix.code, 0, fix.stderr);
  const d = resolveObservations(repo).active.find((o) => o.event === 'done'); assert.equal(d.at, '2026-09-16T11:00:00.000Z'); assert.equal(d.meta.git_sha, sha); assert.equal(d.meta.clock, 'corrected');
  const inv = run(repo, ['event', 'TASK-001', 'cancelled', '--id', 'c1']);
  assert.equal(inv.code, 2); assert.match(inv.stderr, /^INVALID-TRANSITION\(.*done/);
  assert.match(run(repo, ['event', 'TASK-002', 'reopened', '--id', 'r1']).stderr, /^INVALID-TRANSITION/);
  assert.match(run(repo, ['event', 'TASK-9', 'done', '--id', 'z']).stderr, /^USAGE\(unknown ref TASK-9/);
  assert.match(run(repo, ['event', 'TASK-002', 'merged', '--id', 'z']).stderr, /^USAGE\(unknown event/);
  assert.match(run(repo, ['event', 'TASK-002', 'done', '--at', 'yesterday', '--id', 'z']).stderr, /^USAGE\(invalid --at/);
  const empty = initRepo(); const np = run(empty, ['event', 'TASK-1', 'done', '--id', 'z']); assert.equal(np.code, 3); assert.match(np.stderr, /^NO-PLAN/);
  mkdirSync(join(deliveryDir(repo), '.lock'), { recursive: true });
  const busy = run(repo, ['event', 'TASK-002', 'dispatched', '--id', 'l1']); assert.equal(busy.code, 2); assert.match(busy.stderr, /^LOCK-BUSY/);
});

test('event: CLI CONFLICT guard — two equal-rank cli records disagreeing on the same occurrence are rejected (ledger unchanged); equivalent facts under a different token still coalesce', () => {
  const repo = initRepo();
  run(repo, ['plan', 'register', '--from', writePlan(repo, plan()), '--id', 'reg-1']);
  const a = run(repo, ['event', 'TASK-001', 'done', '--id', 'A', '--at', '2026-09-16T11:00:00Z']);
  assert.equal(a.code, 0, a.stderr);
  const b = run(repo, ['event', 'TASK-001', 'done', '--id', 'B', '--at', '2026-09-16T12:00:00Z']);
  assert.equal(b.code, 2);
  assert.match(b.stderr, /^CONFLICT\(TASK-001 done: an equal-priority record disagrees \(cli:A:sec%2Frun-1%2Ftask-task-001:done rev 0\); record a correction with --revision or retract it\)/);
  const afterConflict = resolveObservations(repo).active.filter((o) => o.event === 'done');
  assert.equal(afterConflict.length, 1, 'the conflicting record was never appended — ledger unchanged');
  assert.equal(afterConflict[0].at, '2026-09-16T11:00:00.000Z');
  const c = run(repo, ['event', 'TASK-001', 'done', '--id', 'C', '--at', '2026-09-16T11:00:00Z']);
  assert.equal(c.code, 0, c.stderr, 'same at as token A, different token — equivalent facts coalesce, allowed');
  assert.match(c.stdout, /^EVENT/);
  assert.equal(resolveObservations(repo).active.filter((o) => o.event === 'done').length, 2, 'A and C are both recorded as separate observations of the identical fact');
});

test('validateTransition rules', () => {
  const h = (...evs) => evs.map((e, i) => ({ event: e, at: `2026-09-1${i}T00:00:00.000Z` }));
  assert.equal(validateTransition(h('created', 'done'), 'done'), null, 'second done is the same occurrence (retry/correction), not a transition error');
  assert.match(validateTransition(h('created', 'done'), 'cancelled'), /done/);
  assert.match(validateTransition(h('created', 'cancelled'), 'done'), /cancelled/);
  assert.equal(validateTransition(h('created', 'cancelled', 'reopened'), 'done'), null);
  assert.match(validateTransition(h('created'), 'reopened'), /not terminal/);
  assert.equal(validateTransition(h('created', 'done'), 'dispatched'), null);
  for (const ev of ['defect_found', 'defect_fixed', 'blocked', 'unblocked']) for (const st of [h('created'), h('created', 'done'), h('created', 'cancelled')]) assert.equal(validateTransition(st, ev), null, `${ev} never changes state`);
});

test('event --from jsonl (invalid line counted, exit 2); session set; plan list/show/close/roster (F3: roster requires the installed union)', () => {
  const repo = initRepo();
  run(repo, ['plan', 'register', '--from', writePlan(repo, plan()), '--id', 'reg-1']);
  const f = join(repo, 'ev.jsonl');
  writeFileSync(f, `${JSON.stringify({ ref: 'TASK-001', event: 'dispatched', at: '2026-09-16T09:00:00Z', id: 'd1' })}\n${JSON.stringify({ ref: 'TASK-001', event: 'done', at: '2026-09-16T10:00:00Z', id: 'd2' })}\n{oops\n`);
  const r = run(repo, ['event', '--from', f]);
  assert.equal(r.code, 2); assert.match(r.stdout, /EVENTS appended=2 skipped=0 conflicts=0 invalid=1/); assert.match(r.stderr, /line 3: invalid json/);
  assert.equal(run(repo, ['session', 'set', '--host', 'claude', '--session', 'sess-1', '--plan', 'sec/run-1']).code, 0);
  assert.ok(existsSync(join(deliveryDir(repo), 'sessions', 'claude%3Asess-1.json')));
  assert.match(run(repo, ['plan', 'list']).stdout, /PLAN sec\/run-1 v1 status=open items=4/);
  assert.equal(JSON.parse(run(repo, ['plan', 'show', '--plan', 'sec/run-1']).stdout).campaign_id, 'sec');
  // F3: makeRoster asserts --agents equals the *installed* participating-factory union — the fixture
  // must install the two agent dirs before the union can equal ['js-dev', 'tech-lead'].
  installAgent(repo, 'js-dev'); installAgent(repo, 'tech-lead');
  const okRoster = run(repo, ['plan', 'roster', '--plan', 'sec/run-1', '--agents', 'js-dev,tech-lead']);
  assert.equal(okRoster.code, 0, okRoster.stderr);
  assert.deepEqual(JSON.parse(readFileSync(runPath(repo, 'sec/run-1'), 'utf8')).roster.agents, ['js-dev', 'tech-lead']);
  // Negative: a foreign or absent role is rejected, not silently accepted (Task 1's new roster boundary).
  const badRoster = run(repo, ['plan', 'roster', '--plan', 'sec/run-1', '--agents', 'js-dev,tech-lead,ghost-role']);
  assert.equal(badRoster.code, 2); assert.match(badRoster.stderr, /^USAGE\(roster must equal installed/);
  run(repo, ['plan', 'close', '--plan', 'sec/run-1']);
  assert.equal(JSON.parse(readFileSync(runPath(repo, 'sec/run-1'), 'utf8')).status, 'closed');
});

// F9: capture-version changes must not break retries. Register v1, re-cut to v2 (which bumps
// run.version and appends new observations under meta.version:2), then retry v1's original
// registration token unchanged — the replayed v1 records (meta.version:1) must still SKIP against
// the ledger rather than ID-CONFLICT, because semantic identity (events.mjs factKey) excludes
// meta.version.
test('plan register: CLI retry for an earlier token still SKIPs after the run has been re-cut to a later version (F9)', () => {
  const repo = initRepo();
  const v1file = writePlan(repo, plan());
  run(repo, ['plan', 'register', '--from', v1file, '--id', 'reg-1']);
  const before = resolveObservations(repo).active.length;
  const v2 = plan(2, [{ ref: 'TASK-001', class: 'S', branch: 'task/task-001', estimate: { ...EST, high: 5 } }]);
  const v2r = run(repo, ['plan', 'register', '--from', writePlan(repo, v2, 'p2.md'), '--id', 'reg-2', '--at', '2026-09-17T00:00:00Z']);
  assert.equal(v2r.code, 0, v2r.stderr);
  const afterV2 = resolveObservations(repo).active.length;
  assert.ok(afterV2 > before);
  const retry = run(repo, ['plan', 'register', '--from', v1file, '--id', 'reg-1']);
  assert.equal(retry.code, 0, retry.stderr); assert.match(retry.stdout, /\(retry\)/);
  assert.ok((retry.stdout.match(/^SKIP/gm) || []).length > 0, 'the v1 retry must SKIP, not ID-CONFLICT, even though the run is now at v2');
  assert.equal(resolveObservations(repo).active.length, afterV2, 'retry appends nothing new');
});

// F10: (1) a bulk batch must validate each row against history including rows appended earlier in
// the same batch — a batch containing done-then-cancelled for the same item must reject the second
// row, not append an invalid chain. (2) a correction (--revision >= 1) still runs validateTransition
// (it passes here because correcting the same event is "the same occurrence", not a new transition).
// (3) plan register must never blindly cancel a removed item that is already done — it is counted as
// scope_removed_delivered and no `cancelled` observation is minted for it.
test('event --from validates against accumulated batch history (F10.1); --revision correction still validates (F10.2)', () => {
  const repo = initRepo();
  run(repo, ['plan', 'register', '--from', writePlan(repo, plan()), '--id', 'reg-1']);
  const f = join(repo, 'batch.jsonl');
  writeFileSync(f, [
    JSON.stringify({ ref: 'TASK-001', event: 'done', at: '2026-09-16T10:00:00Z', id: 'b1' }),
    JSON.stringify({ ref: 'TASK-001', event: 'cancelled', at: '2026-09-16T11:00:00Z', id: 'b2' }),
  ].join('\n') + '\n');
  const r = run(repo, ['event', '--from', f]);
  assert.equal(r.code, 2);
  assert.match(r.stdout, /EVENTS appended=1 skipped=0 conflicts=0 invalid=1/, 'the second row (cancelled after done, same batch) is rejected, not appended');
  assert.match(r.stderr, /done/);
  const { active } = resolveObservations(repo);
  assert.equal(active.filter((o) => o.ref === 'TASK-001' && o.event === 'cancelled').length, 0);
  assert.equal(active.filter((o) => o.ref === 'TASK-001' && o.event === 'done').length, 1);
  // Correction: revision 1 on the same 'done' event (still validated, passes as "same occurrence").
  const corrected = run(repo, ['event', 'TASK-001', 'done', '--at', '2026-09-16T10:30:00Z', '--id', 'b1', '--revision', '1']);
  assert.equal(corrected.code, 0, corrected.stderr);
});

// Minor (a): the accumulated batch history must be re-sorted by `at` after each push, not left in
// file/push order — otherwise a later row's fold can land on the wrong "current state". Here row 2
// ('cancelled' at 09:00 on the 17th) is appended *after* row 1 ('reopened' at 12:00 on the 17th) in
// file order, even though 09:00 < 12:00. Without re-sorting, row 3's fold sees the array in push
// order (done, reopened, cancelled) and ends on 'cancelled' — wrongly rejecting row 3's 'done'. With
// re-sorting, the array folds in true timeline order (done, cancelled, reopened) and correctly ends
// on 'open', so row 3's 'done' is accepted.
test('event --from folds out-of-order batch rows in timeline order, not push order (minor a)', () => {
  const repo = initRepo();
  run(repo, ['plan', 'register', '--from', writePlan(repo, plan()), '--id', 'reg-1']);
  const seed = run(repo, ['event', 'TASK-001', 'done', '--at', '2026-09-16T08:00:00Z', '--id', 'seed-done']);
  assert.equal(seed.code, 0, seed.stderr);
  const f = join(repo, 'unordered.jsonl');
  writeFileSync(f, [
    JSON.stringify({ ref: 'TASK-001', event: 'reopened', at: '2026-09-17T12:00:00Z', id: 'ro1' }),
    JSON.stringify({ ref: 'TASK-001', event: 'cancelled', at: '2026-09-17T09:00:00Z', id: 'c1' }),
    JSON.stringify({ ref: 'TASK-001', event: 'done', at: '2026-09-17T15:00:00Z', id: 'd3' }),
  ].join('\n') + '\n');
  const r = run(repo, ['event', '--from', f]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /EVENTS appended=3 skipped=0 conflicts=0 invalid=0/);
});

// Issue 1: a line that parses as valid JSON but is not a plain object (null / array / a bare
// scalar) must not reach `j.ref` (undefined) and crash — it is counted as an invalid line, same as
// malformed JSON, and the batch still exits 2.
test('event --from: a non-object JSON line (null/array/scalar) is counted invalid, not INTERNAL (issue 1)', () => {
  const repo = initRepo();
  run(repo, ['plan', 'register', '--from', writePlan(repo, plan()), '--id', 'reg-1']);
  const f = join(repo, 'nonobj.jsonl');
  writeFileSync(f, [
    JSON.stringify({ ref: 'TASK-001', event: 'dispatched', at: '2026-09-16T09:00:00Z', id: 'ok-1' }),
    JSON.stringify(null),
    JSON.stringify([1, 2, 3]),
    JSON.stringify('just a string'),
  ].join('\n') + '\n');
  const r = run(repo, ['event', '--from', f]);
  assert.equal(r.code, 2);
  assert.match(r.stdout, /EVENTS appended=1 skipped=0 conflicts=0 invalid=3/);
  assert.match(r.stderr, /line 2: not an object/);
  assert.match(r.stderr, /line 3: not an object/);
  assert.match(r.stderr, /line 4: not an object/);
});

// Issue 2: a real system error (a thrown fs Error carrying a string .code like EACCES) must not be
// swallowed as "invalid line" — it must propagate to main()'s INTERNAL/exit-1 catch-all, using the
// same predicate main() itself uses (`e.code && e.exit`), not a bare `!e.code` check.
test('event --from: a thrown fs error with a string .code (EACCES) propagates to INTERNAL, not invalid-line (issue 2)', { skip: process.getuid?.() === 0 && 'root ignores permission bits' }, (t) => {
  const repo = initRepo();
  run(repo, ['plan', 'register', '--from', writePlan(repo, plan()), '--id', 'reg-1']);
  const eventsFile = join(deliveryDir(repo), 'events-tester.jsonl');
  assert.ok(existsSync(eventsFile), 'the cli registration already wrote this user\'s events file');
  chmodSync(eventsFile, 0o444);
  try {
    const f = join(repo, 'perm.jsonl');
    writeFileSync(f, `${JSON.stringify({ ref: 'TASK-001', event: 'dispatched', at: '2026-09-16T09:00:00Z', id: 'perm-1' })}\n`);
    const r = run(repo, ['event', '--from', f]);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /^INTERNAL\(/);
  } finally { chmodSync(eventsFile, 0o644); }
});

test('plan register: removing an already-done item never cancels its history (F10.3, scope_removed_delivered)', () => {
  const repo = initRepo();
  run(repo, ['plan', 'register', '--from', writePlan(repo, plan()), '--id', 'reg-1']);
  const done = run(repo, ['event', 'TASK-002', 'done', '--id', 'done-002']);
  assert.equal(done.code, 0, done.stderr);
  const v2 = plan(2, [{ ref: 'TASK-001' }]); // TASK-002 removed from scope, but it is already done
  const r2 = run(repo, ['plan', 'register', '--from', writePlan(repo, v2, 'p2.md'), '--id', 'reg-2', '--at', '2026-09-17T00:00:00Z']);
  assert.equal(r2.code, 0, r2.stderr);
  assert.match(r2.stdout, /cancelled=0/);
  assert.match(r2.stdout, /scope_removed_delivered=1/);
  const { active } = resolveObservations(repo);
  assert.equal(active.filter((o) => o.ref === 'TASK-002' && o.event === 'cancelled').length, 0, 'no cancelled observation is minted for delivered scope');
  assert.equal(active.filter((o) => o.ref === 'TASK-002' && o.event === 'done').length, 1, 'the done history survives untouched');
});

// Issue 5: a delivered-removed item's catalogue row must not be `cancelled: true` (mergeCatalogue's
// default for anything missing from the new plan), or the ledger and the catalogue disagree — the
// ledger says 'done', the catalogue says 'cancelled'. It must instead carry `removed_delivered: true`
// / `cancelled: false`, so resolveRef keeps accepting it, and so a later re-add never mints a
// spurious `reopened` (planDelta's own `if (old.cancelled) reopened.push(i)` only fires when the
// saved row says cancelled). Once the item is back in scope, `removed_delivered` is cleared.
test('plan register: removed_delivered rows stay resolvable, and re-adding them never mints reopened (issue 5)', () => {
  const repo = initRepo();
  run(repo, ['plan', 'register', '--from', writePlan(repo, plan()), '--id', 'reg-1']);
  run(repo, ['event', 'TASK-002', 'done', '--id', 'done-002']);
  const v2 = plan(2, [{ ref: 'TASK-001' }]); // TASK-002 removed from scope, but it is already done
  const r2 = run(repo, ['plan', 'register', '--from', writePlan(repo, v2, 'p2.md'), '--id', 'reg-2', '--at', '2026-09-17T00:00:00Z']);
  assert.equal(r2.code, 0, r2.stderr);
  const recV2 = JSON.parse(readFileSync(runPath(repo, 'sec/run-1'), 'utf8'));
  const rowV2 = recV2.items.find((i) => i.ref === 'TASK-002');
  assert.equal(rowV2.cancelled, false, 'a delivered-removed row is never marked cancelled');
  assert.equal(rowV2.removed_delivered, true);
  // resolveRef still accepts it (only `cancelled` items are refused) — a further event on it succeeds
  // without needing --allow-cancelled.
  const evOnRemoved = run(repo, ['event', 'TASK-002', 'blocked', '--id', 'blk-1']);
  assert.equal(evOnRemoved.code, 0, evOnRemoved.stderr);

  const v3 = plan(3, [{ ref: 'TASK-001' }, { ref: 'TASK-002' }]); // re-add
  const r3 = run(repo, ['plan', 'register', '--from', writePlan(repo, v3, 'p3.md'), '--id', 'reg-3', '--at', '2026-09-18T00:00:00Z']);
  assert.equal(r3.code, 0, r3.stderr);
  const { active } = resolveObservations(repo);
  assert.equal(active.filter((o) => o.ref === 'TASK-002' && o.event === 'reopened').length, 0, 're-adding delivered-removed scope never mints reopened');
  const recV3 = JSON.parse(readFileSync(runPath(repo, 'sec/run-1'), 'utf8'));
  const rowV3 = recV3.items.find((i) => i.ref === 'TASK-002');
  assert.equal(rowV3.cancelled, false);
  assert.ok(!rowV3.removed_delivered, 'removed_delivered is cleared once the item is back in scope');
});

// F16: supersedes carries an item's history forward under a genuinely renamed item_id (a validated
// 1:1 identity rename — the conceptual item is the same, only its stable id string differs).
test('plan register: supersedes carries item history under a renamed item_id (F16)', () => {
  const repo = initRepo();
  run(repo, ['plan', 'register', '--from', writePlan(repo, plan()), '--id', 'reg-1']);
  const oldId = 'sec/run-1/task-task-002';
  const newId = 'sec/run-1/task-renamed-002';
  const v2 = plan(2, [{ ref: 'TASK-001' }, { ref: 'TASK-002-RENAMED', item_id: newId }]);
  v2.supersedes = { run: 'sec/run-1', item_map: { [oldId]: newId } };
  const r2 = run(repo, ['plan', 'register', '--from', writePlan(repo, v2, 'p2.md'), '--id', 'reg-2', '--at', '2026-09-17T00:00:00Z']);
  assert.equal(r2.code, 0, r2.stderr);
  const rec = JSON.parse(readFileSync(runPath(repo, 'sec/run-1'), 'utf8'));
  const renamed = rec.items.find((i) => i.item_id === newId);
  assert.ok(renamed, 'the renamed item exists under its new id');
  assert.equal(renamed.version_added, 1, 'history (version_added) is carried forward through the rename');
  assert.equal(renamed.cancelled, false);
  assert.equal(rec.items.find((i) => i.item_id === oldId), undefined, 'the old id no longer exists as a distinct row');
});

// F20: user-input failures always exit 2, never INTERNAL — malformed plan shapes, a missing --from
// file for event --from, and out-of-range profile values.
test('F20: malformed plan shape, missing event --from file, and profile range validation all exit 2 (never INTERNAL)', () => {
  const repo = initRepo();
  const bad = plan(); bad.missions = {}; // malformed shape, not an array
  const shapeR = run(repo, ['plan', 'register', '--from', writePlan(repo, bad), '--id', 'shape-1']);
  assert.equal(shapeR.code, 2); assert.match(shapeR.stderr, /^SCHEMA-INVALID/);

  run(repo, ['plan', 'register', '--from', writePlan(repo, plan()), '--id', 'reg-1']);
  const missingR = run(repo, ['event', '--from', join(repo, 'does-not-exist.jsonl')]);
  assert.equal(missingR.code, 2); assert.match(missingR.stderr, /^USAGE\(no such file/);

  const lowFloor = join(repo, 'profile-bad.json'); writeFileSync(lowFloor, JSON.stringify({ minWholeWeeks: 1 }));
  const profR = run(repo, ['profile', 'set', '--from', lowFloor]);
  assert.equal(profR.code, 2); assert.match(profR.stderr, /^SCHEMA-INVALID\(profile\.minWholeWeeks/);

  const goodProfile = join(repo, 'profile-ok.json'); writeFileSync(goodProfile, JSON.stringify({ minWholeWeeks: 4, capturePrompts: true, zeroDurationSec: 30, baselines: { cycle_time_task_h: 12 }, tokenomics: 'manual' }));
  const okProf = run(repo, ['profile', 'set', '--from', goodProfile]);
  assert.equal(okProf.code, 0, okProf.stderr);
  const saved = JSON.parse(readFileSync(join(deliveryDir(repo), 'profile.json'), 'utf8'));
  assert.equal(saved.minWholeWeeks, 4); assert.equal(saved.baselines.cycle_time_task_h, 12);
  // Issue 3: baselines merges one level deep — the template's other baseline keys must survive a
  // profile write that only mentions one of them, not be dropped by a whole-object replacement.
  assert.equal(saved.baselines.cycle_time_mission_h, null);
  assert.equal(saved.baselines.throughput_task_per_week, null);
  assert.equal(saved.baselines.first_pass_rate, null);
  assert.equal(saved.baselines.hit_rate, null);

  const badType = join(repo, 'profile-bad2.json'); writeFileSync(badType, JSON.stringify({ capturePrompts: 'yes' }));
  const badR = run(repo, ['profile', 'set', '--from', badType]);
  assert.equal(badR.code, 2); assert.match(badR.stderr, /^SCHEMA-INVALID\(profile\.capturePrompts/);
});

// Minor (b): a bare `--from`/`--at`/`--revision` (no value — parseArgs sets it to boolean true) must
// be USAGE, not a raw TypeError reaching INTERNAL; `plan register --from <directory>` must also be
// USAGE, not a raw EISDIR reaching INTERNAL.
test('minor (b): bare --from/--at/--revision and a directory --from all exit USAGE, never INTERNAL', () => {
  const repo = initRepo();
  const planFile = writePlan(repo, plan());
  const bareFrom = run(repo, ['plan', 'register', '--from', '--id', 'x']);
  assert.equal(bareFrom.code, 2); assert.match(bareFrom.stderr, /^USAGE\(--from requires a value/);

  const dirFrom = run(repo, ['plan', 'register', '--from', repo, '--id', 'x']);
  assert.equal(dirFrom.code, 2); assert.match(dirFrom.stderr, /^USAGE\(.*is not a file/);

  run(repo, ['plan', 'register', '--from', planFile, '--id', 'reg-1']);

  // A v2 re-cut with a bare --at: f.at is boolean `true` (truthy), so the "re-cut requires --at"
  // guard (`!f.at`) does not fire — it must still be rejected once isoOrThrow/requireValue sees it.
  const v2File = writePlan(repo, plan(2, [{ ref: 'TASK-001' }]), 'p2.md');
  const bareAt = run(repo, ['plan', 'register', '--from', v2File, '--id', 'reg-2', '--at']);
  assert.equal(bareAt.code, 2); assert.match(bareAt.stderr, /^USAGE\(--at requires a value/);

  const bareEventAt = run(repo, ['event', 'TASK-001', 'done', '--id', 'z', '--at']);
  assert.equal(bareEventAt.code, 2); assert.match(bareEventAt.stderr, /^USAGE\(--at requires a value/);

  const bareRevision = run(repo, ['event', 'TASK-001', 'done', '--id', 'z', '--revision']);
  assert.equal(bareRevision.code, 2); assert.match(bareRevision.stderr, /^USAGE\(--revision requires a value/);

  const bareEventFrom = run(repo, ['event', '--from']);
  assert.equal(bareEventFrom.code, 2); assert.match(bareEventFrom.stderr, /^USAGE\(--from requires a value/);

  const dirEventFrom = run(repo, ['event', '--from', repo]);
  assert.equal(dirEventFrom.code, 2); assert.match(dirEventFrom.stderr, /^USAGE\(.*is not a file/);
});

test('report/status commands: markdown, --json, --out, --level/--class filters, --calibrate refused (M1), NO-PLAN exit 3', () => {
  const repo = initRepo();
  run(repo, ['plan', 'register', '--from', writePlan(repo, plan()), '--id', 'reg-1']);
  run(repo, ['event', 'TASK-001', 'dispatched', '--at', '2026-09-16T09:00:00Z', '--id', 'd1']); run(repo, ['event', 'TASK-001', 'done', '--at', '2026-09-16T11:00:00Z', '--id', 'd2']);
  const md = run(repo, ['report', '--cutoff', '2026-09-21T00:00:00Z']); assert.equal(md.code, 0, md.stderr); assert.match(md.stdout, /## Flow Time/);
  const js = run(repo, ['report', '--json', '--cutoff', '2026-09-21T00:00:00Z', '--out', join(repo, 'r.json')]); assert.match(js.stdout, /^REPORT /);
  const doc = JSON.parse(readFileSync(join(repo, 'r.json'), 'utf8')); assert.equal(doc.plans[0].metrics.flow.task.strata.all.cycle_time.samples[0], 7200);
  assert.equal(JSON.parse(run(repo, ['report', '--json', '--cutoff', '2026-09-21T00:00:00Z', '--class', 'M']).stdout).plans[0].metrics.coverage.task?.done ?? 0, 0);
  assert.match(run(repo, ['report', '--calibrate', 'x']).stderr, /is not in M1/);
  assert.match(run(repo, ['status']).stdout, /STATUS sec\/run-1 v1/);
  assert.equal(run(initRepo(), ['report']).code, 3);
});

// html-report brief: `report --html` self-contained page (CLI wiring; renderHtml itself is unit
// tested in lib/report.test.mjs), `--out` and stdout paths, `--json`/`--html` mutual exclusion.
test('report --html: --out writes a self-contained page and prints REPORT <path>; without --out writes the same to stdout; --json --html is USAGE', () => {
  const repo = initRepo();
  run(repo, ['plan', 'register', '--from', writePlan(repo, plan()), '--id', 'reg-1']);
  run(repo, ['event', 'TASK-001', 'dispatched', '--at', '2026-09-16T09:00:00Z', '--id', 'd1']); run(repo, ['event', 'TASK-001', 'done', '--at', '2026-09-16T11:00:00Z', '--id', 'd2']);
  const withOut = run(repo, ['report', '--html', '--cutoff', '2026-09-21T00:00:00Z', '--out', join(repo, 'r.html')]);
  assert.equal(withOut.code, 0, withOut.stderr); assert.match(withOut.stdout, /^REPORT /);
  assert.match(readFileSync(join(repo, 'r.html'), 'utf8'), /^<!doctype html>/);
  const toStdout = run(repo, ['report', '--html', '--cutoff', '2026-09-21T00:00:00Z']);
  assert.equal(toStdout.code, 0, toStdout.stderr); assert.match(toStdout.stdout, /^<!doctype html>/);
  const exclusive = run(repo, ['report', '--json', '--html']);
  assert.equal(exclusive.code, 2, exclusive.stderr); assert.match(exclusive.stderr, /^USAGE\(--json and --html are exclusive/);
});

// html-report brief: `--from-json` re-renders an archived `report --json` doc without recomputation
// — same `now` on both sides makes the direct and from-json renders byte-for-byte comparable. Uses
// main() directly (not the execFileSync `run()` helper) so `now` is pinned across both invocations.
test('report --from-json: markdown/html byte-for-byte match a direct report using the same now; non-report/malformed input and disallowed flag combos are USAGE', async () => {
  const repo = initRepo();
  const now = Date.parse('2026-09-20T00:00:00Z');
  const call = async (args) => {
    let stdout = '', stderr = '';
    const code = await main(args, { repo, now, stdout: { write: (s) => { stdout += s; } }, stderr: { write: (s) => { stderr += s; } }, env: {} });
    return { code, stdout, stderr };
  };
  assert.equal((await call(['plan', 'register', '--from', writePlan(repo, plan()), '--id', 'reg-1'])).code, 0);
  assert.equal((await call(['event', 'TASK-001', 'dispatched', '--at', '2026-09-16T09:00:00Z', '--id', 'd1'])).code, 0);
  assert.equal((await call(['event', 'TASK-001', 'done', '--at', '2026-09-16T11:00:00Z', '--id', 'd2'])).code, 0);

  const directMd = await call(['report', '--cutoff', '2026-09-21T00:00:00Z']);
  assert.equal(directMd.code, 0, directMd.stderr);
  const jsonOut = await call(['report', '--json', '--cutoff', '2026-09-21T00:00:00Z', '--out', 'r.json']);
  assert.equal(jsonOut.code, 0, jsonOut.stderr);
  const fromJsonMd = await call(['report', '--from-json', 'r.json']);
  assert.equal(fromJsonMd.code, 0, fromJsonMd.stderr);
  assert.equal(fromJsonMd.stdout, directMd.stdout, 'from-json markdown must byte-for-byte match a direct report using the same now');

  const directHtml = await call(['report', '--html', '--cutoff', '2026-09-21T00:00:00Z']);
  assert.equal(directHtml.code, 0, directHtml.stderr);
  const fromJsonHtml = await call(['report', '--from-json', 'r.json', '--html']);
  assert.equal(fromJsonHtml.code, 0, fromJsonHtml.stderr);
  assert.equal(fromJsonHtml.stdout, directHtml.stdout, 'from-json html must byte-for-byte match a direct html report using the same now');

  writeFileSync(join(repo, 'bad.json'), '{"a":1}');
  const bad = await call(['report', '--from-json', 'bad.json']);
  assert.equal(bad.code, 2, bad.stderr); assert.match(bad.stderr, /^USAGE\(from-json: not a delivery report/);

  writeFileSync(join(repo, 'broken.json'), '{ not json');
  const broken = await call(['report', '--from-json', 'broken.json']);
  assert.equal(broken.code, 2, broken.stderr); assert.match(broken.stderr, /^USAGE\(from-json: not a delivery report/);

  const withJson = await call(['report', '--from-json', 'r.json', '--json']);
  assert.equal(withJson.code, 2, withJson.stderr); assert.match(withJson.stderr, /^USAGE\(--from-json re-renders/);

  const withSince = await call(['report', '--from-json', 'r.json', '--since', '2026-01-01']);
  assert.equal(withSince.code, 2, withSince.stderr); assert.match(withSince.stderr, /^USAGE\(--from-json takes the archived window as-is/);
});

// F20: report/status input failures must map to a proper cliError exit code (never INTERNAL/exit 1) —
// invalid --since/--until/--cutoff and an unknown --level are USAGE (exit 2); --plan naming an
// unknown run is NO-PLAN (exit 3, the same mapping resolveRun already uses for every other command —
// paths.mjs's EXIT table is shared and intentionally left unchanged here).
test('F20: report exits 2 (USAGE) on invalid date flags and unknown --level, exits 3 (NO-PLAN) on an unknown --plan, never INTERNAL', () => {
  const repo = initRepo();
  run(repo, ['plan', 'register', '--from', writePlan(repo, plan()), '--id', 'reg-1']);
  for (const flag of ['--since', '--until', '--cutoff']) {
    const r = run(repo, ['report', flag, 'not-a-date']);
    assert.equal(r.code, 2, `${flag}: ${r.stderr}`); assert.match(r.stderr, /^USAGE\(/);
  }
  const badLevel = run(repo, ['report', '--level', 'sprint']);
  assert.equal(badLevel.code, 2, badLevel.stderr); assert.match(badLevel.stderr, /^USAGE\(/);
  const badPlan = run(repo, ['report', '--plan', 'sec/run-9']);
  assert.equal(badPlan.code, 3, badPlan.stderr); assert.match(badPlan.stderr, /^NO-PLAN\(/);
  for (const r of [run(repo, ['report', '--since', 'x']), badLevel, badPlan]) assert.ok(!/^INTERNAL/.test(r.stderr));
});

// Minor (a): --out/--plan bare flags are USAGE (via the shared requireValue guard), and --out
// resolves against the repo the same way --from does elsewhere.
test('minor (a): report/status bare --out/--plan are USAGE; --out resolves relative to repo', () => {
  const repo = initRepo();
  run(repo, ['plan', 'register', '--from', writePlan(repo, plan()), '--id', 'reg-1']);
  const bareOut = run(repo, ['report', '--out']);
  assert.equal(bareOut.code, 2, bareOut.stderr); assert.match(bareOut.stderr, /^USAGE\(--out requires a value/);
  const barePlan = run(repo, ['report', '--plan']);
  assert.equal(barePlan.code, 2, barePlan.stderr); assert.match(barePlan.stderr, /^USAGE\(--plan requires a value/);
  const bareStatusPlan = run(repo, ['status', '--plan']);
  assert.equal(bareStatusPlan.code, 2, bareStatusPlan.stderr); assert.match(bareStatusPlan.stderr, /^USAGE\(--plan requires a value/);
  const rel = run(repo, ['report', '--out', 'report.md']);
  assert.equal(rel.code, 0, rel.stderr); assert.ok(existsSync(join(repo, 'report.md')));
  assert.match(rel.stdout, /^REPORT .*[/\\]report\.md\n$/, 'resolved (not left relative) against repo, like --from');
});

// Task 9: `backfill --git` wires lib/git-backfill.mjs's deriveGitObservations into the CLI —
// registers a delivery-plan block INSIDE the git-backfill fixture repo (committed there, so the
// plan register command's own git-derived `created` basis works off the same history), backfills
// against the fixture's pinned `head`, and checks: the CLI's own event count matches a direct
// deriveGitObservations() call; a second run is fully idempotent (events=0, same skipped count);
// and the resulting report shows commit_to_done (first_commit -> done, no dispatched events were
// ever recorded) rather than cycle_time.
test('backfill --git: CLI event count matches deriveGitObservations directly; idempotent retry; report shows commit_to_done not cycle_time', () => {
  const fx = buildFixtureRepo();
  const tasks = [
    { ref: 'TASK-001', branch: 'task/task-001' },
    { ref: 'TASK-002', branch: 'task/task-002' },
    { ref: 'TASK-003', branch: 'task/task-003' },
    { ref: 'TASK-004', branch: 'task/task-004' },
  ];
  const p = plan(1, tasks);
  p.observation_start = '2026-09-15T00:00:00Z';
  p.source_epoch = { from: '2026-09-15T00:00:00Z', until: null, integration_ref: 'main' };
  // The fixture's own plan.md already carries the `#### TASK-NNN: x` headings buildFixtureRepo used
  // for `created` git-derivation — keep them, and append the fenced delivery-plan block register needs.
  const planText = `# plan\n#### TASK-001: a\n#### TASK-002: b\n#### TASK-003: c\n#### TASK-004: d\n\n\`\`\`json delivery-plan\n${JSON.stringify(p)}\n\`\`\`\n`;
  writeFileSync(join(fx.repo, 'plan.md'), planText);
  execFileSync('git', ['-C', fx.repo, 'add', 'plan.md']);
  execFileSync('git', ['-C', fx.repo, 'commit', '-q', '-m', 'plan: register block'], { env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' } });

  const reg = run(fx.repo, ['plan', 'register', '--from', join(fx.repo, 'plan.md'), '--id', 'reg-1']);
  assert.equal(reg.code, 0, reg.stderr);
  const registered = JSON.parse(readFileSync(runPath(fx.repo, 'sec/run-1'), 'utf8'));

  const direct = deriveGitObservations({ repo: fx.repo, run: registered, head: fx.head, cutoff: '2026-12-31T00:00:00Z' });
  assert.ok(direct.records.length > 0);

  const bf1 = run(fx.repo, ['backfill', '--git', '--head', fx.head, '--cutoff', '2026-12-31T00:00:00Z']);
  assert.equal(bf1.code, 0, bf1.stderr);
  assert.match(bf1.stdout, new RegExp(`BACKFILL events=${direct.records.length} skipped=0 conflicts=0`));

  const bf2 = run(fx.repo, ['backfill', '--git', '--head', fx.head, '--cutoff', '2026-12-31T00:00:00Z']);
  assert.equal(bf2.code, 0, bf2.stderr);
  assert.match(bf2.stdout, new RegExp(`BACKFILL events=0 skipped=${direct.records.length} conflicts=0`));

  const rec = JSON.parse(readFileSync(runPath(fx.repo, 'sec/run-1'), 'utf8'));
  assert.equal(rec.backfill.head, fx.head);

  const rpt = JSON.parse(run(fx.repo, ['report', '--json', '--cutoff', '2026-12-31T00:00:00Z']).stdout);
  const taskAll = rpt.plans[0].metrics.flow.task.strata.all;
  assert.ok(taskAll.commit_to_done, 'commit_to_done measured from first_commit -> done (no dispatched events recorded)');
  assert.equal(taskAll.cycle_time, null, 'no dispatched events were ever observed -> no cycle_time');
});

// Review fix (F20, CLI level): every backfill user-input failure must exit 2 with a USAGE( prefix —
// previously only proven against deriveGitObservations directly, never through the CLI's own flag
// parsing/guards. Also proves --plan is routed through the same requireValue guard as --head.
test('F20: backfill --git input guards all exit 2 (USAGE) — --pr, missing/bare --head, unresolvable --head, invalid --since, bare --plan', () => {
  const repo = initRepo();
  run(repo, ['plan', 'register', '--from', writePlan(repo, plan()), '--id', 'reg-1']);
  git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'init'); // initRepo() itself makes no commit — need a resolvable HEAD
  const head = git(repo, 'rev-parse', 'HEAD');

  const neither = run(repo, ['backfill']);
  assert.equal(neither.code, 2, neither.stderr); assert.match(neither.stderr, /^USAGE\(backfill --git /);

  const both = run(repo, ['backfill', '--git', '--pr']);
  assert.equal(both.code, 2, both.stderr); assert.match(both.stderr, /^USAGE\(--git and --pr are exclusive/);

  const badJson = run(repo, ['backfill', '--pr', '--from-json', join(repo, 'nope.json')]);
  assert.equal(badJson.code, 2, badJson.stderr); assert.match(badJson.stderr, /^USAGE\(no such file/);

  const noHead = run(repo, ['backfill', '--git']);
  assert.equal(noHead.code, 2, noHead.stderr); assert.match(noHead.stderr, /^USAGE\(backfill needs --head/);

  const bareHead = run(repo, ['backfill', '--git', '--head']);
  assert.equal(bareHead.code, 2, bareHead.stderr); assert.match(bareHead.stderr, /^USAGE\(--head requires a value/);

  const badHead = run(repo, ['backfill', '--git', '--head', 'deadbeef']);
  assert.equal(badHead.code, 2, badHead.stderr); assert.match(badHead.stderr, /^USAGE\(head deadbeef not found/);

  const badSince = run(repo, ['backfill', '--git', '--head', head, '--since', 'not-a-date']);
  assert.equal(badSince.code, 2, badSince.stderr); assert.match(badSince.stderr, /^USAGE\(invalid --since/);

  const barePlan = run(repo, ['backfill', '--git', '--plan']);
  assert.equal(barePlan.code, 2, barePlan.stderr); assert.match(barePlan.stderr, /^USAGE\(--plan requires a value/);
});

// Minor: --dry-run prints WOULD lines (never EVENT/SKIP/ID-CONFLICT) and never writes run.backfill —
// a real backfill pass must still be required to actually record anything.
test('minor: backfill --git --dry-run prints WOULD lines and never writes run.backfill or ledger events', () => {
  const fx = buildFixtureRepo();
  const tasks = [
    { ref: 'TASK-001', branch: 'task/task-001' }, { ref: 'TASK-002', branch: 'task/task-002' },
    { ref: 'TASK-003', branch: 'task/task-003' }, { ref: 'TASK-004', branch: 'task/task-004' },
  ];
  const p = plan(1, tasks);
  p.observation_start = '2026-09-15T00:00:00Z';
  p.source_epoch = { from: '2026-09-15T00:00:00Z', until: null, integration_ref: 'main' };
  const planText = `# plan\n#### TASK-001: a\n#### TASK-002: b\n#### TASK-003: c\n#### TASK-004: d\n\n\`\`\`json delivery-plan\n${JSON.stringify(p)}\n\`\`\`\n`;
  writeFileSync(join(fx.repo, 'plan.md'), planText);
  execFileSync('git', ['-C', fx.repo, 'add', 'plan.md']);
  execFileSync('git', ['-C', fx.repo, 'commit', '-q', '-m', 'plan: register block'], { env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' } });
  const reg = run(fx.repo, ['plan', 'register', '--from', join(fx.repo, 'plan.md'), '--id', 'reg-1']);
  assert.equal(reg.code, 0, reg.stderr);
  const registeredCount = resolveObservations(fx.repo).active.length;

  const dry = run(fx.repo, ['backfill', '--git', '--head', fx.head, '--cutoff', '2026-12-31T00:00:00Z', '--dry-run']);
  assert.equal(dry.code, 0, dry.stderr);
  assert.match(dry.stdout, /^WOULD /m);
  assert.ok(!/^(EVENT|SKIP|ID-CONFLICT) /m.test(dry.stdout), 'dry-run never appends to the ledger');
  assert.match(dry.stdout, /BACKFILL events=0 /, 'dry-run counts nothing as actually appended');

  const rec = JSON.parse(readFileSync(runPath(fx.repo, 'sec/run-1'), 'utf8'));
  assert.equal(rec.backfill, undefined, 'dry-run never writes run.backfill');
  assert.equal(resolveObservations(fx.repo).active.length, registeredCount, 'dry-run leaves the ledger exactly as registration left it');
});

// F4: PR-mode backfill through the CLI — both shapes (task PR into a mission branch, mission PR into main), offline via --from-json.
test('backfill --pr --from-json: task PRs into the mission branch give task done, the mission PR gives landing; idempotent; --dry-run writes nothing; plan carries branch_map', () => {
  const repo = initRepo();
  const p = plan(1, [{ ref: 'T1.3' }, { ref: 'T1.4' }]); p.missions[0].ref = 'M1';
  p.branch_prefix = 'bookmark-polish'; p.branch_map = [{ pattern: '-m(?<m>\\d+)-t(?<t>\\d+)$', ref: 'T{m}.{t}' }, { pattern: '-m(?<m>\\d+)(?:-r\\d+)?$', ref: 'M{m}' }];
  assert.equal(run(repo, ['plan', 'register', '--from', writePlan(repo, p), '--id', 'reg-1']).code, 0);
  const rec = JSON.parse(readFileSync(runPath(repo, 'sec/run-1'), 'utf8')); assert.equal(rec.branch_prefix, 'bookmark-polish'); assert.equal(rec.branch_map.length, 2);
  const mk = (number, head, base, mergedAt) => ({ number, title: `PR ${number}`, headRefName: head, baseRefName: base, createdAt: '2026-09-17T00:00:00Z', mergedAt, mergeCommit: { oid: `sha${number}` }, url: `u${number}` });
  const f = join(repo, 'prs.json'); writeFileSync(f, JSON.stringify([mk(1, 'feat/bookmark-polish-m1-t3', 'feat/bookmark-polish-m1', '2026-09-18T10:00:00Z'), mk(2, 'feat/bookmark-polish-m1-t4', 'feat/bookmark-polish-m1', '2026-09-19T10:00:00Z'), mk(3, 'feat/bookmark-polish-m1', 'main', '2026-09-20T10:00:00Z'), mk(4, 'feat/unrelated', 'main', '2026-09-20T11:00:00Z')]));
  const before = resolveObservations(repo).active.length;
  const dry = run(repo, ['backfill', '--pr', '--from-json', f, '--cutoff', '2026-12-31T00:00:00Z', '--dry-run']);
  assert.equal(dry.code, 0, dry.stderr); assert.equal((dry.stdout.match(/^WOULD /gm) ?? []).length, 3); assert.match(dry.stdout, /NOTE PR #4/); assert.equal(resolveObservations(repo).active.length, before);
  const a = run(repo, ['backfill', '--pr', '--from-json', f, '--cutoff', '2026-12-31T00:00:00Z']);
  assert.equal(a.code, 0, a.stderr); assert.match(a.stdout, /BACKFILL events=3 skipped=0 conflicts=0/);
  const done = resolveObservations(repo).active.filter((o) => o.event === 'done');
  assert.deepEqual(done.map((o) => o.ref).sort(), ['M1', 'T1.3', 'T1.4']); assert.ok(done.every((o) => o.source === 'git' && /^pr:\d$/.test(o.source_record_id)));
  assert.match(run(repo, ['backfill', '--pr', '--from-json', f, '--cutoff', '2026-12-31T00:00:00Z']).stdout, /BACKFILL events=0 skipped=3 conflicts=0/);
});

// D4: `backfill --pr` reconciles its own prior output (a re-cut can change which PR is the first landing).
const prRec = (number, head, base, mergedAt, title = `PR ${number}`) => ({ number, title, headRefName: head, baseRefName: base, createdAt: '2026-09-17T00:00:00Z', mergedAt, mergeCommit: { oid: `sha${number}` }, url: `u${number}` });
const prSetup = (extra = {}) => {
  const repo = initRepo(); const p = plan(1, [{ ref: 'T1.1' }]); p.missions[0].ref = 'M1'; Object.assign(p, { branch_map: [{ pattern: 'new-era-m(?<m>\\d+)$', ref: 'M{m}' }] }, extra);
  assert.equal(run(repo, ['plan', 'register', '--from', writePlan(repo, p), '--id', 'reg-1']).code, 0);
  return { repo, p };
};
let recutN = 0;
const recut = (repo, p, patch) => { const v2 = { ...p, version: 2, ...patch }; const r = run(repo, ['plan', 'register', '--from', writePlan(repo, v2, `p${++recutN}.md`), '--id', `reg-r${recutN}`, '--at', `2026-09-2${recutN}T00:00:00Z`]); assert.equal(r.code, 0, r.stderr); };
const pr$ = (repo, prs, extra = []) => { const f = join(repo, 'prs.json'); writeFileSync(f, JSON.stringify(prs)); return run(repo, ['backfill', '--pr', '--from-json', f, ...extra]); };
const activePr = (repo) => resolveObservations(repo).active.filter((o) => o.source === 'git' && o.source_record_id.startsWith('pr:'));

test('D4: re-cut derives an earlier first landing (#267) than the one already recorded (#644) → the old one is retracted, zero conflicts, idempotent after', () => {
  const { repo, p } = prSetup();
  const late = prRec(644, 'feat/new-era-m1', 'main', '2026-09-25T00:00:00Z'), early = prRec(267, 'feat/old-era-m1', 'main', '2026-09-18T00:00:00Z');
  const a = pr$(repo, [late, early]); assert.match(a.stdout, /BACKFILL events=1 .*retracted=0/); assert.deepEqual(activePr(repo).map((o) => o.source_record_id), ['pr:644']);
  recut(repo, p, { branch_map: [{ pattern: '(?:new|old)-era-m(?<m>\\d+)$', ref: 'M{m}' }] });
  const dry = pr$(repo, [late, early], ['--dry-run']); assert.match(dry.stdout, /^WOULD-RETRACT .*pr%3A644/m); assert.deepEqual(activePr(repo).map((o) => o.source_record_id), ['pr:644'], 'dry-run writes nothing');
  const b = pr$(repo, [late, early]); assert.equal(b.code, 0, b.stderr); assert.match(b.stdout, /BACKFILL events=1 .*conflicts=0.*retracted=1/);
  const res = resolveObservations(repo); assert.equal(res.conflicts.length, 0); assert.deepEqual(activePr(repo).map((o) => o.source_record_id), ['pr:267']);
  assert.match(pr$(repo, [late, early]).stdout, /BACKFILL events=0 skipped=1 conflicts=0.*retracted=0/, 'second run retracts nothing');
});
test('D4: an association that disappears (title-matched before a branch_prefix re-cut) is retracted; cli observations are never touched', () => {
  const { repo, p } = prSetup({ branch_map: [] });
  assert.equal(run(repo, ['event', 'T1.1', 'dispatched', '--id', 'd1', '--at', '2026-09-17T00:00:00Z']).code, 0);
  const cliBefore = resolveObservations(repo).active.filter((o) => o.source === 'cli').map((o) => o.observation_id).sort();
  const stray = prRec(476, 'chore/board-replay-a-buffering-carry', 'main', '2026-09-25T00:00:00Z', 'board: sec M1 carry');
  pr$(repo, [stray]); assert.deepEqual(activePr(repo).map((o) => o.ref), ['M1']);
  recut(repo, p, { branch_prefix: ['lm-deferred'] });
  const r = pr$(repo, [stray]); assert.match(r.stdout, /BACKFILL events=0 .*retracted=1/); assert.deepEqual(activePr(repo), []);
  assert.deepEqual(resolveObservations(repo).active.filter((o) => o.source === 'cli').map((o) => o.observation_id).sort(), cliBefore);
});
// A PR links to one plan: every registered plan is asked, and a title ref needs its campaign.
const opsPlan = (repo) => { const o = { ...plan(1, [{ ref: 'T1.1' }]), campaign_id: 'ops', campaign: { ref: 'ops' } }; o.missions[0].ref = 'M1'; const r = run(repo, ['plan', 'register', '--from', writePlan(repo, o, 'ops.md'), '--id', 'reg-ops']); assert.equal(r.code, 0, r.stderr); };
test('backfill --pr: an ambiguous or anchorless PR writes nothing; an item with no prior done event gets one', () => {
  const { repo } = prSetup(); opsPlan(repo);
  assert.deepEqual(resolveObservations(repo).active.filter((o) => o.event === 'done'), []);
  const r = pr$(repo, [prRec(10, 'chore/x', 'main', '2026-09-25T00:00:00Z', 'sec ops: M1 carry'), prRec(11, 'chore/y', 'main', '2026-09-25T00:00:00Z', 'M1 carry'), prRec(12, 'feat/new-era-m1', 'main', '2026-09-25T00:00:00Z')], ['--plan', 'sec/run-1']);
  assert.equal(r.code, 0, r.stderr); assert.match(r.stdout, /BACKFILL events=1 /);
  assert.match(r.stdout, /NOTE PR #10 .*matches items in 2 plans: ops\/run-1 M1, sec\/run-1 M1/); assert.match(r.stdout, /NOTE PR #11 .*title names M1 but not campaign sec/);
  assert.deepEqual(resolveObservations(repo).active.filter((o) => o.event === 'done').map((o) => [o.plan, o.ref, o.source_record_id]), [['sec/run-1', 'M1', 'pr:12']]);
});
test('backfill --pr: a full rerun retracts an earlier inferred event that is now ambiguous; --dry-run lists it first', () => {
  const { repo } = prSetup();
  const stray = prRec(20, 'chore/x', 'main', '2026-09-25T00:00:00Z', 'sec ops: M1 carry');
  assert.match(pr$(repo, [stray]).stdout, /BACKFILL events=1 /); assert.deepEqual(activePr(repo).map((o) => o.source_record_id), ['pr:20']);
  opsPlan(repo);
  const dry = pr$(repo, [stray], ['--plan', 'sec/run-1', '--dry-run']); assert.match(dry.stdout, /^WOULD-RETRACT .*pr%3A20/m); assert.equal(activePr(repo).length, 1);
  const r = pr$(repo, [stray], ['--plan', 'sec/run-1']); assert.equal(r.code, 0, r.stderr); assert.match(r.stdout, /BACKFILL events=0 .*retracted=1/); assert.deepEqual(activePr(repo), []);
});
test('D4: with --since or --cutoff reconciliation is skipped with a NOTE; a retracted observation whose PR associates again is revived', () => {
  const { repo, p } = prSetup();
  const pr1 = prRec(5, 'feat/new-era-m1', 'main', '2026-09-25T00:00:00Z'); pr$(repo, [pr1]);
  recut(repo, p, { branch_map: [] });
  for (const flag of [['--since', '2026-09-01T00:00:00Z'], ['--cutoff', '2026-12-31T00:00:00Z']]) { const s = pr$(repo, [pr1], flag); assert.match(s.stdout, /NOTE .*reconciliation skipped/); assert.match(s.stdout, /retracted=0/); assert.equal(activePr(repo).length, 1); }
  assert.match(pr$(repo, [pr1]).stdout, /retracted=1/); assert.equal(activePr(repo).length, 0);
  recut(repo, { ...p, version: 2 }, { version: 3, branch_map: [{ pattern: 'new-era-m(?<m>\\d+)$', ref: 'M{m}' }] });
  const back = pr$(repo, [pr1]); assert.match(back.stdout, /BACKFILL events=1 /); assert.equal(activePr(repo).length, 1, 'revived at a higher revision');
  assert.equal(resolveObservations(repo).conflicts.length, 0);
});
test('D4: a gh PR list that reaches the --limit cap may be truncated, so reconciliation is skipped rather than retracting valid observations', async () => {
  const { repo, p } = prSetup();
  const pr1 = prRec(5, 'feat/new-era-m1', 'main', '2026-09-25T00:00:00Z'); pr$(repo, [pr1]);
  recut(repo, p, { branch_map: [] });
  const filler = Array.from({ length: PR_LIMIT }, (_, i) => prRec(10000 + i, `feat/unrelated-${i}`, 'main', '2026-09-26T00:00:00Z'));
  let buf = ''; const sink = { write: (s) => { buf += s; } };
  const code = await main(['backfill', '--pr'], { repo, stdout: sink, stderr: sink, env: { ...process.env }, gh: () => JSON.stringify(filler) });
  assert.equal(code, 0); assert.match(buf, /NOTE reconciliation skipped: .*limit/); assert.match(buf, /retracted=0/); assert.equal(activePr(repo).length, 1, 'the earlier observation survives');
});

// A consumer project, 2026-10-08: no orchestrator ever ran `session set`, so 8 of 9 plans captured no dispatch. Registering from inside
// Claude Code now binds the calling session; outside it, a NOTE names the command.
test('plan register binds the calling Claude session (--no-bind opts out; no session → NOTE); session set defaults to it', () => {
  const repo = initRepo(), sess = (id) => join(deliveryDir(repo), 'sessions', `claude%3A${id}.json`);
  const bound = run(repo, ['plan', 'register', '--from', writePlan(repo, plan()), '--id', 'reg-1'], { env: { CLAUDE_CODE_SESSION_ID: 'orch-1' } });
  assert.equal(bound.code, 0, bound.stderr); assert.match(bound.stdout, /^SESSION claude:orch-1 -> sec\/run-1$/m);
  assert.equal(JSON.parse(readFileSync(sess('orch-1'), 'utf8')).plan, 'sec/run-1');
  const retry = run(repo, ['plan', 'register', '--from', writePlan(repo, plan()), '--id', 'reg-1'], { env: { CLAUDE_CODE_SESSION_ID: 'orch-2' } });
  assert.match(retry.stdout, /\(retry\)/); assert.match(retry.stdout, /^SESSION claude:orch-2 -> sec\/run-1$/m);
  const optOut = run(repo, ['plan', 'register', '--from', writePlan(repo, plan()), '--id', 'reg-1', '--no-bind'], { env: { CLAUDE_CODE_SESSION_ID: 'orch-3' } });
  assert.equal(optOut.code, 0); assert.ok(!existsSync(sess('orch-3'))); assert.doesNotMatch(optOut.stdout, /SESSION|NOTE/);
  const outside = run(repo, ['plan', 'register', '--from', writePlan(repo, plan()), '--id', 'reg-1']);
  assert.match(outside.stdout, /^NOTE session not bound .*session set --plan sec\/run-1$/m);
  // session set: host/session from the env, run positional.
  const set = run(repo, ['session', 'set', 'sec/run-1'], { env: { CLAUDE_CODE_SESSION_ID: 'orch-4' } });
  assert.equal(set.code, 0, set.stderr); assert.match(set.stdout, /^SESSION claude:orch-4 -> sec\/run-1$/m);
  assert.equal(run(repo, ['session', 'set', '--plan', 'sec/run-1']).code, 2); // no session anywhere → USAGE
});

test('plan close/show accept the run positionally; status/report flag an open plan whose items are all finished', () => {
  const repo = initRepo();
  run(repo, ['plan', 'register', '--from', writePlan(repo, plan()), '--id', 'reg-1']);
  run(repo, ['plan', 'register', '--from', writePlan(repo, { ...plan(), run_id: 'run-2' }, 'p2.md'), '--id', 'reg-2']);
  assert.equal(run(repo, ['plan', 'close']).code, 2); // two open plans, none named → AMBIGUOUS-PLAN
  assert.equal(JSON.parse(run(repo, ['plan', 'show', 'sec/run-2']).stdout).run, 'sec/run-2');
  for (const [ref, id] of [['TASK-001', 'd1'], ['TASK-002', 'd2']]) assert.equal(run(repo, ['event', ref, 'done', '--plan', 'sec/run-1', '--at', '2026-09-16T10:00:00Z', '--id', id]).code, 0);
  const st = run(repo, ['status', '--plan', 'sec/run-1']).stdout;
  assert.match(st, /still open — once it has landed, close it: delivery\.mjs plan close sec\/run-1/);
  assert.doesNotMatch(run(repo, ['status', '--plan', 'sec/run-2']).stdout, /plan close/);
  assert.match(run(repo, ['report', '--plan', 'sec/run-1']).stdout, /plan close sec\/run-1/);
  const closed = run(repo, ['plan', 'close', 'sec/run-1']);
  assert.equal(closed.code, 0, closed.stderr); assert.match(closed.stdout, /PLAN sec\/run-1 status=closed/);
  assert.doesNotMatch(run(repo, ['status', '--plan', 'sec/run-1']).stdout, /plan close/);
});

// A consumer project, 2026-10-08: an infra task landed no commit; `done --sha <main HEAD>` took an unrelated earlier merge's time,
// four minutes before the task's own dispatch.
test('event done: a sha that predates the item\'s first dispatch is rejected; no --sha stamps now; an --at correction is allowed', () => {
  const repo = initRepo();
  const old = commitAt(repo, 'unrelated earlier merge', '2026-09-16T09:00:00Z');
  run(repo, ['plan', 'register', '--from', writePlan(repo, plan()), '--id', 'reg-1']);
  assert.equal(run(repo, ['event', 'TASK-001', 'dispatched', '--at', '2026-09-16T10:00:00Z', '--id', 'd1']).code, 0);
  const bad = run(repo, ['event', 'TASK-001', 'done', '--sha', old, '--id', 'f1']);
  assert.equal(bad.code, 2); assert.match(bad.stderr, /TASK-001 done: commit [0-9a-f]{12} \(2026-09-16T09:00:00\.000Z\) predates its first dispatch \(2026-09-16T10:00:00\.000Z\).*omit --sha/);
  const corrected = run(repo, ['event', 'TASK-001', 'done', '--sha', old, '--at', '2026-09-16T11:00:00Z', '--revision', '1', '--id', 'f1']);
  assert.equal(corrected.code, 0, corrected.stderr);
  const noSha = run(repo, ['event', 'TASK-002', 'dispatched', '--at', '2026-09-16T10:00:00Z', '--id', 'd2']);
  assert.equal(noSha.code, 0);
  const done2 = run(repo, ['event', 'TASK-002', 'done', '--id', 'f2']);
  assert.equal(done2.code, 0, done2.stderr); assert.match(done2.stdout, /^EVENT \S+ 20\d\d-/m);
  const fresh = commitAt(repo, 'TASK-002 merge', '2026-09-16T12:00:00Z'); // a sha after the dispatch still passes
  run(repo, ['plan', 'register', '--from', writePlan(repo, { ...plan(), run_id: 'run-2' }, 'p2.md'), '--id', 'reg-2']);
  run(repo, ['event', 'TASK-001', 'dispatched', '--plan', 'sec/run-2', '--at', '2026-09-16T11:00:00Z', '--id', 'd3']);
  assert.equal(run(repo, ['event', 'TASK-001', 'done', '--plan', 'sec/run-2', '--sha', fresh, '--id', 'f3']).code, 0);
});

test('retract --agent withdraws every observation of a misattributed hook dispatch; --observation one; --dry-run writes nothing', () => {
  const repo = initRepo();
  run(repo, ['plan', 'register', '--from', writePlan(repo, plan()), '--id', 'reg-1']);
  const id = (ev) => `hook:claude%3As1%3Aag-1:sec%2Frun-1%2Ftask-task-002:${ev}`;
  const hookRec = (event, at) => ({ v: 2, at, recorded_at: at, user: 't', host: 'claude', plan: 'sec/run-1', item_id: 'sec/run-1/task-task-002', ref: 'TASK-002', level: 'task', event, transition_id: `sec/run-1/task-task-002/${event}/ag-1`, source: 'hook', source_record_id: 'claude:s1:ag-1', observation_id: id(event), revision: 0, status: 'active', basis: 'observed', session: 's1', agentId: 'ag-1', role: 'js-dev', label: 'TASK-002 build', raw: null, meta: { stage: 'build', version: 1 } });
  writeFileSync(join(deliveryDir(repo), 'events-hookfixture.jsonl'), `${JSON.stringify(hookRec('dispatched', '2026-09-16T09:00:00.000Z'))}\n${JSON.stringify(hookRec('dispatch_ended', '2026-09-16T09:30:00.000Z'))}\n`);
  const status = () => run(repo, ['status']).stdout;
  assert.match(status(), /open TASK-002/);
  assert.equal(run(repo, ['retract']).code, 2);
  assert.equal(run(repo, ['retract', '--agent', 'nobody']).code, 2);
  const dry = run(repo, ['retract', '--agent', 'ag-1', '--dry-run']);
  assert.match(dry.stdout, /WOULD-RETRACT .*dispatched/); assert.match(dry.stdout, /RETRACTED 0 \(dry-run\)/); assert.match(status(), /open TASK-002/);
  const one = run(repo, ['retract', '--observation', id('dispatch_ended')]);
  assert.equal(one.code, 0, one.stderr); assert.match(one.stdout, /RETRACTED 1/);
  const all = run(repo, ['retract', '--agent', 'ag-1']);
  assert.equal(all.code, 0, all.stderr); assert.match(all.stdout, /RETRACT \S+ TASK-002 dispatched rev=1/); assert.match(all.stdout, /RETRACTED 1/);
  assert.doesNotMatch(status(), /open TASK-002/);
});

test('event defect_found/defect_fixed: free-form tracker id, stage/severity validated, identity per (item, event, defect), idempotent retry, any item state', () => {
  const repo = initRepo();
  run(repo, ['plan', 'register', '--from', writePlan(repo, plan()), '--id', 'reg-1']);
  assert.equal(run(repo, ['event', 'TASK-001', 'done', '--at', '2026-09-16T10:00:00Z', '--id', 'done-1']).code, 0);
  // Recorded on the causing item even after it is done; no --id needed (the defect id is the retry token).
  const f = run(repo, ['event', 'TASK-001', 'defect_found', '--defect', 'PROJ-123/a', '--found-stage', 'qa', '--severity', 'major', '--found-by', 'qa run 7', '--at', '2026-09-17T09:00:00Z', '--note', 'login 500']);
  assert.equal(f.code, 0, f.stderr); assert.match(f.stdout, /^EVENT cli:PROJ-123%2Fa:sec%2Frun-1%2Ftask-task-001:defect_found 2026-09-17T09:00:00.000Z/);
  const rec = resolveObservations(repo).active.find((o) => o.event === 'defect_found');
  assert.equal(rec.transition_id, 'sec/run-1/task-task-001/defect_found/PROJ-123%2Fa', 'the defect id is encoded into the transition, never parsed');
  assert.deepEqual({ defect: rec.meta.defect, found_stage: rec.meta.found_stage, severity: rec.meta.severity, found_by: rec.meta.found_by, note: rec.meta.note }, { defect: 'PROJ-123/a', found_stage: 'qa', severity: 'major', found_by: 'qa run 7', note: 'login 500' });
  assert.match(run(repo, ['event', 'TASK-001', 'defect_found', '--defect', 'PROJ-123/a', '--found-stage', 'qa', '--severity', 'major', '--found-by', 'qa run 7', '--at', '2026-09-17T09:00:00Z', '--note', 'login 500']).stdout, /^SKIP/, 'same command twice → SKIP');
  // Without --at the first record's clock is kept, so a plain retry is still a SKIP rather than a new clock.
  const g = run(repo, ['event', 'TASK-002', 'defect_found', '--defect', 'GH-7', '--found-stage', 'review']);
  assert.equal(g.code, 0, g.stderr);
  const again = run(repo, ['event', 'TASK-002', 'defect_found', '--defect', 'GH-7', '--found-stage', 'review']);
  assert.equal(again.code, 0, again.stderr); assert.match(again.stdout, /^SKIP/);
  const g7 = resolveObservations(repo).active.find((o) => o.meta.defect === 'GH-7'); assert.equal(g7.meta.severity, null); assert.equal(g7.meta.found_by, null);
  // A re-rated defect under the same id is a correction (--revision), not a retry.
  assert.match(run(repo, ['event', 'TASK-002', 'defect_found', '--defect', 'GH-7', '--found-stage', 'review', '--severity', 'critical']).stderr, /^ID-CONFLICT/);
  assert.equal(run(repo, ['event', 'TASK-002', 'defect_found', '--defect', 'GH-7', '--found-stage', 'review', '--severity', 'critical', '--revision', '1']).code, 0);
  // Usage errors.
  assert.match(run(repo, ['event', 'TASK-001', 'defect_found', '--found-stage', 'qa']).stderr, /^USAGE\(defect_found needs --defect/);
  assert.match(run(repo, ['event', 'TASK-001', 'defect_found', '--defect']).stderr, /^USAGE\(--defect requires a value/);
  assert.match(run(repo, ['event', 'TASK-001', 'defect_found', '--defect', 'X-1']).stderr, /^USAGE\(defect_found needs --found-stage build\|review\|qa\|gate\|demo\|user/);
  assert.match(run(repo, ['event', 'TASK-001', 'defect_found', '--defect', 'X-1', '--found-stage', 'prod']).stderr, /^USAGE\(invalid --found-stage prod/);
  assert.match(run(repo, ['event', 'TASK-001', 'defect_found', '--defect', 'X-1', '--found-stage', 'qa', '--severity', 'blocker']).stderr, /^USAGE\(invalid --severity blocker/);
  assert.match(run(repo, ['event', 'TASK-001', 'defect_fixed', '--defect', 'X-1', '--found-stage', 'qa']).stderr, /^USAGE\(--found-stage\/--severity\/--found-by belong to defect_found/);
  assert.match(run(repo, ['event', 'TASK-001', 'done']).stderr, /^USAGE\(event <ref> <event> --id/, 'other events still need --id');
  // defect_fixed: needs an active defect_found for that id on that item, and not before it.
  assert.match(run(repo, ['event', 'TASK-001', 'defect_fixed', '--defect', 'GH-999']).stderr, /^INVALID-TRANSITION\(TASK-001: defect_fixed GH-999 has no defect_found on this item/);
  assert.match(run(repo, ['event', 'TASK-002', 'defect_fixed', '--defect', 'PROJ-123/a']).stderr, /^INVALID-TRANSITION/, 'found on another item');
  assert.match(run(repo, ['event', 'TASK-001', 'defect_fixed', '--defect', 'PROJ-123/a', '--at', '2026-09-17T08:00:00Z']).stderr, /^INVALID-TRANSITION\(TASK-001: defect_fixed PROJ-123\/a \(2026-09-17T08:00:00.000Z\) precedes its defect_found \(2026-09-17T09:00:00.000Z\)/);
  const sha = commitAt(repo, 'fix login', '2026-09-18T10:00:00Z');
  const fx = run(repo, ['event', 'TASK-001', 'defect_fixed', '--defect', 'PROJ-123/a', '--sha', sha]);
  assert.equal(fx.code, 0, fx.stderr); assert.match(fx.stdout, /^EVENT cli:PROJ-123%2Fa:sec%2Frun-1%2Ftask-task-001:defect_fixed 2026-09-18T10:00:00.000Z/);
  assert.match(run(repo, ['event', 'TASK-001', 'defect_fixed', '--defect', 'PROJ-123/a', '--sha', sha]).stdout, /^SKIP/);
  const fixed = resolveObservations(repo).active.find((o) => o.event === 'defect_fixed'); assert.equal(fixed.meta.git_sha, sha); assert.equal(fixed.meta.defect, 'PROJ-123/a');
  // Defect events never change state: TASK-001 is still done, a later cancel is still refused, a defect on a cancelled item is accepted.
  assert.match(run(repo, ['event', 'TASK-001', 'cancelled', '--id', 'c1']).stderr, /^INVALID-TRANSITION/);
  assert.equal(run(repo, ['event', 'TASK-002', 'cancelled', '--id', 'c2', '--at', '2026-09-17T12:00:00Z']).code, 0);
  assert.equal(run(repo, ['event', 'TASK-002', 'defect_found', '--defect', 'GH-8', '--found-stage', 'user', '--at', '2026-09-18T12:00:00Z']).code, 0);
  // A mission ref is allowed (cause known only at mission level).
  assert.equal(run(repo, ['event', 'G1', 'defect_found', '--defect', 'GH-9', '--found-stage', 'demo', '--at', '2026-09-18T12:00:00Z']).code, 0);
});

test('event --from: defect and block rows are accepted like any other event (fix validated against the same batch)', () => {
  const repo = initRepo();
  run(repo, ['plan', 'register', '--from', writePlan(repo, plan()), '--id', 'reg-1']);
  const f = join(repo, 'ev.jsonl');
  writeFileSync(f, [
    { ref: 'TASK-001', event: 'blocked', at: '2026-09-16T09:00:00Z', id: 'b1' },
    { ref: 'TASK-001', event: 'unblocked', at: '2026-09-16T10:00:00Z', id: 'u1' },
    { ref: 'TASK-001', event: 'defect_found', defect: 'BUG-7', found_stage: 'gate', severity: 'minor', found_by: 'gate', at: '2026-09-16T11:00:00Z' },
    { ref: 'TASK-001', event: 'defect_fixed', defect: 'BUG-7', at: '2026-09-16T12:00:00Z' },
    { ref: 'TASK-001', event: 'defect_fixed', defect: 'BUG-8', at: '2026-09-16T12:00:00Z' },
  ].map((j) => JSON.stringify(j)).join('\n') + '\n');
  const r = run(repo, ['event', '--from', f]);
  assert.equal(r.code, 2); assert.match(r.stdout, /EVENTS appended=4 skipped=0 conflicts=0 invalid=1/); assert.match(r.stderr, /line 5: INVALID-TRANSITION\(TASK-001: defect_fixed BUG-8 has no defect_found/);
  const d = resolveObservations(repo).active.find((o) => o.event === 'defect_found');
  assert.equal(d.meta.found_stage, 'gate'); assert.equal(d.meta.severity, 'minor'); assert.equal(d.meta.found_by, 'gate'); assert.equal(d.source_record_id, 'BUG-7');
  assert.match(run(repo, ['event', '--from', f]).stdout, /EVENTS appended=0 skipped=4/, 'a re-run of the batch is idempotent');
});

test('defect review fixes: same-instant batch found+fixed is fixed (B1); a found correction past its fix is refused (B2); re-cut-removed item (T8); retry across a reopen SKIPs (T9)', async () => {
  const { assemble } = await import('./lib/report.mjs');
  const repo = initRepo();
  run(repo, ['plan', 'register', '--from', writePlan(repo, plan()), '--id', 'reg-1']);
  // B1: batch rows without `at` share one `now`; the fix must still attach to its defect.
  const f = join(repo, 'ev.jsonl');
  writeFileSync(f, [{ ref: 'TASK-001', event: 'defect_found', defect: 'BUG-1', found_stage: 'qa' }, { ref: 'TASK-001', event: 'defect_fixed', defect: 'BUG-1' }].map((j) => JSON.stringify(j)).join('\n') + '\n');
  const b = run(repo, ['event', '--from', f]); assert.equal(b.code, 0, b.stderr); assert.match(b.stdout, /EVENTS appended=2/);
  const [x, y] = resolveObservations(repo).active.filter((o) => o.meta.defect === 'BUG-1'); assert.equal(x.at, y.at, 'same instant');
  const doc = assemble(repo, { now: Date.now() + 1000 });
  const d = doc.plans[0].items.find((i) => i.ref === 'TASK-001').defects[0];
  assert.equal(d.fixed_at, d.found_at, 'fixed, time to restore 0'); assert.equal(doc.envelope.coverage.orphan_defect_fixes, 0);
  // B2: a defect_found correction may not move the defect past its own active fix.
  assert.equal(run(repo, ['event', 'TASK-002', 'defect_found', '--defect', 'BUG-2', '--found-stage', 'qa', '--at', '2026-09-17T09:00:00Z']).code, 0);
  assert.equal(run(repo, ['event', 'TASK-002', 'defect_fixed', '--defect', 'BUG-2', '--at', '2026-09-18T10:00:00Z']).code, 0);
  const late = run(repo, ['event', 'TASK-002', 'defect_found', '--defect', 'BUG-2', '--found-stage', 'qa', '--at', '2026-09-18T11:00:00Z', '--revision', '1']);
  assert.equal(late.code, 2); assert.match(late.stderr, /^INVALID-TRANSITION\(TASK-002: defect_found BUG-2 \(2026-09-18T11:00:00.000Z\) would follow its defect_fixed \(2026-09-18T10:00:00.000Z\)/);
  assert.equal(run(repo, ['event', 'TASK-002', 'defect_found', '--defect', 'BUG-2', '--found-stage', 'qa', '--at', '2026-09-18T10:00:00Z', '--revision', '1']).code, 0, 'a correction up to the fix instant is fine');
  // T9: done → found → reopened → the same found again is a SKIP.
  assert.equal(run(repo, ['event', 'TASK-001', 'done', '--at', '2026-09-16T10:00:00Z', '--id', 'done-1']).code, 0);
  assert.equal(run(repo, ['event', 'TASK-001', 'defect_found', '--defect', 'BUG-3', '--found-stage', 'user']).code, 0);
  assert.equal(run(repo, ['event', 'TASK-001', 'reopened', '--id', 'reo-1']).code, 0);
  assert.match(run(repo, ['event', 'TASK-001', 'defect_found', '--defect', 'BUG-3', '--found-stage', 'user']).stdout, /^SKIP/);
  // T8: an item removed from scope by a re-cut is still a valid cause, without --allow-cancelled.
  const v2 = plan(2, [{ ref: 'TASK-001', class: 'S', branch: 'task/task-001', estimate: EST }]);
  assert.equal(run(repo, ['plan', 'register', '--from', writePlan(repo, v2, 'p2.md'), '--id', 'reg-2', '--at', '2026-09-19T00:00:00Z']).code, 0);
  assert.match(run(repo, ['event', 'TASK-002', 'done', '--id', 'z']).stderr, /--allow-cancelled/, 'other events still need the flag');
  const rm = run(repo, ['event', 'TASK-002', 'defect_found', '--defect', 'BUG-4', '--found-stage', 'user']);
  assert.equal(rm.code, 0, rm.stderr);
});

test('a plan of product-management or security-testing admits their agents and works end to end with the CLI', () => {
  for (const [factory, role] of [['security-testing', 'security-lead'], ['product-management', 'product-owner']]) {
    const repo = initRepo(); installAgent(repo, 'security-lead'); installAgent(repo, 'product-owner'); installAgent(repo, 'js-dev');
    const p = plan(1, [{ ref: 'TASK-001' }]); p.factory = factory; writePlan(repo, p);
    const reg = run(repo, ['plan', 'register', '--from', 'plan.md', '--id', 'reg-1', '--created-at', '2026-09-16T08:00:00Z']);
    assert.equal(reg.code, 0, reg.stderr); assert.match(reg.stdout, /PLAN sec\/run-1/);
    const show = JSON.parse(run(repo, ['plan', 'show', '--plan', 'sec/run-1']).stdout);
    assert.deepEqual([show.factory, show.roster.factories, show.roster.agents, show.added.roles], [factory, [factory], [], { [role]: factory }]);
    assert.equal(run(repo, ['event', 'TASK-001', 'dispatched', '--id', 'd1', '--at', '2026-09-16T09:00:00Z']).code, 0);
    assert.equal(run(repo, ['event', 'TASK-001', 'done', '--id', 'f1', '--at', '2026-09-16T11:00:00Z']).code, 0);
    const doc = JSON.parse(run(repo, ['report', '--json', '--cutoff', '2026-09-17T00:00:00Z']).stdout);
    assert.equal(doc.plans[0].metrics.flow.task.strata.all.cycle_time.min, 7200);
    const status = run(repo, ['status']); assert.equal(status.code, 0); assert.doesNotMatch(status.stdout, /ROSTER/);
    assert.ok(run(repo, ['doctor']).stdout.split('\n').includes('roster: sec/run-1 valid'));
    assert.equal(run(repo, ['plan', 'roster', '--plan', 'sec/run-1', '--agents', role]).code, 0);
    assert.equal(run(repo, ['plan', 'roster', '--plan', 'sec/run-1', '--agents', 'js-dev']).code, 2, 'an agent of a factory that takes no part is refused');
  }
});
test('a plan saved before its agents could take part: status and doctor name them, and plan roster repairs it', () => {
  const repo = initRepo(); installAgent(repo, 'security-lead');
  const p = plan(1, [{ ref: 'TASK-001' }]); p.factory = 'security-testing'; writePlan(repo, p);
  assert.equal(run(repo, ['plan', 'register', '--from', 'plan.md', '--id', 'reg-1', '--created-at', '2026-09-16T08:00:00Z']).code, 0);
  const { added, ...old } = JSON.parse(readFileSync(runPath(repo, 'sec/run-1'), 'utf8')); writeFileSync(runPath(repo, 'sec/run-1'), JSON.stringify(old));
  const NEWS = 'sec/run-1 does not admit security-lead: no work of these agents is recorded on it. Run `plan roster --plan sec/run-1`';
  assert.ok(run(repo, ['status']).stdout.split('\n').includes(`ROSTER ${NEWS}`), run(repo, ['status']).stdout);
  assert.ok(run(repo, ['doctor']).stdout.split('\n').includes(`roster: ${NEWS}`), run(repo, ['doctor']).stdout);
  const fix = run(repo, ['plan', 'roster', '--plan', 'sec/run-1']); assert.equal(fix.code, 0, fix.stderr); assert.equal(fix.stdout, 'PLAN sec/run-1 roster=security-lead\n');
  assert.doesNotMatch(run(repo, ['status']).stdout, /ROSTER/);
});
test('a factory of the project as the second factory: registered before its agent exists, refreshed after', () => {
  const repo = initRepo(); installAgent(repo, 'js-dev');
  writeFileSync(join(repo, 'p.json'), JSON.stringify({ factories: [{ name: 'data-team', owner: 'T', roles: ['etl-dev'] }] })); assert.equal(run(repo, ['profile', 'set', '--from', 'p.json']).code, 0);
  const file = runPath(repo, 'sec/run-1'), saved = () => JSON.parse(readFileSync(file, 'utf8')), register = (v, factories) => { writePlan(repo, plan(v, [{ ref: `TASK-00${v}` }])); const r = spawnSync('node', [CLI, 'plan', 'register', '--from', 'plan.md', '--id', `reg-${v}`, ...(v > 1 ? ['--at', `2026-09-1${6 + v}T00:00:00Z`] : ['--created-at', '2026-09-16T08:00:00Z']), '--factories', factories], { cwd: repo, encoding: 'utf8', env: { ...process.env, CLAUDE_CODE_SESSION_ID: '' } }); assert.equal(r.status, 0, r.stderr); return r; };
  assert.match(register(1, 'feature-development,data-team').stderr, /^WARN ROSTER-EMPTY: the plan admits no agent of data-team\./);
  installAgent(repo, 'etl-dev'); assert.match(run(repo, ['status']).stdout, /^ROSTER sec\/run-1 does not admit etl-dev:/m);
  assert.equal(run(repo, ['plan', 'roster', '--plan', 'sec/run-1']).stdout, 'PLAN sec/run-1 roster=etl-dev,js-dev\n');
  assert.equal(register(2, 'feature-development,data-team').stderr, ''); assert.deepEqual(saved().added, { factories: ['data-team'], roles: { 'etl-dev': 'data-team' } });
  register(3, 'feature-development'); assert.equal(saved().added, undefined, 'the factories of a version are the ones it names'); assert.doesNotMatch(run(repo, ['status']).stdout, /ROSTER/);
});
test('a plan whose own factory is one of the project', () => {
  const repo = initRepo(); installAgent(repo, 'etl-dev'); const p = plan(1, [{ ref: 'TASK-001' }]); p.factory = 'data-team'; writePlan(repo, p);
  const args = ['plan', 'register', '--from', 'plan.md', '--id', 'reg-1', '--created-at', '2026-09-16T08:00:00Z'];
  const no = run(repo, args); assert.equal(no.code, 2); assert.match(no.stderr, /factory must be .*security-testing/);
  mkdirSync(join(repo, '.agents'), { recursive: true }); writeFileSync(join(repo, '.agents', 'sdlc-skills.lock.json'), JSON.stringify({ v: 1, factories: ['data-team'], roles: { claude: { 'etl-dev': { factory: 'data-team', version: '1' } } } }));
  const yes = run(repo, args); assert.equal(yes.code, 0, yes.stderr); assert.equal(run(repo, ['status']).code, 0); assert.ok(run(repo, ['doctor']).stdout.split('\n').includes('roster: sec/run-1 valid'));
});
test('plan register: one WARN ROSTER-EMPTY line when no agent of a mapped participating factory is installed; none when one is', () => {
  // With an empty roster the dispatch hook records nothing and the budget guard checks nothing, and neither says so.
  const register = (agents, factory = 'feature-development') => {
    const repo = initRepo(); for (const a of agents) installAgent(repo, a);
    const p = plan(1, [{ ref: 'TASK-001' }]); p.factory = factory; writePlan(repo, p);
    return spawnSync('node', [CLI, 'plan', 'register', '--from', 'plan.md', '--id', 'reg-1', '--created-at', '2026-09-16T08:00:00Z'], { cwd: repo, encoding: 'utf8', env: { ...process.env, CLAUDE_CODE_SESSION_ID: '' } });
  };
  const WARN = "WARN ROSTER-EMPTY: the plan admits no agent of feature-development. It is registered; the dispatch hook records no dispatch and the budget guard checks none until one is installed and `plan roster` is run again.\n";
  const none = register([]); assert.equal(none.status, 0, none.stderr); assert.equal(none.stderr, WARN);
  const other = register(['security-lead']); assert.equal(other.status, 0, other.stderr); assert.equal(other.stderr, WARN, 'an agent of another factory does not count');
  const one = register(['js-dev']); assert.equal(one.status, 0, one.stderr); assert.equal(one.stderr, '');
  const other2 = register([], 'security-testing'); assert.equal(other2.status, 0, other2.stderr); assert.equal(other2.stderr, WARN.replace('feature-development', 'security-testing'));
});
test('plan register: two factories, one without an agent, and a name nobody knows', () => {
  const register = (factories) => {
    const repo = initRepo(); installAgent(repo, 'js-dev'); writePlan(repo, plan(1, [{ ref: 'TASK-001' }]));
    return spawnSync('node', [CLI, 'plan', 'register', '--from', 'plan.md', '--id', 'reg-1', '--created-at', '2026-09-16T08:00:00Z', '--factories', factories], { cwd: repo, encoding: 'utf8', env: { ...process.env, CLAUDE_CODE_SESSION_ID: '' } });
  };
  const some = register('feature-development,security-testing'); assert.equal(some.status, 0, some.stderr);
  assert.equal(some.stderr, 'WARN ROSTER-EMPTY: the plan admits no agent of security-testing. It is registered; the dispatch hook records none of its dispatches and the budget guard checks none until one is installed and `plan roster` is run again.\n');
  const unknown = register('feature-development,ops'); assert.equal(unknown.status, 2); assert.match(unknown.stderr, /^USAGE\(unknown participating factory\)/);
});

test('plan register: a disputed agent is called disputed, not missing', () => {
  const repo = initRepo(); installAgent(repo, 'builder'); const p = plan(1, [{ ref: 'TASK-001' }]); p.factory = 'data-team'; writePlan(repo, p);
  mkdirSync(deliveryDir(repo), { recursive: true }); writeFileSync(join(deliveryDir(repo), 'profile.json'), JSON.stringify({ factories: [{ name: 'data-team', owner: 'T', roles: ['builder'] }, { name: 'ops', owner: 'T', roles: ['builder'] }] }));
  const r = spawnSync('node', [CLI, 'plan', 'register', '--from', 'plan.md', '--id', 'reg-1', '--created-at', '2026-09-16T08:00:00Z'], { cwd: repo, encoding: 'utf8', env: { ...process.env, CLAUDE_CODE_SESSION_ID: '' } });
  assert.equal(r.status, 0, r.stderr); assert.match(r.stderr, /^WARN ROSTER: sec\/run-1 cannot admit builder \(claimed by data-team, ops\) at a refresh: name one factory for it in the profile or the install record first\. Run `plan roster --plan sec\/run-1`\nWARN ROSTER-EMPTY: the plan admits no agent of data-team\./);
});
test('both doctor commands see an install that only the worktree has', () => {
  const repo = initRepo(); git(repo, 'commit', '-q', '--allow-empty', '-m', 'x'); const p = plan(1, [{ ref: 'TASK-001' }]); p.factory = 'data-team'; writePlan(repo, p);
  mkdirSync(deliveryDir(repo), { recursive: true }); writeFileSync(join(deliveryDir(repo), 'profile.json'), JSON.stringify({ factories: [{ name: 'data-team', owner: 'T', roles: ['etl-dev'] }] }));
  assert.equal(run(repo, ['plan', 'register', '--from', 'plan.md', '--id', 'reg-1', '--created-at', '2026-09-16T08:00:00Z']).code, 0);
  const tree = join(repo, 'wt'); git(repo, 'worktree', 'add', '-q', tree); installAgent(tree, 'etl-dev');
  const shipped = plan(1, [{ ref: 'TASK-009' }]); shipped.run_id = 'run-2'; writePlan(repo, shipped); assert.equal(run(repo, ['plan', 'register', '--from', 'plan.md', '--id', 'reg-2', '--created-at', '2026-09-16T08:00:00Z']).code, 0); installAgent(tree, 'js-dev');
  const env = { ...process.env, CLAUDE_PROJECT_DIR: '' }; delete env.CLAUDE_PROJECT_DIR;
  for (const [file, args] of [['delivery.mjs', ['doctor']], ['install-hooks.mjs', ['--doctor']]]) assert.match(execFileSync('node', [join(CLI, '..', file), ...args], { cwd: tree, encoding: 'utf8', env }), /^roster: sec\/run-1 does not admit etl-dev[^]*^roster: sec\/run-2 does not admit js-dev/m, file);
});
test('profile set takes a project factory, as the documentation says', () => {
  const repo = mkdtempSync(join(tmpdir(), 'dm-profile-')); execFileSync('git', ['init', '-q', repo]);
  const set = (factories) => { writeFileSync(join(repo, 'p.json'), JSON.stringify({ factories })); return spawnSync('node', [CLI, 'profile', 'set', '--from', 'p.json'], { cwd: repo, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: repo } }); };
  assert.equal(set([{ name: 'ours', owner: 'Team', roles: ['builder'] }]).status, 0);
  const bad = set([{ name: 'ours' }]); assert.equal(bad.status, 2); assert.match(bad.stderr, /profile\.factories must be/);
  rmSync(repo, { recursive: true, force: true });
});

test('plan roster names the agents it takes off the plan, and says why when the project explains it', () => {
  const repo = initRepo(); installAgent(repo, 'js-dev'); installAgent(repo, 'builder'); mkdirSync(join(repo, '.agents'), { recursive: true });
  const record = join(repo, '.agents', 'sdlc-skills.lock.json'); writeFileSync(record, JSON.stringify({ v: 1, roles: { claude: { builder: { factory: 'feature-development', version: '1' } } } })); writePlan(repo, plan(1, [{ ref: 'TASK-001' }]));
  assert.equal(run(repo, ['plan', 'register', '--from', 'plan.md', '--id', 'reg-1', '--created-at', '2026-09-16T08:00:00Z']).code, 0);
  writeFileSync(record, '<<<<'); const UNREAD = /install record .*cannot be read/g, cli = (...a) => spawnSync('node', [CLI, ...a], { cwd: repo, encoding: 'utf8' });
  assert.match(run(repo, ['status']).stdout, /^ROSTER an install record .*cannot be read/m); assert.match(run(repo, ['doctor']).stdout, /roster: an install record .*cannot be read/);
  const expected = cli('plan', 'roster', '--plan', 'sec/run-1', '--agents', 'js-dev,builder'); assert.notEqual(expected.status, 0); assert.equal(expected.stderr.match(UNREAD).length, 1);
  writePlan(repo, plan(2, [{ ref: 'TASK-001' }])); const unknown = cli('plan', 'register', '--from', 'plan.md', '--id', 'reg-2', '--at', '2026-09-17T08:00:00Z', '--factories', 'feature-development,data-team');
  assert.notEqual(unknown.status, 0); assert.equal(unknown.stderr.match(UNREAD).length, 1);
  const r = cli('plan', 'roster', '--plan', 'sec/run-1'); assert.equal(r.stdout, 'PLAN sec/run-1 roster=js-dev removed=builder\n'); assert.equal(r.stderr.match(UNREAD).length, 1);
  cli('plan', 'close', 'sec/run-1'); for (const c of ['status', 'doctor']) assert.equal(cli(c).stdout.match(UNREAD)?.length, 1, `${c} with no open plan`);
  const fresh = initRepo(); mkdirSync(join(fresh, '.agents'), { recursive: true }); writeFileSync(join(fresh, '.agents', 'sdlc-skills.lock.json'), '<<<<');
  const first = spawnSync('node', [CLI, 'status'], { cwd: fresh, encoding: 'utf8' }); assert.equal(first.stdout.match(UNREAD)?.length, 1, 'before the first plan'); assert.match(first.stderr, /NO-PLAN/);
});
