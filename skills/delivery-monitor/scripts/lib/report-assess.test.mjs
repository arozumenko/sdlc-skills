// `report --assess`: one Markdown row per EPAM Level 4 requirement (R1–R10) and Advanced label (A1–A7), from what assess,
// effortRollup and the declared file give. Fixture stores in temp dirs; the Codex folder is always a temp dir.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../delivery.mjs';
import { recordLaunch } from './codex-import.mjs';
import { snapshotFromTranscript } from './dispatches.mjs';
import { deliveryDir, sha256, whoAmI } from './paths.mjs';
import { saveRun } from './plan.mjs';
import { makeRoster } from './roster.mjs';
import { ASSESS_ROWS } from './report.mjs';

const NOW = Date.parse('2026-11-20T12:00:00Z');
const SINCE = '2026-11-10T00:00:00.000Z', UNTIL = '2026-11-20T00:00:00.000Z';
const R = 'sec/run-1';
const PRICES = { models: { m: { input: 1, output: 2, cache_write: 3, cache_read: 0.1 } } };
const tok = (usd) => Math.round(usd * 1e6); // model m: $1 per million input tokens
const at = (hms) => `2026-11-12T${hms}.000Z`;
const ORDER = ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9', 'R10', 'A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7'];

/** A repo with one open plan (task T1, roster js-dev), an empty Claude config folder and an empty Codex home. */
function fixture(t) {
  const repo = mkdtempSync(join(tmpdir(), 'dm-ra-')), config = mkdtempSync(join(tmpdir(), 'dm-ra-cfg-')), codexHome = mkdtempSync(join(tmpdir(), 'dm-ra-codex-'));
  t.after(() => { for (const d of [repo, config, codexHome]) rmSync(d, { recursive: true, force: true }); });
  mkdirSync(join(repo, '.claude/agents/js-dev'), { recursive: true }); writeFileSync(join(repo, '.claude/agents/js-dev/AGENT.md'), 'role');
  mkdirSync(deliveryDir(repo), { recursive: true });
  writeFileSync(join(deliveryDir(repo), 'prices.json'), JSON.stringify(PRICES));
  const run = { run: R, campaign_id: 'sec', run_id: 'run-1', status: 'open', version: 1, observation_start: '2026-11-01T00:00:00Z',
    source_epoch: { from: '2026-11-01T00:00:00Z', until: null, integration_ref: 'main' }, roster: makeRoster(repo, ['feature-development']),
    items: [{ item_id: `${R}/campaign`, ref: 'sec', level: 'campaign' }, { item_id: `${R}/t1`, ref: 'T1', level: 'task', parent_item_id: `${R}/campaign` }] };
  saveRun(repo, run);
  const prs = join(repo, 'prs.json'); writeFileSync(prs, '[]');
  const f = { repo, run, snaps: [], codexHome };
  f.cli = async (args, { prsJson = true } = {}) => {
    if (f.snaps.length) writeFileSync(join(deliveryDir(repo), 'dispatches-t.jsonl'), f.snaps.map((s) => JSON.stringify(s)).join('\n') + '\n');
    let stdout = '', stderr = '';
    const code = await main(['report', '--assess', ...args, ...(prsJson ? ['--prs-json', prs] : [])], { repo, now: NOW,
      env: { DELIVERY_NO_SYNC: '1', CLAUDE_CODE_SESSION_ID: '', CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: config, HOME: config },
      stdout: { write: (s) => { stdout += s; } }, stderr: { write: (s) => { stderr += s; } } });
    return { code, stdout, stderr };
  };
  f.declared = (obj) => { const p = join(repo, 'declared.json'); writeFileSync(p, typeof obj === 'string' ? obj : JSON.stringify(obj)); return p; };
  return f;
}
const period = ['--since', SINCE, '--until', UNTIL];
/** A main segment bound to the plan, with one human message pair and one agent stretch. */
function mainStep(f, { session = 'm1', usd = 1, human, agent }) {
  const agent_id = `main.${sha256(R).slice(0, 8)}`, times = [...human, ...agent].flat().sort();
  const snap = snapshotFromTranscript({ firstTs: times[0], lastRecordAt: times.at(-1), records: 2, complete: true, last_uuid: 'u', messages: { [`${session}-x`]: { model: 'm', input: tok(usd) } } },
    { session, agent_id, agent_type: 'orchestrator', now: NOW });
  f.snaps.push({ ...snap, human, agent });
}
function codexStep(f, { thread, tool = 'none', usd = 1, from, to }) {
  const { prompts, ...s } = snapshotFromTranscript({ firstTs: from, lastRecordAt: to, records: 2, complete: true, torn: false, last_uuid: null, messages: { [`${thread}-r1`]: { model: 'm', input: tok(usd) } }, anon: { records: 0, usage: {} } },
    { session: thread, agent_id: tool, agent_type: 'codex', capture: 'codex-import', host: 'codex', now: NOW });
  f.snaps.push(s);
}
function subagent(f, { agent, usd = 2, from, to, role = 'js-dev' }) {
  f.snaps.push(snapshotFromTranscript({ firstTs: from, lastRecordAt: to, records: 2, complete: true, last_uuid: 'u', messages: { [`${agent}-1`]: { model: 'm', input: tok(usd) } }, firstUserText: '' },
    { session: 's', agent_id: agent, agent_type: role, description: '', now: NOW }));
}
/** The section of the report under `### <id> `, up to the next `### ` or `## `. */
const section = (md, id) => { const m = new RegExp(`^### ${id} [^\\n]*\\n([\\s\\S]*?)(?=^#{2,3} )`, 'm').exec(`${md}\n## end`); return m ? m[1] : null; };

test('prints 17 rows in order R1–R10, A1–A7', async (t) => {
  const f = fixture(t);
  mainStep(f, { human: [[at('10:00:00'), at('10:05:00')]], agent: [[at('10:05:00'), at('10:30:00')]] });
  const declared = f.declared({ R4: { statement: 'Each factory reads a plan file and writes a PR.', links: ['https://example.invalid/factory'], date: '2026-11-15' } });
  const { code, stdout, stderr } = await f.cli([...period, '--declared', declared]);
  assert.equal(code, 0, stderr);
  assert.deepEqual(ASSESS_ROWS.map((r) => r.id), ORDER);
  const headings = [...stdout.matchAll(/^### ((?:R|A)\d+) /gm)].map((m) => m[1]);
  assert.deepEqual(headings, ORDER, 'one section per row, in order');
  const tableRows = [...stdout.matchAll(/^\| ((?:R|A)\d+) \|/gm)].map((m) => m[1]);
  assert.deepEqual(tableRows, ORDER, 'one summary-table row per requirement, in order');
  for (const r of ASSESS_ROWS) assert.ok(stdout.includes(`### ${r.id} ${r.wording}`), `${r.id} carries EPAM's wording`);
  assert.match(section(stdout, 'R10'), /value: Required; no Level 4 validation process published/);
  const r4 = section(stdout, 'R4');
  assert.match(r4, /value: declared/); assert.match(r4, /Each factory reads a plan file and writes a PR\./); assert.match(r4, /https:\/\/example\.invalid\/factory/); assert.match(r4, /date: 2026-11-15/);
  assert.match(section(stdout, 'R3'), /value: 16\.7% human/);
  for (const id of ORDER) assert.match(section(stdout, id), new RegExp(`period: ${SINCE} to ${UNTIL}`), `${id} states its period`);
  assert.doesNotMatch(stdout, /\bMet\b|\bPASS\b|\bFAIL\b/, 'the report gives no verdict');
  assert.match(stdout, /budget in USD = tokens × list price per model and token kind/);
});

test('no data and no declared entry → "no data"', async (t) => {
  const f = fixture(t);
  const { code, stdout, stderr } = await f.cli(period);
  assert.equal(code, 0, stderr);
  for (const id of ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9', 'A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7']) {
    assert.match(section(stdout, id), /^- value: no data/m, `${id} with nothing recorded or declared is "no data"`);
    assert.match(stdout, new RegExp(`^\\| ${id} \\| [^|]+ \\| no data`, 'm'));
  }
  assert.match(section(stdout, 'R5'), /no declared entry/);
  assert.doesNotMatch(stdout, /\bMet\b/);
});

test('a 32-day period is refused', async (t) => {
  const f = fixture(t);
  const refused = await f.cli(['--since', '2026-10-01T00:00:00Z', '--until', '2026-11-02T00:00:00Z']);
  assert.equal(refused.code, 2);
  assert.match(refused.stderr, /EPAM: the period must not exceed one month/);
  assert.equal(refused.stdout, '');
  const month = await f.cli(['--since', '2026-10-01T00:00:00Z', '--until', '2026-11-01T00:00:00Z']);
  assert.equal(month.code, 0, '31 days is one month');
  for (const args of [['--until', UNTIL], ['--since', SINCE], ['--since', 'yesterday', '--until', UNTIL], ['--since', UNTIL, '--until', SINCE]]) {
    const r = await f.cli(args);
    assert.equal(r.code, 2, args.join(' ')); assert.match(r.stderr, /^USAGE/);
  }
  const html = await f.cli([...period, '--html']);
  assert.equal(html.code, 2); assert.match(html.stderr, /--assess prints Markdown only/);
});

test('A2 lists a main segment and a codex step in time order with a budget crossing', async (t) => {
  const f = fixture(t);
  // The Codex run starts at 11:00 (after the main segment at 10:00) and costs $12, over the $10 default per run.
  recordLaunch(f.repo, { run: f.run, item: f.run.items.find((i) => i.ref === 'T1'), session: 'm1', toolUseId: 'toolu_1', cwd: f.repo, now: Date.parse(at('10:59:30')) });
  codexStep(f, { thread: 'th1', tool: 'toolu_1', usd: 12, from: at('11:00:00'), to: at('11:20:00') });
  mainStep(f, { human: [[at('09:58:00'), at('10:00:00')]], agent: [[at('10:00:00'), at('10:30:00')]] });
  const { code, stdout, stderr } = await f.cli(period);
  assert.equal(code, 0, stderr);
  const a2 = section(stdout, 'A2');
  assert.ok(a2, 'A2 section present');
  assert.match(a2, new RegExp(`#### Plan ${R}`));
  const rows = a2.split('\n').filter((l) => /^\| 2026-/.test(l));
  assert.equal(rows.length, 2, a2);
  assert.match(rows[0], /\| main \| orchestrator \| m \|/); assert.match(rows[1], /\| codex \| codex \| m \|/);
  assert.match(rows[1], /\| 12,000,000 \| \$12 \| \$10 default per run \| crossed \| T1 \|/);
  assert.doesNotMatch(rows[0], /crossed/);
  assert.match(a2, /human 2 min \(cap 300 s\), agent clock 50 min/, 'the plan\'s human and agent time from effortRollup');
  assert.match(section(stdout, 'R8'), /crossings: 1/);
});

test('A2: a stop with no agent run behind it is not a loose diagnostic; other loose kinds still are', async (t) => {
  const f = fixture(t);
  mainStep(f, { human: [[at('09:58:00'), at('10:00:00')]], agent: [[at('10:00:00'), at('10:30:00')]] });
  const d = (kind, agent_id) => JSON.stringify({ at: at('10:10:00'), kind, session: 'phantom', agent_id, detail: 'x' });
  writeFileSync(join(deliveryDir(f.repo), 'diagnostics-t.jsonl'), `${[d('stop-without-transcript', 'a1'), d('stop-without-transcript', 'a2'), d('stop-without-transcript', 'a3'), d('unknown-role', 'a4')].join('\n')}\n`);
  const { code, stdout, stderr } = await f.cli(period);
  assert.equal(code, 0, stderr);
  const a2 = section(stdout, 'A2');
  assert.match(a2, /diagnostics in the period not tied to a listed step: unknown-role=1/);
  assert.doesNotMatch(a2, /stop-without-transcript/);
});

test('--out does not apply to --assess: USAGE', async (t) => {
  const f = fixture(t);
  const r = await f.cli([...period, '--out', 'assess.md']);
  assert.equal(r.code, 2); assert.match(r.stderr, /^USAGE.*--out/);
});

test('R8 prints both shares, never merged, with tokens beside each USD limit', async (t) => {
  const f = fixture(t);
  subagent(f, { agent: 'a', usd: 2, from: at('10:00:00'), to: at('10:10:00') });
  mainStep(f, { usd: 5, human: [[at('09:00:00'), at('09:01:00')]], agent: [[at('09:01:00'), at('09:10:00')]] });
  const { code, stdout, stderr } = await f.cli(period);
  assert.equal(code, 0, stderr);
  const r8 = section(stdout, 'R8');
  assert.match(r8, /^- value: under a plan task range 0\.0% \(0 of 2; budget check unavailable 0 times in the period\); under a default limit 100\.0% \(2 of 2\)/m);
  assert.match(r8, /default per sub-agent or Codex run \$10: 1 steps?, 2,000,000 tokens, \$2/);
  assert.match(r8, /default per main segment \$250: 1 steps?, 5,000,000 tokens, \$5/);
  assert.match(stdout, /\| R8 \| token budget per step \| under a plan task range 0\.0% \(0 of 2; budget check unavailable 0 times in the period\); under a default limit 100\.0% \(2 of 2\) \|/);
});

test('a malformed declared file is a USAGE error naming the problem', async (t) => {
  const f = fixture(t);
  const cases = [
    ['{ not json', /invalid JSON/],
    ['[]', /must be a JSON object/],
    [{ R1: { statement: 's', links: [], date: '2026-11-15' } }, /R1 cannot be declared/],
    [{ R5: { links: [], date: '2026-11-15' } }, /R5\.statement/],
    [{ A3: { statement: 's', links: 'https://x', date: '2026-11-15' } }, /A3\.links/],
    [{ A7: { statement: 's', links: [], date: 'soon' } }, /A7\.date/],
  ];
  for (const [body, problem] of cases) {
    const r = await f.cli([...period, '--declared', f.declared(body)]);
    assert.equal(r.code, 2, JSON.stringify(body)); assert.match(r.stderr, /^USAGE/); assert.match(r.stderr, problem);
  }
  const missing = await f.cli([...period, '--declared', join(f.repo, 'nope.json')]);
  assert.equal(missing.code, 2); assert.match(missing.stderr, /no such file/);
});

test('a failing Codex import does not stop the report: a note says so and the store is used', async (t) => {
  const f = fixture(t);
  mainStep(f, { human: [[at('10:00:00'), at('10:05:00')]], agent: [[at('10:05:00'), at('10:30:00')]] });
  const notADir = join(f.repo, 'codex-sessions'); writeFileSync(notADir, 'a file, not a folder');
  const { code, stdout, stderr } = await f.cli([...period, '--codex-dir', notADir]);
  assert.equal(code, 0, stderr);
  assert.match(stdout, /Codex import failed \(ENOTDIR[^)]*\); this report uses the runs already in the store/);
  assert.match(section(stdout, 'R2'), /value: 100\.0% \(1 of 1\)/);
});

test('a bad budget profile value is a USAGE error, not INTERNAL', async (t) => {
  const f = fixture(t);
  writeFileSync(join(deliveryDir(f.repo), 'profile.json'), JSON.stringify({ budgetDefaultUsd: -1 }));
  const r = await f.cli(period);
  assert.equal(r.code, 2); assert.match(r.stderr, /^USAGE.*budgetDefaultUsd/);
  writeFileSync(join(deliveryDir(f.repo), 'profile.json'), '{ not json');
  const unreadable = await f.cli(period);
  assert.equal(unreadable.code, 2); assert.match(unreadable.stderr, /^USAGE.*profile\.json unreadable/);
  assert.doesNotMatch(unreadable.stderr, /profile\.json: profile\.json/, 'an unreadable profile is reported once, not wrapped');
});

test('the report prints no local path: repo files relative, built-in prices by name, other files by basename', async (t) => {
  const f = fixture(t);
  // A long, unique git identity, so the check below always has a name, an e-mail and a slug to look for.
  const NAME = 'Quillon Marrowfeather-Zentrick', EMAIL = 'quillon.marrowfeather.zentrick@example.invalid';
  for (const args of [['init', '-q'], ['config', 'user.name', NAME], ['config', 'user.email', EMAIL]]) execFileSync('git', ['-C', f.repo, ...args], { stdio: 'ignore' });
  mainStep(f, { human: [[at('10:00:00'), at('10:05:00')]], agent: [[at('10:05:00'), at('10:30:00')]] });
  const outside = mkdtempSync(join(tmpdir(), 'dm-ra-declared-')); t.after(() => rmSync(outside, { recursive: true, force: true }));
  const declared = join(outside, 'team-declared.json');
  writeFileSync(declared, JSON.stringify({ R5: { statement: 'One shared environment.', links: ['https://example.invalid/env'], date: '2026-11-15' } }));
  const notADir = join(outside, 'codex-sessions'); writeFileSync(notADir, 'a file');
  // Per-person ledger files: events-<slug> (the launch), diagnostics-<slug>, and the fixture's dispatches-t.
  recordLaunch(f.repo, { run: f.run, item: f.run.items.find((i) => i.ref === 'T1'), session: 'm1', toolUseId: 'toolu_9', cwd: f.repo, now: Date.parse(at('10:10:00')) });
  const { slug } = whoAmI(f.repo);
  writeFileSync(join(deliveryDir(f.repo), `diagnostics-${slug}.jsonl`), JSON.stringify({ at: at('10:01:00'), kind: 'unbound-session', session: 'm1', agent_id: null, detail: 'x' }) + '\n');
  const { code, stdout, stderr } = await f.cli([...period, '--declared', declared, '--codex-dir', notADir]);
  assert.equal(code, 0, stderr);
  assert.ok(!stdout.includes(`-${slug}.jsonl`) && !stdout.includes('dispatches-t.jsonl'), 'no per-person ledger file name');
  assert.equal(slug, 'quillon-marrowfeather-zentrick');
  for (const who of [NAME, EMAIL, slug]) assert.ok(!stdout.toLowerCase().includes(who.toLowerCase()), `${who} does not appear`);
  for (const pattern of ['events-*.jsonl', 'dispatches-*.jsonl', 'diagnostics-*.jsonl']) assert.ok(stdout.includes(`.agents/telemetry/delivery/${pattern}`), `${pattern} printed as a pattern`);
  assert.ok(!stdout.includes('events-*.jsonl, .agents/telemetry/delivery/events-*.jsonl'), 'a pattern is listed once');
  assert.ok(!stdout.includes(outside), 'no temp dir path');
  assert.ok(!stdout.includes(homedir()), 'no home directory path');
  assert.ok(!stdout.includes(f.repo), 'no repo root path');
  assert.doesNotMatch(stdout, /(^|[\s'"(=,])\/(var|private|tmp|Users|home)\//m, 'no absolute path at all');
  assert.match(stdout, /delivery-monitor built-in prices \(as of \d{4}-\d{2}-\d{2}\)/);
  assert.match(stdout, /--declared team-declared\.json/);
  assert.match(stdout, /--prs-json prs\.json/, 'a file inside the repo is shown relative to the repo root');
  assert.match(stdout, /\.agents\/telemetry\/delivery\/plans\//);
  assert.match(stdout, /https:\/\/example\.invalid\/env/, 'links are left alone');
  assert.match(stdout, /Codex import failed \(ENOTDIR[^)]*codex-sessions/);
});

test('user content passes through untouched: declared links with ?path=/…, statements and PR titles with /word', async (t) => {
  const f = fixture(t);
  const ado = 'https://dev.azure.com/o/p/_git/r?path=/src/x&version=GBmain', next = 'https://example.invalid/login?next=/dash/home';
  const declared = f.declared({ R4: { statement: 'Factories expose the /plan command and the /review command.', links: [ado, next], date: '2026-11-15' } });
  writeFileSync(join(f.repo, 'prs.json'), JSON.stringify([{ number: 5, title: 'add /plan command', headRefName: 'chore/x', baseRefName: 'main', createdAt: '2026-11-12T09:00:00Z', mergedAt: '2026-11-12T09:00:00Z', mergeCommit: { oid: 'b'.repeat(40) }, url: 'https://example.invalid/pr/5' }]));
  const { code, stdout, stderr } = await f.cli([...period, '--declared', declared]);
  assert.equal(code, 0, stderr);
  const r4 = section(stdout, 'R4');
  assert.ok(r4.includes(`links: ${ado}, ${next}`), r4);
  assert.ok(r4.includes('statement: Factories expose the /plan command and the /review command.'), r4);
  assert.ok(section(stdout, 'R1').includes('PR #5 "add /plan command"'), section(stdout, 'R1'));
  assert.ok(r4.includes('sources: --declared declared.json'), 'the declared file itself is still shown relative');
});


test('handout privacy: text markers on main and Codex steps never reach the report', async (t) => {
  const f = fixture(t), M = 'QXZPRIV-4417';
  const human = [[at('10:00:00'), at('10:05:00')]], agent = [[at('10:05:00'), at('10:30:00')]];
  const agent_id = `main.${sha256(R).slice(0, 8)}`;
  const main = snapshotFromTranscript({ firstTs: at('10:00:00'), lastRecordAt: at('10:30:00'), records: 2, complete: true, last_uuid: `${M}-uuid`, branch: `feat/${M}`, firstUserText: `${M} first prompt`, messages: { [`${M}-msg`]: { model: 'm', input: tok(1) } } },
    { session: 'm1', agent_id, agent_type: 'orchestrator', description: `Implement T1 ${M} by hand`, now: NOW });
  f.snaps.push({ ...main, human, agent });
  recordLaunch(f.repo, { run: f.run, item: f.run.items.find((i) => i.ref === 'T1'), session: 'm1', toolUseId: 'toolu_p', cwd: f.repo, now: Date.parse(at('10:59:30')) });
  const { prompts, ...codex } = snapshotFromTranscript({ firstTs: at('11:00:00'), lastRecordAt: at('11:20:00'), records: 2, complete: true, torn: false, last_uuid: null, branch: `codex/${M}`, messages: { [`${M}-r1`]: { model: 'm', input: tok(2) } }, anon: { records: 0, usage: {} } },
    { session: 'th1', agent_id: 'toolu_p', agent_type: 'codex', capture: 'codex-import', host: 'codex', description: `${M} codex brief`, now: NOW });
  f.snaps.push(codex);
  const { code, stdout, stderr } = await f.cli(period);
  assert.equal(code, 0, stderr);
  assert.match(section(stdout, 'A2'), /\| main \|[\s\S]*\| codex \|/, 'both steps are listed');
  assert.ok(!stdout.includes(M), 'no marker in the report');
});

test('R3: agent time with no human event prints "no data" and the reason, never 0% human', async (t) => {
  const f = fixture(t);
  codexStep(f, { thread: 'th1', from: at('11:00:00'), to: at('11:20:00') });
  const { code, stdout, stderr } = await f.cli(period);
  assert.equal(code, 0, stderr);
  const r3 = section(stdout, 'R3');
  assert.match(r3, /^- value: no data/m); assert.match(r3, /reason: no human events recorded in the period/); assert.match(r3, /0 human events/);
  assert.doesNotMatch(stdout, /\| R3 \| [^|]+ \| 0\.0%/);
});

test('R8: the plan-range share names the best-effort guard and its unavailable checks in the period', async (t) => {
  const f = fixture(t);
  subagent(f, { agent: 'a', usd: 2, from: at('10:00:00'), to: at('10:10:00') });
  const d = (at) => JSON.stringify({ at, kind: 'budget-check-unavailable', session: 's', agent_id: null, detail: 'x' });
  writeFileSync(join(deliveryDir(f.repo), 'diagnostics-t.jsonl'), `${[d(at('10:05:00')), d(at('11:05:00')), d('2026-10-01T00:00:00.000Z')].join('\n')}\n`);
  const { code, stdout, stderr } = await f.cli(period);
  assert.equal(code, 0, stderr);
  const r8 = section(stdout, 'R8');
  assert.match(r8, /^- value: under a plan task range 0\.0% \(0 of 1; budget check unavailable 2 times in the period\)/m);
  assert.match(r8, /plan task ranges: 0 steps, 0 tokens, \$0; checked by the best-effort budget guard \(fails open, not a ceiling\)/);
  assert.doesNotMatch(stdout, /enforced at runtime|runtime \(budget guard\)/);
});

test('the Codex import line counts unreadable rollouts', async (t) => {
  const f = fixture(t);
  mkdirSync(join(f.codexHome, 'sessions'), { recursive: true }); writeFileSync(join(f.codexHome, 'sessions', 'rollout-broken.jsonl.zst'), 'not zstd');
  const { code, stdout, stderr } = await f.cli(period);
  assert.equal(code, 0, stderr);
  assert.match(stdout, /Codex import: imported=0 skipped=0 unreadable=1;/);
});

const prJson = (number, title) => ({ number, title, headRefName: `x/${number}`, baseRefName: 'main', createdAt: '2026-11-12T09:00:00Z', mergedAt: '2026-11-12T09:00:00Z', mergeCommit: { oid: String(number).padStart(40, 'c') }, url: `https://example.invalid/pr/${number}` });

test('R1 line shows the housekeeping count and PR numbers', async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.repo, 'prs.json'), JSON.stringify([prJson(15, 'docs: a'), prJson(12, 'chore(x): b'), prJson(20, 'feat: real')]));
  const { code, stdout, stderr } = await f.cli(period);
  assert.equal(code, 0, stderr);
  assert.ok(section(stdout, 'R1').includes('Left out as housekeeping: 2 PRs (#12, #15)\n'), section(stdout, 'R1'));
});

test('no housekeeping line when none', async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.repo, 'prs.json'), JSON.stringify([prJson(20, 'feat: real')]));
  const { code, stdout, stderr } = await f.cli(period);
  assert.equal(code, 0, stderr);
  assert.ok(!stdout.includes('Left out as housekeeping'));
});
