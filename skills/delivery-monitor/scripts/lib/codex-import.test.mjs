import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { importCodex } from './codex-import.mjs';
import { handleBudget } from '../../hooks/budget-hook.mjs';
import { handleStop } from '../../hooks/dispatch-hook.mjs';
import { readDispatches, reduce, tombstone } from './dispatches.mjs';
import { appendObservation, makeObservation, resolveObservations } from './events.mjs';
import { costOf, loadPricesChecked } from './cost.mjs';
import { saveRun } from './plan.mjs';
import { makeRoster } from './roster.mjs';
import { deliveryDir, sessionPath } from './paths.mjs';
import { taskCosts, taskKey } from './task-costs.mjs';
import { budgetSummary } from './budget.mjs';
import { assemble } from './report.mjs';
import { collect } from './calibrate.mjs';

const NOW = Date.parse('2026-11-20T12:00:00Z'), R = 'codex/r1', MARK = 'SECRET-REPLY-MARKER';
const iso = (ms) => new Date(ms).toISOString();
const est = { unit: 'usd', low: 2, high: 3, tier: 'budgetary', proposed_by: 'test', proposed_at: '2026-11-01T00:00:00Z' };
/** A repo with an open plan (tasks T and U, USD estimates) bound to Claude session `s`, and an empty Codex sessions folder. */
function fixture() {
  const repo = mkdtempSync(join(tmpdir(), 'dm-codex-')), d = deliveryDir(repo), codexDir = mkdtempSync(join(tmpdir(), 'dm-codex-home-'));
  mkdirSync(join(repo, '.claude/agents/js-dev'), { recursive: true }); writeFileSync(join(repo, '.claude/agents/js-dev/AGENT.md'), 'role');
  const run = { run: R, campaign_id: 'codex', run_id: 'r1', status: 'open', version: 1, observation_start: '2026-11-01T00:00:00Z', roster: makeRoster(repo, ['feature-development']), items: [
    { item_id: `${R}/campaign`, ref: 'codex', level: 'campaign' },
    ...['T', 'U'].map((ref) => ({ item_id: `${R}/task-${ref}`, ref, level: 'task', estimate: est }))] };
  saveRun(repo, run); mkdirSync(join(d, 'sessions'), { recursive: true });
  writeFileSync(sessionPath(repo, 'claude', 's'), JSON.stringify({ plan: R }));
  return { repo, run, d, codexDir };
}
const usage = (input, cached, write, output, reasoning = 0) => ({ input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: write, output_tokens: output, reasoning_output_tokens: reasoning, total_tokens: input + output });
/** A synthetic Codex rollout: the real record shapes, with prompt, reply and instruction text carrying a marker. `records` are
 * [response_id, usage] pairs written as token_usage_record lines; `totals` writes only cumulative token_count lines instead. */
function rollout(f, { id, at, cwd = f.repo, parent = null, branch = 'feat/codex', model = 'gpt-6.1-sol', records = [['resp-1', usage(1000, 600, 100, 50, 20)]], totals = null, efforts = ['high'], noTurnIds = false }) {
  const day = join(f.codexDir, '2026', '11', '20'); mkdirSync(day, { recursive: true });
  const file = join(day, `rollout-${iso(at).replace(/[:.]/g, '-')}-${id}.jsonl`), t = (s) => iso(at + s * 1000);
  const line = (o) => appendFileSync(file, `${JSON.stringify(o)}\n`);
  line({ timestamp: t(0), type: 'session_meta', payload: { id, timestamp: t(0), cwd, originator: 'codex_exec', cli_version: '0.0.0', base_instructions: { text: `${MARK} instructions` },
    git: { branch, commit_hash: 'abc123', repository_url: 'https://example.invalid/r.git' }, ...(parent ? { parent_thread_id: parent } : {}) } });
  efforts.forEach((effort, i) => line({ timestamp: t(1), type: 'turn_context', payload: { ...(noTurnIds ? {} : { turn_id: `turn-${i + 1}` }), model, cwd, user_instructions: `${MARK} turn`, ...(effort ? { effort } : {}) } }));
  line({ timestamp: t(2), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `${MARK} prompt "type":"token_count"` }] } });
  line({ timestamp: t(3), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `${MARK} reply "type":"token_usage_record"` }] } });
  line({ timestamp: t(4), type: 'event_msg', payload: { type: 'agent_message', message: `${MARK} agent` } });
  let n = 5;
  for (const [rid, u] of records) line({ timestamp: t(n++), type: 'token_usage_record', payload: { thread_id: id, turn_id: 'turn-1', response_id: rid, usage: u, turn_token_usage: u, thread_token_usage: u } });
  for (const total of totals ?? []) line({ timestamp: t(n++), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: total, last_token_usage: total, last_usage_includes_reasoning: true, model_context_window: 1 } } });
  return file;
}
const store = (f) => reduce(readDispatches(f.repo));
const codexKeys = (f) => [...store(f).keys()].filter((k) => k.startsWith('codex:')).sort();
const launch = (f, command, id, now = NOW) => handleBudget({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: id, tool_input: { command }, session_id: 's', cwd: f.repo }, { repo: f.repo, now });

test('importCodex: fixture rollout → one snapshot, units converted, model priced', () => {
  const f = fixture();
  rollout(f, { id: 'thread-a', at: NOW });
  rollout(f, { id: 'thread-elsewhere', at: NOW, cwd: mkdtempSync(join(tmpdir(), 'dm-codex-other-')) });
  rollout(f, { id: 'thread-sub', at: NOW, cwd: join(f.repo, 'packages', 'app'), records: [['resp-sub', usage(10, 0, 0, 1)]] });
  assert.deepEqual(importCodex(f.repo, { codexDir: f.codexDir, now: NOW }), { imported: 2, skipped: 0 });
  assert.deepEqual(codexKeys(f), ['codex:thread-a:none', 'codex:thread-sub:none'], 'a run in a subfolder of the repo counts; one elsewhere does not');
  const s = store(f).get('codex:thread-a:none');
  assert.equal(s.agent_type, 'codex'); assert.equal(s.session, 'thread-a'); assert.equal(s.agent_id, 'none'); assert.equal(s.branch, 'feat/codex');
  assert.deepEqual([s.refs.desc, s.refs.msg], [[], []]);
  assert.equal(s.started_at, iso(NOW)); assert.equal(s.last_at, iso(NOW + 5000));
  // input 1000 includes 600 cached and 100 cache-written; output 50 already includes the 20 reasoning tokens.
  assert.deepEqual(s.usage, { 'gpt-6.1-sol': { input: 300, output: 50, cache_write: 100, cache_write_1h: 0, cache_read: 600 } });
  const priced = costOf(s.usage, loadPricesChecked(f.repo).prices);
  assert.deepEqual(priced, { cost_usd: (300 * 2 + 50 * 10 + 100 * 2.5 + 600 * 0.1) / 1e6, unpriced: [] });
  const line = readFileSync(join(f.d, readdirSync(f.d).find((n) => n.startsWith('dispatches-'))), 'utf8').trim().split('\n').map(JSON.parse).find((l) => l.dispatch_key === 'codex:thread-a:none');
  assert.equal(line.capture, 'codex-import'); assert.equal(line.writer.kind, 'cli');
});

test('importCodex: a rollout with only cumulative token_count lines is read from its totals', () => {
  const f = fixture();
  rollout(f, { id: 'thread-old', at: NOW, model: 'gpt-6-astra', records: [], totals: [usage(100, 40, 0, 10), usage(300, 200, 0, 30, 5)] });
  assert.deepEqual(importCodex(f.repo, { codexDir: f.codexDir, now: NOW }), { imported: 1, skipped: 0 });
  assert.deepEqual(store(f).get('codex:thread-old:none').usage, { 'gpt-6-astra': { input: 100, output: 30, cache_write: 0, cache_write_1h: 0, cache_read: 200 } });
});

test('importCodex: rollout 30 s after a launch links to it; with no launch → :none; second run imports nothing', () => {
  const f = fixture();
  assert.deepEqual(launch(f, 'codex exec -m gpt-6.1-sol "Build T"', 'toolu_early', NOW - 600_000), {});
  assert.deepEqual(launch(f, 'codex exec -m gpt-6.1-sol "Build T"', 'toolu_1'), {});
  const linked = rollout(f, { id: 'thread-linked', at: NOW + 30_000 });
  rollout(f, { id: 'thread-late', at: NOW + 121_000, records: [['resp-late', usage(10, 0, 0, 1)]] });
  rollout(f, { id: 'thread-before', at: NOW - 1000, records: [['resp-before', usage(10, 0, 0, 1)]] });
  rollout(f, { id: 'thread-othercwd', at: NOW + 30_000, cwd: join(f.repo, 'sub'), records: [['resp-other', usage(10, 0, 0, 1)]] });
  assert.deepEqual(importCodex(f.repo, { codexDir: f.codexDir, now: NOW }), { imported: 4, skipped: 0 });
  assert.deepEqual(codexKeys(f), ['codex:thread-before:none', 'codex:thread-late:none', 'codex:thread-linked:toolu_1', 'codex:thread-othercwd:none']);
  assert.deepEqual(importCodex(f.repo, { codexDir: f.codexDir, now: NOW + 3_600_000 }), { imported: 0, skipped: 4 });
  const lines = readFileSync(join(f.d, readdirSync(f.d).find((n) => n.startsWith('dispatches-'))), 'utf8').trim().split('\n');
  assert.equal(lines.length, 4, 'nothing appended by the second run');
  // A run that grew since it was imported is imported again under the same key.
  appendFileSync(linked, `${JSON.stringify({ timestamp: iso(NOW + 90_000), type: 'token_usage_record', payload: { thread_id: 'thread-linked', turn_id: 'turn-1', response_id: 'resp-more', usage: usage(10, 0, 0, 5) } })}\n`);
  // The latest launch before a run wins.
  assert.deepEqual(launch(f, 'codex exec "Build U"', 'toolu_2', NOW + 130_000), {});
  rollout(f, { id: 'thread-second', at: NOW + 140_000, records: [['resp-second', usage(10, 0, 0, 1)]] });
  // A launch recorded after a run was imported does not move that run's link: its key stays.
  assert.deepEqual(launch(f, 'codex exec "Build U"', 'toolu_3', NOW + 200_000), {});
  assert.deepEqual(importCodex(f.repo, { codexDir: f.codexDir, now: NOW }), { imported: 2, skipped: 3 });
  assert.deepEqual(codexKeys(f), ['codex:thread-before:none', 'codex:thread-late:none', 'codex:thread-linked:toolu_1', 'codex:thread-othercwd:none', 'codex:thread-second:toolu_2']);
  assert.equal(store(f).get('codex:thread-linked:toolu_1').usage['gpt-6.1-sol'].output, 55);
});

test('importCodex: a launch from "cd <worktree> &&" or "-C <dir>" links the rollout that ran there', () => {
  const f = fixture(), wt = join(f.repo, '.worktrees', 'x'), sub = join(f.repo, 'sub'); mkdirSync(wt, { recursive: true }); mkdirSync(sub);
  assert.deepEqual(launch(f, 'cd .worktrees/x && codex exec "Build T"', 'toolu_wt'), {});
  assert.deepEqual(launch(f, 'codex exec -C sub "Build U"', 'toolu_sub', NOW + 1000), {});
  rollout(f, { id: 'thread-wt', at: NOW + 10_000, cwd: wt });
  rollout(f, { id: 'thread-sub', at: NOW + 10_000, cwd: sub, records: [['resp-sub', usage(10, 0, 0, 1)]] });
  rollout(f, { id: 'thread-root', at: NOW + 10_000, records: [['resp-root', usage(10, 0, 0, 1)]] });
  importCodex(f.repo, { codexDir: f.codexDir, now: NOW });
  assert.deepEqual(codexKeys(f), ['codex:thread-root:none', 'codex:thread-sub:toolu_sub', 'codex:thread-wt:toolu_wt']);
});

test('importCodex: a stored :none run that now matches a launch is re-linked once; a linked run is never downgraded', () => {
  const f = fixture();
  rollout(f, { id: 'thread-r', at: NOW + 30_000 });
  rollout(f, { id: 'thread-r-child', at: NOW + 40_000, parent: 'thread-r', records: [['resp-c', usage(10, 0, 0, 1)]] });
  assert.deepEqual(importCodex(f.repo, { codexDir: f.codexDir, now: NOW }), { imported: 2, skipped: 0 });
  assert.deepEqual(codexKeys(f), ['codex:thread-r-child:none', 'codex:thread-r:none']);
  // The launch reaches the ledger after that import (another checkout's events, a late sync): the next import re-links.
  assert.deepEqual(launch(f, 'codex exec "Build T"', 'toolu_1'), {});
  assert.deepEqual(importCodex(f.repo, { codexDir: f.codexDir, now: NOW + 1000 }), { imported: 2, skipped: 0, relinked: 2 });
  assert.deepEqual(codexKeys(f), ['codex:thread-r-child:toolu_1', 'codex:thread-r:toolu_1']);
  const tombstones = [...readDispatches(f.repo).tombstones].sort();
  assert.deepEqual(tombstones, ['codex:thread-r-child:none', 'codex:thread-r:none']);
  assert.equal(store(f).get('codex:thread-r:toolu_1').usage['gpt-6.1-sol'].output, 50, 'counted once, under the linked key');
  const file = join(f.d, readdirSync(f.d).find((n) => n.startsWith('dispatches-'))), lines = () => readFileSync(file, 'utf8').trim().split('\n');
  const before = lines().length;
  assert.deepEqual(importCodex(f.repo, { codexDir: f.codexDir, now: NOW + 2000 }), { imported: 0, skipped: 2 });
  assert.equal(lines().length, before, 'idempotent');
  // Cut short between the linked write and the tombstone: the next import finishes the tombstone.
  writeFileSync(file, `${lines().filter((l) => !(JSON.parse(l).retracted && JSON.parse(l).dispatch_key === 'codex:thread-r:none')).join('\n')}\n`);
  assert.deepEqual(importCodex(f.repo, { codexDir: f.codexDir, now: NOW + 3000 }), { imported: 0, skipped: 2, relinked: 1 });
  assert.deepEqual(codexKeys(f), ['codex:thread-r-child:toolu_1', 'codex:thread-r:toolu_1']);
  // The launch is withdrawn: the linked runs keep their link, no :none key comes back.
  const [o] = resolveObservations(f.repo).active.filter((x) => x.source_record_id === 'codex-launch:s:toolu_1');
  appendObservation(f.repo, { ...o, revision: o.revision + 1, status: 'retracted' }, { now: NOW });
  importCodex(f.repo, { codexDir: f.codexDir, now: NOW + 4000 });
  assert.deepEqual(codexKeys(f), ['codex:thread-r-child:toolu_1', 'codex:thread-r:toolu_1']);
});

test('importCodex: a :none run the owner retracted stays retracted when a launch appears', () => {
  const f = fixture();
  rollout(f, { id: 'thread-x', at: NOW + 30_000 });
  importCodex(f.repo, { codexDir: f.codexDir, now: NOW });
  tombstone(f.repo, 'codex:thread-x:none', 'not ours', { now: NOW });
  assert.deepEqual(launch(f, 'codex exec "Build T"', 'toolu_1'), {});
  assert.deepEqual(importCodex(f.repo, { codexDir: f.codexDir, now: NOW + 1000 }), { imported: 0, skipped: 1 });
  assert.deepEqual(codexKeys(f), []);
});

test('importCodex: a child rollout inherits its root\'s launch; a child of a none root is none', () => {
  const f = fixture();
  assert.deepEqual(launch(f, 'codex exec "Build T"', 'toolu_1'), {});
  rollout(f, { id: 'root-linked', at: NOW + 10_000 });
  // A child restates its parent's history: a response counted in the parent is not counted again.
  rollout(f, { id: 'child-linked', at: NOW + 20_000, parent: 'root-linked', records: [['resp-1', usage(1000, 600, 100, 50)], ['resp-child', usage(20, 0, 0, 2)]] });
  rollout(f, { id: 'grandchild-linked', at: NOW + 600_000, parent: 'child-linked', records: [['resp-grand', usage(20, 0, 0, 2)]] });
  rollout(f, { id: 'root-none', at: NOW + 900_000, records: [['resp-none', usage(10, 0, 0, 1)]] });
  rollout(f, { id: 'child-none', at: NOW + 900_010, parent: 'root-none', records: [['resp-child-none', usage(10, 0, 0, 1)]] });
  rollout(f, { id: 'child-orphan', at: NOW + 30_000, parent: 'not-imported', records: [['resp-orphan', usage(10, 0, 0, 1)]] });
  importCodex(f.repo, { codexDir: f.codexDir, now: NOW });
  assert.deepEqual(codexKeys(f), ['codex:child-linked:toolu_1', 'codex:child-none:none', 'codex:child-orphan:none', 'codex:grandchild-linked:toolu_1', 'codex:root-linked:toolu_1', 'codex:root-none:none']);
  assert.deepEqual(store(f).get('codex:child-linked:toolu_1').usage, { 'gpt-6.1-sol': { input: 20, output: 2, cache_write: 0, cache_write_1h: 0, cache_read: 0 } });
});

test('importCodex: a marker string from a reply in the fixture is absent from the store', () => {
  const f = fixture();
  assert.deepEqual(launch(f, 'codex exec "Build T"', 'toolu_1'), {});
  rollout(f, { id: 'thread-a', at: NOW + 5000 });
  rollout(f, { id: 'thread-b', at: NOW + 6000, parent: 'thread-a', records: [['resp-b', usage(5, 0, 0, 1)]] });
  assert.equal(importCodex(f.repo, { codexDir: f.codexDir, now: NOW }).imported, 2);
  for (const name of readdirSync(f.d, { recursive: true })) {
    let text; try { text = readFileSync(join(f.d, name), 'utf8'); } catch { continue; }
    assert.doesNotMatch(text, new RegExp(MARK), name);
    assert.doesNotMatch(text, /example\.invalid|abc123/, `${name}: only the whitelisted session fields are kept`);
  }
});

test('importCodex: an unreadable rollout is counted as unreadable and the others are imported', (t) => {
  const f = fixture();
  const bad = rollout(f, { id: 'thread-bad', at: NOW, records: [['resp-bad', usage(10, 0, 0, 1)]] });
  rollout(f, { id: 'thread-good', at: NOW + 1000 });
  chmodSync(bad, 0o000); t.after(() => chmodSync(bad, 0o644));
  try { readFileSync(bad); return; } catch { /* unreadable, as wanted (not root) */ }
  assert.deepEqual(importCodex(f.repo, { codexDir: f.codexDir, now: NOW }), { imported: 1, skipped: 0, unreadable: 1 });
  assert.deepEqual(codexKeys(f), ['codex:thread-good:none']);
});

test('importCodex: with since, a rollout last written before it is not read', () => {
  const f = fixture();
  const old = rollout(f, { id: 'thread-old', at: NOW - 86_400_000 * 20 });
  rollout(f, { id: 'thread-new', at: NOW });
  utimesSync(old, new Date(NOW - 86_400_000 * 20), new Date(NOW - 86_400_000 * 20));
  assert.deepEqual(importCodex(f.repo, { codexDir: f.codexDir, now: NOW, since: iso(NOW - 86_400_000 * 10) }), { imported: 1, skipped: 0, before_since: 1 });
  assert.deepEqual(codexKeys(f), ['codex:thread-new:none']);
  assert.deepEqual(importCodex(f.repo, { codexDir: f.codexDir, now: NOW }), { imported: 1, skipped: 1 }, 'without since every rollout is read');
});

test('importCodex: a rollout in a worktree of the repo is imported', () => {
  const f = fixture(), g = (...a) => execFileSync('git', ['-C', f.repo, ...a], { stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  try { g('init', '-q'); g('commit', '-q', '--allow-empty', '-m', 'init'); } catch { return; }
  const wt = join(mkdtempSync(join(tmpdir(), 'dm-codex-wt-')), 'wt'); g('worktree', 'add', '-q', wt);
  rollout(f, { id: 'thread-wt', at: NOW, cwd: wt });
  assert.deepEqual(importCodex(f.repo, { codexDir: f.codexDir, now: NOW }), { imported: 1, skipped: 0 });
  assert.deepEqual(codexKeys(f), ['codex:thread-wt:none']);
});

test('importCodex: a rollout that cannot be read counts as unreadable, not as skipped', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const f = fixture();
  rollout(f, { id: 'thread-ok', at: NOW });
  const locked = rollout(f, { id: 'thread-locked', at: NOW + 1000 }); chmodSync(locked, 0o000);
  writeFileSync(join(f.codexDir, 'rollout-broken.jsonl.zst'), 'not zstd at all');
  try { assert.deepEqual(importCodex(f.repo, { codexDir: f.codexDir, now: NOW }), { imported: 1, skipped: 0, unreadable: 2 }); }
  finally { chmodSync(locked, 0o600); }
});

test('importCodex: without zstd support a .jsonl.zst rollout counts as unsupported, unless its .jsonl is beside it', () => {
  const f = fixture();
  const plain = rollout(f, { id: 'thread-both', at: NOW });
  writeFileSync(`${plain}.zst`, 'compressed copy');
  writeFileSync(join(f.codexDir, 'rollout-only.jsonl.zst'), 'compressed only');
  assert.deepEqual(importCodex(f.repo, { codexDir: f.codexDir, now: NOW, zstd: null }), { imported: 1, skipped: 0, unsupported: 1 });
});

test('a codex:* key changes no task cost or budget verdict', () => {
  const f = fixture();
  // T has cost USD 8 from a subagent (below the 3 × 3 guard threshold): the 'test' model at USD 1 per million output tokens.
  writeFileSync(join(f.d, 'prices.json'), JSON.stringify({ models: { test: { input: 0, output: 1, cache_write: 0, cache_read: 0 }, 'gpt-6-astra': { input: 10, output: 50, cache_write: 12.5, cache_read: 1 } } }));
  const parent = join(f.repo, 'transcripts', 's.jsonl'), dir = join(f.repo, 'transcripts', 's', 'subagents'); mkdirSync(dir, { recursive: true });
  // A second subagent names no task: one unattributed dispatch of two.
  for (const [aid, description, tokens] of [['a', 'Build T', 8e6], ['b', 'Look around', 1]]) {
    appendFileSync(parent, `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `tool-${aid}`, name: 'Agent', input: { description, subagent_type: 'js-dev' } }] } })}\n`);
    const path = join(dir, `agent-${aid}.jsonl`);
    writeFileSync(path, [{ type: 'user', timestamp: '2026-11-20T10:00:00Z', message: { content: description } }, { type: 'assistant', timestamp: '2026-11-20T11:00:00Z', message: { id: `m-${aid}`, model: 'test', content: 'done', usage: { output_tokens: tokens } } }, { type: 'result', timestamp: '2026-11-20T11:00:01Z' }].map((r) => JSON.stringify(r)).join('\n') + '\n');
    writeFileSync(path.replace('.jsonl', '.meta.json'), JSON.stringify({ description, agentType: 'js-dev', toolUseId: `tool-${aid}` }));
    handleStop({ hook_event_name: 'SubagentStop', session_id: 's', agent_id: aid, agent_type: 'js-dev', transcript_path: parent, agent_transcript_path: path, cwd: f.repo }, { repo: f.repo, now: NOW });
  }
  const pre = { hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_use_id: 'next', tool_input: { description: 'Build T', subagent_type: 'js-dev' }, session_id: 's' };
  const costs = () => Object.fromEntries([...taskCosts(f.repo).tasks].map(([k, t]) => [k, t.cost_usd]));
  const crossings = () => readdirSync(f.d).filter((n) => n.startsWith('events-')).flatMap((n) => readFileSync(join(f.d, n), 'utf8').trim().split('\n')).filter((l) => l.includes('"budget_')).map((l) => JSON.parse(l).event);
  // The task's report view: cost, its gaps (a launch has no end, so it must not read as a dispatch still running) and the share
  // of dispatches the hook could not attribute.
  const reported = (now) => { const doc = assemble(f.repo, { now }), t = doc.plans[0].items.find((i) => i.ref === 'T'); return { cost: t.cost_usd, gaps: t.cost_gaps, share: doc.envelope.coverage.unattributed_share }; };
  // T is done, so calibration has a sample for it to protect.
  appendObservation(f.repo, makeObservation({ host: 'cli', basis: 'observed', level: 'task', plan: R, item_id: `${R}/task-T`, ref: 'T', event: 'done', at: iso(NOW - 1000), source: 'cli', source_record_id: 'done-T', transition_id: `${R}/task-T/done/episode-1`, meta: { version: 1 } }, { now: NOW }), { now: NOW });
  const calibration = () => collect(f.repo, { now: NOW + 60_000 });
  const before = costs(), view = reported(NOW + 60_000), calBefore = calibration();
  assert.deepEqual(calBefore.samples.map((x) => [x.ref, x.cost_usd]), [['T', 8]], 'the fixture has a calibration sample to protect');
  assert.equal(before[taskKey(R, `${R}/task-T`)], 8); assert.equal(view.share, 0.5);
  assert.deepEqual(handleBudget(pre, { repo: f.repo, now: NOW }), {});
  assert.deepEqual(crossings(), ['budget_exceeded'], 'above the soft threshold, below the guard threshold');
  // A USD 500 Codex run launched for T, imported under T's launch.
  assert.deepEqual(launch(f, 'codex exec -m gpt-6-astra "Build T"', 'toolu_1', NOW + 1000), {});
  rollout(f, { id: 'thread-big', at: NOW + 5000, model: 'gpt-6-astra', records: [['resp-big', usage(0, 0, 0, 10_000_000)]] });
  assert.equal(importCodex(f.repo, { codexDir: f.codexDir, now: NOW }).imported, 1);
  assert.equal(costOf(store(f).get('codex:thread-big:toolu_1').usage, loadPricesChecked(f.repo).prices).cost_usd, 500);
  assert.deepEqual(costs(), before, 'task costs unchanged');
  assert.deepEqual(calibration(), calBefore, 'calibration inputs unchanged');
  assert.deepEqual(reported(NOW + 60_000), view, 'report cost, gaps and share unchanged');
  assert.deepEqual(handleBudget(pre, { repo: f.repo, now: NOW + 10_000 }), {}, 'not refused');
  assert.deepEqual(launch(f, 'codex exec "Build T"', 'toolu_2', NOW + 20_000), {}, 'a further launch for T is not refused either');
  assert.deepEqual(launch(f, 'codex exec "tidy the docs"', 'toolu_3', NOW + 30_000), {}, 'a plan-level launch');
  assert.deepEqual(crossings(), ['budget_exceeded'], 'no further crossing recorded');
  // It is in the spend totals, as Codex coverage.
  assert.deepEqual(budgetSummary(f.repo).coverage.codex, { count: 1, usd: 500 });
});

test('importCodex: a child read before its first own response is charged nothing, not its cumulative totals', () => {
  const f = fixture();
  rollout(f, { id: 'root', at: NOW });
  rollout(f, { id: 'child-new', at: NOW + 10_000, parent: 'root', records: [['resp-1', usage(1000, 600, 100, 50)]], totals: [usage(1000, 600, 100, 50)] });
  importCodex(f.repo, { codexDir: f.codexDir, now: NOW });
  assert.deepEqual(codexKeys(f), ['codex:root:none']);
});

test('importCodex: effort per run is the stated turn effort, null when no turn states one, `mixed` when turns differ', () => {
  const f = fixture();
  rollout(f, { id: 'thread-high', at: NOW, efforts: ['high', 'high'] });
  rollout(f, { id: 'thread-unstated', at: NOW, efforts: [null], records: [['resp-u', usage(10, 0, 0, 1)]] });
  rollout(f, { id: 'thread-mixed', at: NOW, efforts: ['medium', null, 'xhigh'], records: [['resp-m', usage(10, 0, 0, 1)]] });
  rollout(f, { id: 'thread-text', at: NOW, efforts: ['Think Hard'], records: [['resp-t', usage(10, 0, 0, 1)]] });
  importCodex(f.repo, { codexDir: f.codexDir, now: NOW });
  const s = store(f);
  assert.deepEqual(['thread-high', 'thread-unstated', 'thread-mixed', 'thread-text'].map((id) => s.get(`codex:${id}:none`).effort), ['high', null, 'mixed', null]);
  const lines = readFileSync(join(f.d, readdirSync(f.d).find((n) => n.startsWith('dispatches-'))), 'utf8');
  assert.ok(!lines.includes('Think Hard'), 'only an effort-shaped word is copied');
});

test('importCodex: a child rollout\'s effort leaves out the parent turns it replays', () => {
  const f = fixture();
  rollout(f, { id: 'thread-parent', at: NOW, efforts: ['high'] });
  rollout(f, { id: 'thread-child', at: NOW + 1000, parent: 'thread-parent', efforts: ['high', 'low'], records: [['resp-c', usage(10, 0, 0, 1)]] });
  importCodex(f.repo, { codexDir: f.codexDir, now: NOW });
  const s = store(f);
  assert.equal(s.get('codex:thread-parent:none').effort, 'high');
  assert.equal(s.get('codex:thread-child:none').effort, 'low', 'turn-1 is the parent\'s, replayed');
});

test('importCodex: a child whose inheritance cannot be ruled out has no effort (parent not read, or a turn with no id)', () => {
  const f = fixture();
  rollout(f, { id: 'thread-orphan', at: NOW, parent: 'thread-gone', efforts: ['low'], records: [['resp-o', usage(10, 0, 0, 1)]] });
  rollout(f, { id: 'thread-p', at: NOW, efforts: ['high'], records: [['resp-p', usage(10, 0, 0, 1)]] });
  rollout(f, { id: 'thread-c', at: NOW + 1000, parent: 'thread-p', efforts: ['low'], noTurnIds: true, records: [['resp-c2', usage(10, 0, 0, 1)]] });
  importCodex(f.repo, { codexDir: f.codexDir, now: NOW });
  const s = store(f);
  assert.equal(s.get('codex:thread-orphan:none').effort, null);
  assert.equal(s.get('codex:thread-c:none').effort, null);
  assert.equal(s.get('codex:thread-p:none').effort, 'high');
});
