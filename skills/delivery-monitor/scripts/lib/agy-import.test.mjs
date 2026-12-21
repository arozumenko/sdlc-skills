// agy runs: the import of each launch's output file, the store's agy facts, and how spend, budget coverage, assess and prices see
// them. Every repo and every agy output folder is a temp dir.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { main } from '../delivery.mjs';
import { agyEffort, importAgy } from './agy-import.mjs';
import { assess } from './assess.mjs';
import { budgetSummary } from './budget.mjs';
import { recordLaunch } from './codex-import.mjs';
import { costOf, loadPrices } from './cost.mjs';
import { ingestDispatch, isOrchestratorOrExternalKey, readDispatches, reduce, snapshotFromTranscript } from './dispatches.mjs';
import { deliveryDir } from './paths.mjs';
import { saveRun } from './plan.mjs';
import { renderBudgetCoverage } from './report.mjs';
import { makeRoster } from './roster.mjs';
import { spendReport } from './spend.mjs';
import { taskCosts } from './task-costs.mjs';

const FIXTURE = new URL('../../fixtures/agy/real-run.json', import.meta.url);
const NOW = Date.parse('2026-12-20T12:00:00Z'), R = 'agy/r1', R2 = 'agy/r2', AT = '2026-12-18T10:00:00.000Z';
const NAME = '0123456789abcdef.json', KEY = 'agy:s:toolu_1';
const GEMINI = { input: 1.5, output: 7.5, cache_write: 0, cache_read: 0.075 };

function fixture(t, { prices = { m: { input: 1, output: 2, cache_write: 3, cache_read: 0.1 } } } = {}) {
  const repo = mkdtempSync(join(tmpdir(), 'dm-agyi-')), agy = join(mkdtempSync(join(tmpdir(), 'dm-agyi-out-')), 'agy');
  t.after(() => { rmSync(repo, { recursive: true, force: true }); rmSync(join(agy, '..'), { recursive: true, force: true }); });
  mkdirSync(agy, { mode: 0o700 }); mkdirSync(join(repo, '.claude/agents/js-dev'), { recursive: true }); writeFileSync(join(repo, '.claude/agents/js-dev/AGENT.md'), 'role');
  mkdirSync(deliveryDir(repo), { recursive: true });
  writeFileSync(join(deliveryDir(repo), 'prices.json'), JSON.stringify({ models: prices }));
  const plan = (run) => ({ run, campaign_id: 'agy', run_id: run.split('/')[1], status: 'open', version: 1, observation_start: '2026-12-01T00:00:00Z', roster: makeRoster(repo, ['feature-development']),
    items: [{ item_id: `${run}/campaign`, ref: 'agy', level: 'campaign' }, { item_id: `${run}/t`, ref: 'T', level: 'task', parent_item_id: `${run}/campaign` }] });
  const run = plan(R); saveRun(repo, run);
  const f = { repo, run, agy, plan };
  f.launch = ({ tool = 'toolu_1', out = NAME, model = 'gemini-helium-high', at = AT, on = run, stage = 'review' } = {}) =>
    recordLaunch(repo, { cli: 'agy', run: on, item: on.items.find((i) => i.ref === 'T'), session: 's', toolUseId: tool, cwd: repo, stage, model, out, now: Date.parse(at) });
  f.file = (text, name = NAME) => writeFileSync(join(agy, name), text);
  f.import = () => importAgy(repo, { agyDir: agy, now: NOW });
  f.stored = () => reduce(readDispatches(repo));
  f.diags = () => readdirSync(deliveryDir(repo)).filter((n) => n.startsWith('diagnostics-')).flatMap((n) => readFileSync(join(deliveryDir(repo), n), 'utf8').trim().split('\n').map(JSON.parse));
  f.cli = async (args) => { let stdout = '', stderr = ''; const code = await main(args, { repo, now: NOW, env: { DELIVERY_NO_SYNC: '1', CLAUDE_CODE_SESSION_ID: '', HOME: agy, CODEX_HOME: agy, DELIVERY_AGY_DIR: agy }, stdout: { write: (s) => { stdout += s; } }, stderr: { write: (s) => { stderr += s; } } }); return { code, stdout, stderr }; };
  return f;
}
const usageOf = (input, output = 0, extra = {}) => JSON.stringify({ response: 'secret reply', num_turns: 2, usage: { input_tokens: input, output_tokens: output, thinking_tokens: 5, cache_read_tokens: 0, total_tokens: input + output, ...extra } });

test('real-run fixture: counters from a measured run; started at the launch; effort from the model id; the reply never reaches the store', (t) => {
  const f = fixture(t); f.launch(); copyFileSync(FIXTURE, join(f.agy, NAME));
  assert.deepEqual(f.import(), { imported: 1, skipped: 0 });
  const s = f.stored().get(KEY);
  assert.deepEqual(s.usage, { 'gemini-helium-high': { input: 53779, output: 15307, cache_write: 0, cache_write_1h: 0, cache_read: 326842 } }, 'thinking tokens are not added');
  assert.equal(s.started_at, AT); assert.equal(s.effort, 'high'); assert.equal(s.agent_type, 'agy');
  const raw = readdirSync(deliveryDir(f.repo)).filter((n) => n.startsWith('dispatches-')).map((n) => readFileSync(join(deliveryDir(f.repo), n), 'utf8')).join('');
  assert.match(raw, /"thinking_tokens":9845/); assert.match(raw, /"num_turns":1/);
  assert.doesNotMatch(raw, /reply of a measured run|response/);
  assert.deepEqual(f.import(), { imported: 0, skipped: 1 }, 'same content: skipped');
});
test('effort: the model suffix as written, else null', () => {
  assert.deepEqual(['gemini-helium-low', 'gemini-helium-medium', 'gemini-helium-high', 'gemini-helium', null].map(agyEffort), ['low', 'medium', 'high', null, null]);
});
test('missing, empty, torn, two objects, a bad counter, a symlink: counted, one diagnostic per launch and state, retried each run', (t) => {
  const f = fixture(t);
  const names = ['aaaaaaaaaaaaaaa1', 'aaaaaaaaaaaaaaa2', 'aaaaaaaaaaaaaaa3', 'aaaaaaaaaaaaaaa4', 'aaaaaaaaaaaaaaa5', 'aaaaaaaaaaaaaaa6', 'aaaaaaaaaaaaaaa7'].map((h) => `${h}.json`);
  names.forEach((out, i) => f.launch({ tool: `toolu_${i}`, out }));
  f.file('', names[1]); f.file('{"usage":{"input_tokens":1', names[2]); f.file(`${usageOf(1)}\n${usageOf(2)}`, names[3]);
  f.file(usageOf(-1), names[4]); f.file(usageOf(1, 1.5), names[5]);
  writeFileSync(join(f.agy, '..', 'elsewhere.json'), usageOf(1)); symlinkSync(join(f.agy, '..', 'elsewhere.json'), join(f.agy, names[6]));
  assert.deepEqual(f.import(), { imported: 0, skipped: 0, missing: 2, unreadable: 5 });
  assert.deepEqual(f.import(), { imported: 0, skipped: 0, missing: 2, unreadable: 5 });
  const kinds = f.diags().map((d) => d.kind);
  assert.equal(kinds.filter((k) => k === 'agy-output-missing').length, 2); assert.equal(kinds.filter((k) => k === 'agy-output-unreadable').length, 5);
  f.file(usageOf(7), names[0]);
  assert.deepEqual(f.import(), { imported: 1, skipped: 0, missing: 1, unreadable: 5 }, 'a file written later is imported on the next run');
});
test('a file over 8 MiB is unreadable', (t) => {
  const f = fixture(t); f.launch(); f.file(`{"response":"${'x'.repeat(8 * 1024 * 1024)}","num_turns":1,"usage":{}}`);
  assert.deepEqual(f.import(), { imported: 0, skipped: 0, unreadable: 1 });
});
test('conflict: a different object for the same launch is a diagnostic and the first import stands', (t) => {
  const f = fixture(t); f.launch(); f.file(usageOf(100, 10));
  assert.deepEqual(f.import(), { imported: 1, skipped: 0 });
  f.file(usageOf(999, 99));
  assert.deepEqual(f.import(), { imported: 0, skipped: 0, conflict: 1 });
  assert.equal(f.stored().get(KEY).usage['gemini-helium-high'].input, 100);
  assert.equal(f.diags().filter((d) => d.kind === 'agy-output-conflict' && d.agent_id === 'toolu_1').length, 1);
  f.import(); assert.equal(f.diags().filter((d) => d.kind === 'agy-output-conflict').length, 1, 'once per launch');
});
test('store: compare and insert under the lock; another hash is a conflict, the agy facts are validated', (t) => {
  const f = fixture(t);
  const snap = (hash) => ({ ...snapshotFromTranscript({ firstTs: AT, lastRecordAt: AT, records: 1, complete: true, messages: { 'agy:toolu_1': { model: 'x', input: 1 } } }, { session: 's', agent_id: 'toolu_1', agent_type: 'agy', capture: 'agy-import', host: 'agy', now: NOW }),
    agy: { content_sha256: hash, thinking_tokens: 0, num_turns: 1, model: 'x' } });
  assert.equal(ingestDispatch(f.repo, snap('a'.repeat(64)), { expectHash: 'a'.repeat(64) }).result, 'ingested');
  assert.equal(ingestDispatch(f.repo, snap('a'.repeat(64)), { expectHash: 'a'.repeat(64) }).result, 'unchanged');
  assert.equal(ingestDispatch(f.repo, snap('b'.repeat(64)), { expectHash: 'b'.repeat(64) }).result, 'conflict');
  assert.throws(() => ingestDispatch(f.repo, { ...snap('c'.repeat(64)), agy: { content_sha256: 'c'.repeat(64), response: 'x' } }), /invalid dispatch agy facts/);
  assert.throws(() => ingestDispatch(f.repo, { ...snap('c'.repeat(64)), capture: 'codex-import' }), /invalid dispatch writer/);
  assert.equal(readDispatches(f.repo).snapshots.length, 1);
});
test('retract then re-import: the key stays retracted', async (t) => {
  const f = fixture(t); f.launch(); f.file(usageOf(100));
  f.import();
  const r = await f.cli(['retract', '--dispatch', KEY, '--reason', 'test run']); assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(f.import(), { imported: 0, skipped: 1 });
  assert.equal(f.stored().has(KEY), false);
});
test('a launch just before midnight whose file is written after it belongs to the launch\'s day', (t) => {
  const f = fixture(t, { prices: { 'gemini-helium-high': GEMINI } }); f.launch({ at: '2026-12-18T23:59:50.000Z' }); f.file(usageOf(1_000_000));
  utimesSync(join(f.agy, NAME), new Date('2026-12-19T00:05:00Z'), new Date('2026-12-19T00:05:00Z'));
  f.import();
  const s = f.stored().get(KEY); assert.equal(s.started_at, '2026-12-18T23:59:50.000Z'); assert.equal(s.last_at, '2026-12-19T00:05:00.000Z');
  assert.equal(spendReport(f.repo, { since: '2026-12-18T00:00:00Z', until: '2026-12-19T00:00:00Z' }).total_usd, 1.5);
  assert.equal(spendReport(f.repo, { since: '2026-12-19T00:00:00Z', until: '2026-12-20T00:00:00Z' }).total_usd, 0);
});
test('store and report: an agy: key is valid and external, in spend totals and coverage, not in a task cost', (t) => {
  const f = fixture(t, { prices: { 'gemini-helium-high': GEMINI } }); f.launch(); f.file(usageOf(2_000_000));
  f.import();
  assert.equal(isOrchestratorOrExternalKey(KEY), true);
  const spend = spendReport(f.repo); assert.equal(spend.total_usd, 3); assert.equal(spend.unattributed_share, null, 'external: not in the share');
  assert.equal([...taskCosts(f.repo).tasks.values()].length, 0, 'no task cost');
  const b = budgetSummary(f.repo);
  assert.deepEqual(b.coverage.agy, { count: 1, usd: 3 }); assert.deepEqual(b.coverage.budgeted, { count: 0, usd: 0 });
  assert.match(renderBudgetCoverage(b), /Codex unbudgeted=0 USD=0 agy unbudgeted=1 USD=3$/);
});
test('prices: no Gemini entry is built in, so an agy run is unpriced; exact override entries price it; no suffix is stripped', (t) => {
  const usage = { 'gemini-helium-high': { input: 1e6, output: 0, cache_write: 0, cache_read: 0 } };
  const f = fixture(t, { prices: {} });
  assert.deepEqual(costOf(usage, loadPrices(f.repo)).unpriced, ['gemini-helium-high']);
  const g = fixture(t, { prices: Object.fromEntries(['low', 'medium', 'high'].map((e) => [`gemini-helium-${e}`, GEMINI])) });
  for (const e of ['low', 'medium', 'high']) assert.equal(costOf({ [`gemini-helium-${e}`]: usage['gemini-helium-high'] }, loadPrices(g.repo)).cost_usd, 1.5, e);
  assert.deepEqual(costOf({ 'gpt-6-astra-high': usage['gemini-helium-high'] }, loadPrices(g.repo)).unpriced, ['gpt-6-astra-high']);
});
test('plan join: with two open plans, an agy run belongs to its launch\'s plan and task and crosses the per-run default', (t) => {
  const f = fixture(t, { prices: { 'gemini-helium-high': GEMINI } }), second = f.plan(R2); saveRun(f.repo, second);
  writeFileSync(join(deliveryDir(f.repo), 'profile.json'), JSON.stringify({ budgetDefaultUsd: 1 }));
  f.launch({ on: second }); f.file(usageOf(2_000_000)); f.import();
  const doc = assess(f.repo, { since: '2026-12-01T00:00:00Z', until: '2026-12-20T00:00:00Z', prs: [], env: { HOME: f.agy, CLAUDE_CONFIG_DIR: f.agy } });
  const step = doc.steps.find((s) => s.kind === 'agy');
  assert.deepEqual([step.key, step.plan, step.item, step.factory, step.limit.kind, step.crossed, step.cost_usd], [KEY, R2, 'T', true, 'default-dispatch', true, 3]);
  assert.deepEqual(doc.rows.R2.by_kind.agy, { factory: 1, all: 1 });
});
test('CLI: backfill --agy with --agy-dir; report --runs and --assess import agy first', async (t) => {
  const f = fixture(t, { prices: { 'gemini-helium-high': GEMINI } }); f.launch(); f.file(usageOf(2_000_000));
  f.launch({ tool: 'toolu_2', out: null });
  let r = await f.cli(['backfill', '--agy', '--agy-dir', f.agy]); assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'BACKFILL agy imported=1 skipped=0 untracked=1');
  assert.equal((await f.cli(['backfill', '--agy', '--agy-dir', join(f.agy, 'nope')])).code, 2);
  assert.equal((await f.cli(['backfill', '--agy', '--codex'])).code, 2);
  rmSync(join(deliveryDir(f.repo)), { recursive: true, force: true }); mkdirSync(deliveryDir(f.repo), { recursive: true });
  writeFileSync(join(deliveryDir(f.repo), 'prices.json'), JSON.stringify({ models: { 'gemini-helium-high': GEMINI } })); saveRun(f.repo, f.run); f.launch();
  r = await f.cli(['report', '--runs', '--json']); assert.equal(r.code, 0, r.stderr);
  const doc = JSON.parse(r.stdout);
  assert.deepEqual(doc.agy_import, { imported: 1, skipped: 0 });
  assert.deepEqual(doc.runs.map((x) => [x.host, x.stage, x.models, x.effort, x.cost_usd, x.tasks.map((i) => i.ref)]), [['agy', 'review', ['gemini-helium-high'], 'high', 3, ['T']]]);
  writeFileSync(join(f.agy, '..', 'prs.json'), '[]');
  r = await f.cli(['report', '--assess', '--since', '2026-12-01T00:00:00Z', '--until', '2026-12-20T00:00:00Z', '--prs-json', join(f.agy, '..', 'prs.json'), '--default-branch', 'main']);
  assert.equal(r.code, 0, r.stderr); assert.match(r.stdout, /^- agy import: imported=0 skipped=1$/m);
});

// ---------- review fixes ----------
test('an output folder inside a git work tree is refused, also through --agy-dir', async (t) => {
  const f = fixture(t), tree = join(f.agy, '..', 'tree'), inside = join(tree, 'agy'); mkdirSync(join(tree, '.git'), { recursive: true }); mkdirSync(inside, { mode: 0o700 });
  f.launch(); writeFileSync(join(inside, NAME), usageOf(1));
  assert.deepEqual(importAgy(f.repo, { agyDir: inside, now: NOW }), { imported: 0, skipped: 0, unreadable: 1 });
  assert.match(f.diags().find((d) => d.kind === 'agy-output-unreadable').detail, /git work tree/);
  assert.match((await f.cli(['backfill', '--agy', '--agy-dir', inside])).stdout, /unreadable=1/);
});
test('a FIFO does not block the import, and a file it cannot open is unreadable for that launch only', { skip: process.platform === 'win32' }, (t) => {
  const f = fixture(t), [a, b, c] = ['aaaaaaaaaaaaaaa1', 'aaaaaaaaaaaaaaa2', 'aaaaaaaaaaaaaaa3'].map((h) => `${h}.json`);
  [a, b, c].forEach((out, i) => f.launch({ tool: `toolu_${i}`, out }));
  execFileSync('mkfifo', [join(f.agy, a)]); f.file(usageOf(1), b); chmodSync(join(f.agy, b), 0o000); f.file(usageOf(2), c);
  assert.deepEqual(f.import(), { imported: 1, skipped: 0, unreadable: 2 });
});
test('two importers at once write each diagnostic once; an untracked launch gets one too', async (t) => {
  const f = fixture(t); f.launch(); f.launch({ tool: 'toolu_2', out: null });
  const lib = new URL('./agy-import.mjs', import.meta.url).href;
  const run = () => new Promise((done) => execFile(process.execPath, ['--input-type=module', '-e', `import { importAgy } from ${JSON.stringify(lib)}; importAgy(${JSON.stringify(f.repo)}, { agyDir: ${JSON.stringify(f.agy)} });`], { env: { ...process.env, DELIVERY_NO_SYNC: '1' } }, (e) => done(e)));
  assert.deepEqual(await Promise.all([run(), run(), run()]), [null, null, null]);
  assert.deepEqual(f.diags().map((d) => d.kind).sort(), ['agy-output-missing', 'agy-output-untracked']);
});
test('budget coverage: a launch-linked agy run counts in its plan\'s coverage, not in a task cost', (t) => {
  const f = fixture(t, { prices: { 'gemini-helium-high': GEMINI } }), second = f.plan(R2); saveRun(f.repo, second);
  f.launch({ on: second }); f.file(usageOf(2_000_000)); f.import();
  const b = budgetSummary(f.repo);
  assert.deepEqual(b.plans[R2].coverage.agy, { count: 1, usd: 3 }); assert.deepEqual(b.plans[R2].coverage.all, { count: 1, usd: 3 });
  assert.equal(b.plans[R].coverage.agy, undefined);
});
