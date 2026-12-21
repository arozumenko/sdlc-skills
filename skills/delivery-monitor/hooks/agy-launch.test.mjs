// agy builder launches through Bash: the parser, the output rule, the name reservation and the guard order. Every repo and every
// agy output folder is a temp dir; the hook is told the folder (option `agyDir`, or DELIVERY_AGY_DIR for the script).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { builderLaunches, codexLaunch, handleBudget } from './budget-hook.mjs';
import { handleStop } from './dispatch-hook.mjs';
import { importAgy } from '../scripts/lib/agy-import.mjs';
import { appendObservation, resolveObservations } from '../scripts/lib/events.mjs';
import { reservedAgyNames } from '../scripts/lib/agy-import.mjs';
import { deliveryDir, sessionPath } from '../scripts/lib/paths.mjs';
import { saveRun } from '../scripts/lib/plan.mjs';
import { makeRoster } from '../scripts/lib/roster.mjs';
import { readDispatches, reduce } from '../scripts/lib/dispatches.mjs';

const SCRIPT = fileURLToPath(new URL('./budget-hook.mjs', import.meta.url));
const NOW = Date.parse('2026-12-20T12:00:00Z'), R = 'agy/r1';
const est = { unit: 'usd', low: 2, high: 3, tier: 'budgetary', proposed_by: 'test', proposed_at: '2026-12-01T00:00:00Z' };
const HEX = '0123456789abcdef', HEX2 = 'fedcba9876543210';

function fixture(t, mode = null) {
  const repo = mkdtempSync(join(tmpdir(), 'dm-agy-')), agy = join(mkdtempSync(join(tmpdir(), 'dm-agy-out-')), 'agy'), d = deliveryDir(repo);
  t.after(() => { rmSync(repo, { recursive: true, force: true }); rmSync(join(agy, '..'), { recursive: true, force: true }); });
  mkdirSync(d, { recursive: true }); mkdirSync(join(repo, '.claude/agents/js-dev'), { recursive: true }); writeFileSync(join(repo, '.claude/agents/js-dev/AGENT.md'), 'role');
  const run = { run: R, campaign_id: 'agy', run_id: 'r1', status: 'open', version: 1, observation_start: '2026-12-01T00:00:00Z', roster: makeRoster(repo, ['feature-development']),
    items: [{ item_id: `${R}/campaign`, ref: 'agy', level: 'campaign' }, ...['T', 'U'].map((ref) => ({ item_id: `${R}/task-${ref}`, ref, level: 'task', estimate: est }))] };
  saveRun(repo, run); mkdirSync(join(d, 'sessions'), { recursive: true });
  writeFileSync(sessionPath(repo, 'claude', 's'), JSON.stringify({ plan: R }));
  writeFileSync(join(d, 'prices.json'), JSON.stringify({ models: { test: { input: 0, output: 1, cache_write: 0, cache_read: 0 } } }));
  if (mode) writeFileSync(join(d, 'profile.json'), JSON.stringify({ planLink: mode }));
  const f = { repo, run, d, agy };
  f.out = (hex = HEX) => join(agy, `${hex}.json`);
  f.ok = (hex = HEX, prompt = 'Build T') => `umask 077; agy --print "${prompt}" --model gemini-helium-high --output-format json > ${f.out(hex)}`;
  f.call = (command, id = 'toolu_1', extra = {}) => handleBudget({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: id, tool_input: { command }, session_id: 's', cwd: repo, ...extra }, { repo, now: NOW, agyDir: agy });
  f.launches = () => resolveObservations(repo).active.filter((o) => String(o.source_record_id).startsWith('agy-launch:'));
  f.diags = (kind) => readdirSync(d).filter((n) => n.startsWith('diagnostics-')).flatMap((n) => readFileSync(join(d, n), 'utf8').trim().split('\n').map(JSON.parse)).filter((x) => x.kind === kind);
  return f;
}
const denied = (r) => r.hookSpecificOutput?.permissionDecision === 'deny';
const reason = (r) => r.hookSpecificOutput?.permissionDecisionReason ?? '';
const context = (r) => r.hookSpecificOutput?.additionalContext;
/** A sub-agent `aid` on task `ref` that has used `tokens` output tokens (model test: $1 per million). */
function child(f, aid, ref, tokens) {
  const parent = join(f.repo, 'transcripts', 's.jsonl'), dir = join(f.repo, 'transcripts', 's', 'subagents'); mkdirSync(dir, { recursive: true });
  appendFileSync(parent, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `tool-${aid}`, name: 'Agent', input: { description: `Build ${ref}`, subagent_type: 'js-dev' } }] } }) + '\n');
  const path = join(dir, `agent-${aid}.jsonl`);
  writeFileSync(path, JSON.stringify({ type: 'user', timestamp: '2026-12-20T10:00:00Z', message: { content: `Build ${ref}` } }) + '\n');
  writeFileSync(path.replace('.jsonl', '.meta.json'), JSON.stringify({ description: `Build ${ref}`, agentType: 'js-dev', toolUseId: `tool-${aid}` }));
  appendFileSync(path, JSON.stringify({ type: 'assistant', timestamp: '2026-12-20T11:00:00Z', message: { id: aid, model: 'test', content: 'x', usage: { output_tokens: tokens } } }) + '\n');
  return { parent, path, extra: { agent_id: aid, agent_type: 'js-dev', transcript_path: parent } };
}
/** Task T at USD 9.01, over its guard threshold (high 3 × 3), through a finished sub-agent. */
function overBudget(f) {
  const c = child(f, 'a', 'T', 9.01e6);
  handleStop({ hook_event_name: 'SubagentStop', tool_name: 'Bash', session_id: 's', agent_id: 'a', agent_type: 'js-dev', transcript_path: c.parent, agent_transcript_path: c.path, cwd: f.repo }, { repo: f.repo, now: NOW });
  return c;
}

// ---------- the strict shape ----------
const one = (c) => { const l = builderLaunches(c); assert.equal(l.length, 1, c); return l[0]; };
const tracked = (c) => one(c).trackable === true;
test('shape: the documented example and its variants are trackable, with their fields', () => {
  const l = one(`umask 077; agy --print "$(cat brief.md)" --model gemini-helium-high --output-format json > /a/${HEX}.json`);
  assert.deepEqual([l.trackable, l.prompt, l.model, l.outputJson, l.out], [true, null, 'gemini-helium-high', true, `/a/${HEX}.json`]);
  for (const c of [`umask 077 && agy -p "Build T" --model=m --output-format=json > /a/x.json`, `agy --prompt 'Review T' --output-format json >/a/x.json`, `agy -p "line one\n# not a comment > /b/y.json" --output-format json > /a/x.json`])
    assert.equal(tracked(c), true, c);
  const m = one('agy -p "line one\n# x" --output-format json > /a/x.json'); assert.deepEqual([m.prompt, m.out], ['line one\n# x', '/a/x.json']);
});
test('shape: anything else is an agy launch that is not trackable, and nothing is read from it', () => {
  for (const c of ['agy -p > /a/A.json > /a/B.json', 'agy -p "x\n#" --output-format json > /a/A.json > /a/B.json', 'agy -p x > /a/A.json 2> /a/B.json',
    'agy -p x >> /a/x.json', 'agy -p x > /a/x.json | tee /a/y.json', 'agy -p x > /a/x.json # c', 'agy -p x > $OUT', 'agy -p x > ~/x.json', 'agy -p x > out/x.json',
    'agy -p x > /a/x.json; echo done', 'agy -p x -- > /a/x.json', 'agy -p "a" "b" > /a/x.json', 'cd /w && agy -p x > /a/x.json', 'agy -p x\n> /a/x.json', 'agy -p "$X" > /a/x.json']) {
    const l = builderLaunches(c).find((x) => x.cli === 'agy'); assert.ok(l, c); assert.equal(l.trackable, false, c); assert.equal(l.out, undefined, c);
  }
  assert.deepEqual(builderLaunches('agy -p a > /a/A.json > /a/B.json; agy -p b > /a/A.json').map((l) => l.trackable), [false, false]);
  assert.deepEqual(builderLaunches('false && DIR=/a; agy -p x --output-format json > $DIR/x.json').map((l) => l.trackable), [false]);
});
test('detection: interactive agy and mentions are not launches; Codex is found as before', () => {
  for (const c of ['agy', 'agy --model m', 'echo agy -p x', 'grep "agy -p" f', 'agy "-p"', "cat > b.md <<'EOF'\nagy -p x > /a/0123456789abcdef.json\nEOF", 'agy -- -p x']) assert.deepEqual(builderLaunches(c), [], c);
  assert.deepEqual(builderLaunches('codex exec "Build T" && agy -p x').map((l) => l.cli), ['codex', 'agy']);
  assert.deepEqual(codexLaunch('agy -p x; codex exec -C /p/wt x')?.dirs, ['/p/wt']);
  assert.deepEqual(codexLaunch('codex exec -- -C /p/wt').dirs, [], 'no option after --');
});

// ---------- hook ----------
test('a compliant launch in a bound session is allowed and recorded with its model, stage and bare file name; no file is made', (t) => {
  const f = fixture(t);
  assert.deepEqual(f.call(f.ok()), {});
  const [o] = f.launches();
  assert.equal(o.source_record_id, 'agy-launch:s:toolu_1'); assert.equal(o.label, 'agy'); assert.equal(o.item_id, `${R}/task-T`);
  assert.deepEqual([o.meta.launch.model, o.meta.launch.out, o.meta.launch.stage, o.meta.launch.cwd], ['gemini-helium-high', `${HEX}.json`, 'build', '']);
  assert.doesNotMatch(JSON.stringify(o), /umask|dm-agy-out/, 'no command text, no absolute path');
  assert.equal(existsSync(f.out()), false, 'not pre-created');
  execFileSync('sh', ['-c', `set -C; printf '{}' > ${f.out()}`]); // a noclobber shell can still write it
  assert.equal(readFileSync(f.out(), 'utf8'), '{}');
});
for (const mode of ['off', 'warn', 'require']) {
  test(`planLink ${mode}: compliant allowed and reserved; a breach or an untrackable launch ${mode === 'require' ? 'refused' : mode === 'warn' ? 'warned' : 'silent'}, untracked`, (t) => {
    const f = fixture(t, mode);
    assert.deepEqual(f.call(f.ok(), 'toolu_ok'), {});
    for (const [id, command, why] of [['toolu_b', `agy -p "Build U" --model gemini-helium-high > ${f.out(HEX2)}`, /no --output-format json/], ['toolu_u', 'agy -p "Build U" --output-format json > $(mktemp)', /not the one agy launch shape/]]) {
      const r = f.call(command, id);
      if (mode === 'require') { assert.equal(denied(r), true); assert.match(reason(r), why); assert.match(reason(r), /umask 077; agy --print/); }
      else if (mode === 'warn') { assert.equal(denied(r), false); assert.match(context(r), why); assert.equal(context(r).includes('\n'), false); }
      else assert.deepEqual(r, {});
    }
    const byId = new Map(f.launches().map((o) => [o.source_record_id.split(':')[2], o.meta.launch.out]));
    assert.equal(byId.get('toolu_ok'), `${HEX}.json`);
    for (const id of ['toolu_b', 'toolu_u']) { assert.equal(byId.has(id), mode !== 'require'); if (mode !== 'require') assert.equal(byId.get(id), null); }
    // An existing file and a reserved name are refused in every mode, also once the file is gone.
    writeFileSync(f.out('aaaaaaaaaaaaaaaa'), '{}');
    assert.match(reason(f.call(f.ok('aaaaaaaaaaaaaaaa'), 'toolu_e')), /aaaaaaaaaaaaaaaa\.json is taken/);
    assert.match(reason(f.call(f.ok(), 'toolu_r')), /is taken/);
    writeFileSync(f.out(), '{}'); rmSync(f.out());
    assert.equal(denied(f.call(f.ok(), 'toolu_r2')), true, 'deleting the file never frees the name');
    assert.equal(f.launches().filter((o) => o.meta.launch.out === `${HEX}.json`).length, 1);
  });
}
test('folder guard: any other Bash call naming the agy folder is refused in every mode, bound or not, with the Read-tool hint', (t) => {
  for (const mode of ['off', 'warn', 'require']) {
    const f = fixture(t, mode); assert.deepEqual(f.call(f.ok()), {});
    const cases = [`cat ${f.out()}`, `ls ${f.agy}`, `agy -p > ${f.out(HEX2)} > ${f.out()}`, `agy -p "x\n#" --output-format json > ${f.out(HEX2)} > ${f.out()}`,
      `agy -p a --output-format json > ${f.out()} > ${f.out(HEX2)}; agy -p b > ${f.out()}`, `agy -p x --output-format json > ${f.out(HEX2)} 2> ${f.out()}`, `codex exec "Build T" > ${f.out(HEX2)}`, `echo hi # ${f.agy}`];
    for (const c of cases) {
      for (const session of ['s', 'u']) { const r = f.call(c, 'toolu_g', { session_id: session }); assert.equal(denied(r), true, `${mode} ${session} ${c}`); assert.match(reason(r), /Read tool/); }
    }
    const real = realpathSync(join(f.agy, '..'));
    if (real !== resolve(join(f.agy, '..'))) assert.equal(denied(f.call(`cat ${join(real, 'agy', `${HEX}.json`)}`, 'toolu_rp')), true, 'its real path too');
    assert.equal(f.launches().length, 1, mode);
  }
});
test('the folder guard applies with no session and no plan, through the script too', (t) => {
  const f = fixture(t); f.run.status = 'closed'; f.run.updated_at = '2026-12-20T11:00:00Z'; saveRun(f.repo, f.run);
  assert.equal(denied(handleBudget({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: `cat ${f.out()}` }, cwd: f.repo }, { repo: f.repo, now: NOW, agyDir: f.agy })), true);
  const p = spawnSync(process.execPath, [SCRIPT], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: `head ${f.out()}` }, cwd: f.repo }), encoding: 'utf8', env: { ...process.env, DELIVERY_NO_SYNC: '1', CLAUDE_PROJECT_DIR: f.repo, DELIVERY_AGY_DIR: f.agy } });
  assert.equal(denied(JSON.parse(p.stdout)), true);
});
test('a retracted launch still reserves its name', (t) => {
  const f = fixture(t); f.call(f.ok());
  const [o] = f.launches(); appendObservation(f.repo, { ...o, revision: 1, status: 'retracted' }, { now: NOW });
  assert.equal(f.launches().length, 0); assert.equal(denied(f.call(f.ok(), 'toolu_2')), true);
});
test('a descriptive name, another folder, a relative, ~ or $ path, dir/./name: breaches or a clash, never tracked', (t) => {
  const f = fixture(t, 'require');
  for (const out of [join(f.agy, 'review-T.json'), join(f.agy, '0123.json'), `/elsewhere/${HEX}.json`, `out/${HEX}.json`, `~/${HEX}.json`, '$OUT'])
    assert.equal(denied(f.call(`agy -p "Build T" --output-format json > ${out}`, 'toolu_x')), true, out);
  assert.equal(f.launches().length, 0);
  assert.deepEqual(f.call(f.ok()), {});
  assert.equal(denied(f.call(`agy -p x --output-format json > ${f.agy}/./${HEX}.json`, 'toolu_4')), true);
  assert.equal(denied(f.call(`agy -p x --output-format json > ${f.agy}/../agy/${HEX2}.json`, 'toolu_5')), true);
  assert.equal(f.launches().length, 1);
});

// ---------- final review round ----------
test('shape: any redirect operator besides the one final `>` is not the shape, 2> with or without a space included', () => {
  for (const c of ['agy -p x --output-format json 2> /a/x.json', 'agy -p x --output-format json 2>/a/x.json', 'agy -p x --output-format json &> /a/x.json',
    'agy -p x --output-format json >> /a/x.json', 'agy -p x --output-format json < /a/in > /a/x.json', 'agy -p x --output-format json 1> /a/x.json', 'agy -p x --output-format json>/a/x.json'])
    assert.equal(builderLaunches(c)[0]?.trackable ?? false, false, c);
  assert.equal(one('agy -p x --output-format json 2 > /a/x.json').out, '/a/x.json', 'a word 2 then a spaced > is still stdout');
});
test('shape: a . or .. segment anywhere in the output path is not the shape', () => {
  for (const out of ['/a/./x.json', '/a/../a/x.json', '/./a/x.json', '/a/b/..x/../x.json']) assert.equal(builderLaunches(`agy -p x --output-format json > ${out}`)[0].trackable, false, out);
  assert.equal(one('agy -p x --output-format json > /a/..x/x.json').trackable, true, 'a name that starts with dots is fine');
});
test('a folder reached through a symlinked parent and ..: not the shape, so the guard refuses it and nothing is reserved', (t) => {
  const f = fixture(t, 'off'), elsewhere = mkdtempSync(join(tmpdir(), 'dm-agy-else-')); t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  mkdirSync(f.agy, { mode: 0o700 }); symlinkSync(elsewhere, join(f.agy, 'link'));
  assert.equal(denied(f.call(`agy -p x --output-format json > ${f.agy}/link/../${HEX}.json`)), true);
  assert.equal(f.launches().length, 0);
});
test('budget: pre-dispatch costing that throws still runs the subagent\'s own check, and the other way round', (t) => {
  const f = fixture(t), a = overBudget(f);
  assert.equal(denied(f.call(f.ok(HEX, 'Build U'), 'toolu_1', a.extra)), true, 'the in-run check stops the subagent and caches that');
  // Task costing (pre-dispatch) reads the dispatch store; the cached in-run check does not.
  const store = readdirSync(f.d).filter((n) => n.startsWith('dispatches-')).map((n) => join(f.d, n)); for (const p of store) chmodSync(p, 0o000);
  const r = f.call(f.ok(HEX, 'Build T'), 'toolu_2', a.extra);
  for (const p of store) chmodSync(p, 0o600);
  assert.equal(f.diags('budget-check-unavailable').length, 1, 'pre-dispatch failed open on record');
  assert.equal(denied(r), true, 'the in-run stop still applies'); assert.equal(f.launches().length, 0);
  const g = fixture(t), b = overBudget(g);
  const s = g.call(g.ok(HEX, 'Build U'), 'toolu_1', { ...b.extra, transcript_path: join(g.repo, 'missing.jsonl') });
  assert.deepEqual(s, {}); assert.equal(g.diags('budget-check-unavailable').length, 1);
  assert.match(reason(g.call(g.ok(HEX2, 'Build T'), 'toolu_2', { ...b.extra, transcript_path: join(g.repo, 'missing.jsonl') })), /T: task cost USD 9\.01/, 'pre-dispatch still stops when the in-run check cannot run');
});
test('an unreadable reservation ledger: an existing file is still refused as taken; otherwise the call is refused with retry', (t) => {
  const f = fixture(t, 'off'); mkdirSync(f.agy, { mode: 0o700 }); writeFileSync(f.out(), '{}');
  writeFileSync(join(f.d, 'events-x.jsonl'), ''); chmodSync(join(f.d, 'events-x.jsonl'), 0o000);
  assert.match(reason(f.call(f.ok())), /is taken/);
  assert.match(reason(f.call(f.ok(HEX2), 'toolu_2')), /could not be reserved: the delivery ledger could not be read\. Run the command again/);
  chmodSync(join(f.d, 'events-x.jsonl'), 0o600);
});
test('folder guard: whole path segments only; ~/, $HOME/ and ${HOME}/ spellings under home are caught', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dm-agy-home-')), was = process.env.HOME; t.after(() => { process.env.HOME = was; rmSync(home, { recursive: true, force: true }); });
  process.env.HOME = home;
  const f = fixture(t), dir = join(home, '.cache', 'delivery-monitor', 'agy'); mkdirSync(dir, { recursive: true, mode: 0o700 });
  const call = (command) => handleBudget({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'toolu_g', tool_input: { command }, session_id: 'u', cwd: f.repo }, { repo: f.repo, now: NOW, agyDir: dir });
  for (const c of ['cat ~/.cache/delivery-monitor/agy/x.json', 'ls $HOME/.cache/delivery-monitor/agy', 'cat "${HOME}/.cache/delivery-monitor/agy/x.json"', `ls ${dir}`, `ls '${dir}'`, `ls ${dir} -l`])
    assert.equal(denied(call(c)), true, c);
  for (const c of [`ls ${dir}-backup`, 'ls ~/.cache/delivery-monitor/agy-backup/x', `cat ${dir}x.json`]) assert.equal(denied(call(c)), false, c);
});

test('budget denial: not undone by the output rule; records no launch and reserves no name', (t) => {
  const f = fixture(t, 'warn'); overBudget(f);
  const r = f.call(f.ok());
  assert.equal(denied(r), true); assert.match(reason(r), /T: task cost USD 9\.01 exceeds/);
  assert.equal(denied(f.call(`agy -p "Build T" > ${f.out(HEX2)}`, 'toolu_w')), true, 'a warned breach is still refused by the budget');
  assert.equal(f.launches().length, 0);
  assert.deepEqual(f.call(f.ok(HEX, 'Build U'), 'toolu_3'), {}, 'the name is free for an allowed call');
});
test('two launches in one call: none recorded, one builder-launch-ambiguous diagnostic; require refuses', (t) => {
  const f = fixture(t, 'warn');
  assert.deepEqual(f.call('agy -p a > /x/1.json; agy -p b > /x/2.json'), {});
  assert.equal(f.launches().length, 0); assert.equal(f.diags('builder-launch-ambiguous').length, 1);
  const g = fixture(t, 'require');
  assert.match(reason(g.call('codex exec "Build T"; agy -p x > /x/1.json')), /start one builder per command/);
});
test('a symlinked or group-readable folder: unchecked, recorded with no target, counted untracked', (t) => {
  const f = fixture(t, 'require'), real = join(f.agy, '..', 'real'); mkdirSync(real, { mode: 0o700 }); symlinkSync(real, f.agy);
  assert.deepEqual(f.call(f.ok()), {});
  const g = fixture(t, 'require'); mkdirSync(g.agy, { mode: 0o700 }); chmodSync(g.agy, 0o750);
  assert.deepEqual(g.call(g.ok()), {});
  for (const x of [f, g]) {
    assert.equal(x.diags('agy-output-unchecked').length, 1); assert.equal(x.launches()[0].meta.launch.out, null);
    assert.deepEqual(importAgy(x.repo, { agyDir: x.agy, now: NOW }), { imported: 0, skipped: 0, untracked: 1 });
  }
});
test('an absent folder is made with mode 0700', (t) => {
  const f = fixture(t); assert.deepEqual(f.call(f.ok()), {});
  assert.equal(execFileSync('stat', process.platform === 'darwin' ? ['-f', '%Lp', f.agy] : ['-c', '%a', f.agy], { encoding: 'utf8' }).trim(), '700');
});
test('r4: an unbound session with no open plan in off mode naming a reserved file is refused; the first launch\'s counters are imported', (t) => {
  const f = fixture(t, 'off');
  assert.deepEqual(f.call(f.ok()), {});
  const first = { response: 'r', num_turns: 1, usage: { input_tokens: 10, output_tokens: 20, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 30 } };
  writeFileSync(f.out(), JSON.stringify(first));
  f.run.status = 'closed'; f.run.updated_at = '2026-12-20T11:00:00Z'; saveRun(f.repo, f.run);
  assert.match(reason(f.call(f.ok(), 'toolu_2', { session_id: 'u' })), /is taken/);
  f.run.status = 'open'; saveRun(f.repo, f.run);
  assert.deepEqual(importAgy(f.repo, { agyDir: f.agy, now: NOW }), { imported: 1, skipped: 0 });
  assert.deepEqual(reduce(readDispatches(f.repo)).get('agy:s:toolu_1').usage['gemini-helium-high'], { input: 10, output: 20, cache_write: 0, cache_write_1h: 0, cache_read: 0 });
});
test('Codex launches are untouched by the output rule', (t) => {
  const f = fixture(t, 'require');
  assert.deepEqual(f.call('codex exec "Build T" > out.txt'), {});
  assert.equal(resolveObservations(f.repo).active.filter((o) => String(o.source_record_id).startsWith('codex-launch:')).length, 1);
  assert.equal(f.diags('agy-output-unchecked').length, 0);
});
test('two parallel hook processes naming one file: one passes, one is refused, one launch is recorded', async (t) => {
  const f = fixture(t, 'off');
  const run = (id) => new Promise((done) => {
    const p = spawn(process.execPath, [SCRIPT], { env: { ...process.env, DELIVERY_NO_SYNC: '1', CLAUDE_PROJECT_DIR: f.repo, DELIVERY_AGY_DIR: f.agy } });
    let out = ''; p.stdout.on('data', (b) => { out += b; }); p.on('close', () => done(out.trim() ? JSON.parse(out) : {}));
    p.stdin.end(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: id, tool_input: { command: f.ok() }, session_id: 's', cwd: f.repo }));
  });
  const results = await Promise.all([run('toolu_p1'), run('toolu_p2')]);
  assert.deepEqual(results.map(denied).sort(), [false, true]);
  assert.equal(f.launches().length, 1);
});
test('a subagent\'s launch: every verdict first; its own in-run stop records nothing and reserves nothing; an allowed one keeps the warning', (t) => {
  const f = fixture(t, 'warn'), a = overBudget(f);
  const r = f.call(f.ok(HEX, 'Build U'), 'toolu_sub', a.extra);
  assert.equal(denied(r), true); assert.match(reason(r), /T: task cost USD 9\.01/);
  assert.equal(f.launches().length, 0); assert.equal(reservedAgyNames(f.repo).size, 0);
  const c = child(f, 'c', 'U', 1e5);
  const w = f.call(`agy -p "Build U" > ${f.out(HEX2)}`, 'toolu_c', c.extra);
  assert.equal(denied(w), false); assert.match(context(w), /no --output-format json/);
  assert.deepEqual(f.launches().map((o) => [o.source_record_id, o.meta.launch.out]), [['agy-launch:s:toolu_c', null]]);
});
test('a subagent whose budget evidence cannot be read: one diagnostic, the call runs, and its name is reserved first', (t) => {
  const f = fixture(t);
  const r = f.call(f.ok(), 'toolu_n', { agent_id: 'ghost', agent_type: 'js-dev', transcript_path: join(f.repo, 'missing.jsonl') });
  assert.deepEqual(r, {}); assert.equal(f.diags('budget-check-unavailable').length, 1);
  assert.deepEqual(f.launches().map((o) => o.meta.launch.out), [`${HEX}.json`]);
  assert.equal(denied(f.call(f.ok(), 'toolu_n2')), true);
});
test('a busy ledger: a launch with a name to reserve is refused with "run the command again"; one without fails open', (t) => {
  const f = fixture(t), lock = join(f.d, '.lock'); mkdirSync(lock);
  const busy = { tries: 1, sleep: () => {} };
  const call = (command, id) => handleBudget({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: id, tool_input: { command }, session_id: 's', cwd: f.repo }, { repo: f.repo, now: NOW, agyDir: f.agy, lockRetry: busy });
  assert.match(reason(call(f.ok(), 'toolu_1')), /could not be reserved.*Run the command again/);
  assert.equal(denied(call('agy -p "Build T" --output-format json > $(mktemp)', 'toolu_2')), false);
  rmSync(lock, { recursive: true }); assert.equal(f.launches().length, 0);
});
test('an output folder path that is a regular file: unchecked, recorded untracked, and the budget check still runs', (t) => {
  const f = fixture(t); mkdirSync(join(f.agy, '..'), { recursive: true }); writeFileSync(f.agy, 'not a folder');
  assert.deepEqual(f.call(f.ok(HEX, 'Build U')), {});
  assert.equal(f.diags('agy-output-unchecked').length, 1); assert.equal(f.launches()[0].meta.launch.out, null);
  overBudget(f);
  assert.match(reason(f.call(f.ok(), 'toolu_2')), /T: task cost USD 9\.01/);
});
test('an output folder inside a git work tree is refused in every mode, bound or not, and never made', (t) => {
  for (const mode of ['off', 'warn']) {
    const f = fixture(t, mode), tree = join(f.agy, '..', 'tree'); mkdirSync(join(tree, '.git'), { recursive: true });
    const inside = join(tree, 'deep', 'agy');
    for (const session of ['s', 'u']) {
      const r = handleBudget({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'toolu_1', tool_input: { command: `agy -p "Build T" --output-format json > ${join(inside, `${HEX}.json`)}` }, session_id: session, cwd: f.repo }, { repo: f.repo, now: NOW, agyDir: inside });
      assert.equal(denied(r), true, `${mode} ${session}`); assert.match(reason(r), /inside a git work tree/);
    }
    assert.equal(existsSync(inside), false); assert.equal(f.launches().length, 0);
  }
});
