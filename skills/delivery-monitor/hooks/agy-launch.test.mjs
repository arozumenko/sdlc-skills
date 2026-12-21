// agy builder launches through Bash: the parser, the output rule, the name reservation and the guard order. Every repo and every
// agy output folder is a temp dir; the hook is told the folder (option `agyDir`, or DELIVERY_AGY_DIR for the script).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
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

// ---------- parser ----------
const one = (c) => { const l = builderLaunches(c); assert.equal(l.length, 1, c); return l[0]; };
test('parser: --print, -p and --prompt make a launch; interactive agy and quoted mentions do not', () => {
  for (const c of ['agy --print "x"', 'agy -p x', 'agy --prompt "x"', 'agy --print="x"', 'A=1 agy -p x', 'cd /w && agy -p x']) assert.equal(one(c).cli, 'agy', c);
  for (const c of ['agy', 'agy --model m', 'echo agy -p x', 'grep "agy -p" f', 'agy "-p"', "cat > b.md <<'EOF'\nagy -p x > /a/0123456789abcdef.json\nEOF"]) assert.deepEqual(builderLaunches(c), [], c);
});
test('parser: --model both forms; --output-format json both forms; quoted flag text does not count', () => {
  assert.equal(one('agy -p x --model gemini-helium-high').model, 'gemini-helium-high');
  assert.equal(one('agy -p x --model=gemini-helium-low').model, 'gemini-helium-low');
  assert.equal(one('agy -p x --output-format json').outputJson, true);
  assert.equal(one('agy -p x --output-format=json').outputJson, true);
  assert.equal(one('agy -p x --output-format text').outputJson, false);
  const q = one('agy -p "use --model m --output-format json > /a/0123456789abcdef.json"');
  assert.deepEqual([q.model, q.outputJson, q.out], [null, false, false]);
});
test('parser: each stdout redirect form, the last one wins; 2> is not stdout', () => {
  for (const r of ['>/a/x.json', '> /a/x.json', '1>/a/x.json', '1> /a/x.json']) assert.equal(one(`agy -p x ${r}`).out, '/a/x.json', r);
  assert.equal(one('agy -p x >/a/1.json > /a/2.json').out, '/a/2.json');
  assert.equal(one('agy -p x 2>/a/e.json').out, false, 'stderr only: stdout still goes to the caller');
  assert.equal(one('agy -p x > /a/x.json 2>&1').out, '/a/x.json');
  assert.equal(one('agy -p x 2> /a/e.json > /a/x.json < /dev/null').out, '/a/x.json');
});
test('parser: &>, >& and >| are unknown, so >a &>b never trusts a; >> and tee are breaches', () => {
  for (const c of ['agy -p x &>/a/x.json', 'agy -p x >/a/a.json &>/a/b.json', 'agy -p x >&2', 'agy -p x >| /a/x.json', 'agy -p x >|/a/x.json']) assert.equal(one(c).out, null, c);
  for (const c of ['agy -p x >> /a/x.json', 'agy -p x >>/a/x.json', 'agy -p x | tee /a/x.json', 'agy -p x > /a/x.json | cat']) assert.equal(one(c).out, false, c);
});
test('parser: the path must be literal: a variable from a bare assignment is a breach, from a prefix or after use unknown; $( ) unknown', () => {
  assert.equal(one('OUT=/a/x.json; agy -p x > $OUT').out, false);
  assert.equal(one('OUT=/a/x.json cmd; agy -p x >$OUT').out, null, 'a prefix assignment does not persist');
  assert.equal(one('agy -p x > $OUT; OUT=/a/x.json').out, null, 'assignment after use');
  assert.equal(one('agy -p x > $(mktemp)').out, null);
  assert.equal(one('agy -p x > "$(mktemp)"').out, null);
  assert.equal(one('agy -p x > ~/x.json').out, false);
  assert.equal(one('agy -p x > out/x.json').out, false);
  assert.equal(one('eval agy -p x > /a/x.json').out, null, 'eval: unknown');
  assert.equal(one('(agy -p x --output-format json > /a/x.json)').out, null, 'a launch inside a subshell: unknown');
});
test('parser: flags after -- are unknown; the redirect still counts', () => {
  const l = one('agy -p x -- --model m --output-format json > /a/x.json');
  assert.deepEqual([l.model, l.outputJson, l.out], [null, null, '/a/x.json']);
});
test('parser: folders: a cd joined by || is unknown; one launch per entry, any mix', () => {
  assert.deepEqual(one('cd /w || agy -p x').dirs, [null]);
  assert.deepEqual(one('cd /w && agy -p x').dirs, ['/w']);
  assert.deepEqual(builderLaunches('agy -p a > /a/1.json; agy -p b > /a/2.json').map((l) => l.cli), ['agy', 'agy']);
  assert.deepEqual(builderLaunches('codex exec "Build T" && agy -p x').map((l) => l.cli), ['codex', 'agy']);
  assert.deepEqual(codexLaunch('agy -p x; codex exec -C /p/wt x')?.dirs, ['/p/wt'], 'the Codex wrapper still finds its launch');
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
  test(`planLink ${mode}: compliant allowed and reserved; breach ${mode === 'require' ? 'refused' : mode === 'warn' ? 'warned' : 'silent'}, untracked; unknown proceeds untracked with a diagnostic`, (t) => {
    const f = fixture(t, mode);
    assert.deepEqual(f.call(f.ok(), 'toolu_ok'), {});
    const breach = f.call(`agy -p "Build U" --model gemini-helium-high > ${f.out(HEX2)}`, 'toolu_b');
    if (mode === 'require') { assert.equal(denied(breach), true); assert.match(reason(breach), /no --output-format json.*umask 077; agy --print/); }
    else if (mode === 'warn') { assert.equal(denied(breach), false); assert.match(context(breach), /no --output-format json/); assert.equal(context(breach).includes('\n'), false); }
    else assert.deepEqual(breach, {});
    const unknown = f.call('agy -p "Build U" --output-format json > $(mktemp)', 'toolu_u');
    assert.deepEqual(unknown, {}); assert.equal(f.diags('agy-output-unchecked').length, 1);
    const byId = new Map(f.launches().map((o) => [o.source_record_id.split(':')[2], o.meta.launch.out]));
    assert.equal(byId.get('toolu_ok'), `${HEX}.json`); assert.equal(byId.get('toolu_u'), null);
    assert.equal(byId.has('toolu_b'), mode !== 'require'); if (mode !== 'require') assert.equal(byId.get('toolu_b'), null);
    // An existing file and a reserved name are refused in every mode, also once the file is gone.
    writeFileSync(f.out('aaaaaaaaaaaaaaaa'), '{}');
    assert.match(reason(f.call(f.ok('aaaaaaaaaaaaaaaa'), 'toolu_e')), /aaaaaaaaaaaaaaaa\.json is taken/);
    assert.match(reason(f.call(f.ok(), 'toolu_r')), /is taken/);
    writeFileSync(f.out(), '{}'); rmSync(f.out());
    assert.equal(denied(f.call(f.ok(), 'toolu_r2')), true, 'deleting the file never frees the name');
    assert.equal(f.launches().filter((o) => o.meta.launch.out === `${HEX}.json`).length, 1);
  });
}
test('a retracted launch still reserves its name', (t) => {
  const f = fixture(t); f.call(f.ok());
  const [o] = f.launches(); appendObservation(f.repo, { ...o, revision: 1, status: 'retracted' }, { now: NOW });
  assert.equal(f.launches().length, 0); assert.equal(denied(f.call(f.ok(), 'toolu_2')), true);
});
test('a descriptive name, a folder outside the agy folder, and relative, ~ or $ paths are breaches', (t) => {
  const f = fixture(t, 'require');
  for (const out of [join(f.agy, 'review-T.json'), join(f.agy, '0123.json'), `/elsewhere/${HEX}.json`, `out/${HEX}.json`, `~/${HEX}.json`, `$OUT`])
    assert.equal(denied(f.call(`OUT=${f.out()}; agy -p "Build T" --output-format json > ${out}`, 'toolu_x')), true, out);
  assert.equal(f.launches().length, 0);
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
  assert.deepEqual(f.call(`${f.ok()}; ${f.ok(HEX2)}`), {});
  assert.equal(f.launches().length, 0); assert.equal(f.diags('builder-launch-ambiguous').length, 1);
  const g = fixture(t, 'require');
  assert.match(reason(g.call(`codex exec "Build T"; ${g.ok()}`)), /start one builder per command/);
  assert.match(reason(g.call(`${g.ok()}; ${g.ok()}`)), /is taken/, 'one name twice in a call is a clash');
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

// ---------- review fixes ----------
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
test('every write target is checked: a reserved first target, a reserved 2> target, and dir/./name are refused in require mode', (t) => {
  const f = fixture(t, 'require'); assert.deepEqual(f.call(f.ok()), {});
  assert.match(reason(f.call(`agy -p x --output-format json > ${f.out()} > ${f.out(HEX2)}`, 'toolu_2')), /0123456789abcdef\.json is taken/);
  assert.match(reason(f.call(`agy -p x --output-format json > ${f.out(HEX2)} 2> ${f.out()}`, 'toolu_3')), /is taken/);
  assert.match(reason(f.call(`agy -p x --output-format json > ${join(f.agy, '.', `${HEX}.json`)}`, 'toolu_4')), /is taken/);
  assert.deepEqual(f.call(`agy -p x --output-format json > ${join(f.agy, '..', 'agy', `${HEX2}.json`)}`, 'toolu_5'), {});
  assert.equal(f.launches().find((o) => o.source_record_id.endsWith('toolu_5')).meta.launch.out, `${HEX2}.json`, 'the last stdout target is the import target');
});
test('parser: a comment hides its redirects; a redirect glued to a word is still a redirect', () => {
  assert.equal(one('agy -p x --output-format json > /a/x.json # > /a/y.json').out, '/a/x.json');
  assert.equal(one('agy -p x --output-format json # > /a/x.json').out, false);
  const g = one('agy -p x --output-format json>/a/x.json');
  assert.deepEqual([g.outputJson, g.out, g.writes], [true, '/a/x.json', ['/a/x.json']]);
  assert.deepEqual(one('agy -p x>/a/1.json 2>/a/e.json').writes, ['/a/1.json', '/a/e.json']);
});
test('parser: an assignment after || is unknown; options end at --', () => {
  assert.equal(one('false || OUT=/a/x.json; agy -p x > $OUT').out, null);
  assert.equal(one('OUT=/a/x.json; agy -p x > $OUT').out, false);
  assert.deepEqual(builderLaunches('agy -- -p x'), []);
  assert.deepEqual(codexLaunch('codex exec -- -C /p/wt').dirs, [], 'no option after --');
  assert.equal(codexLaunch('codex exec -- -C /p/wt').prompt, '-C');
});
test('a busy ledger: a launch with a name to reserve is refused with "run the command again"; one without fails open', (t) => {
  const f = fixture(t), lock = join(f.d, '.lock'); mkdirSync(lock);
  const busy = { tries: 1, sleep: () => {} };
  const call = (command, id) => handleBudget({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: id, tool_input: { command }, session_id: 's', cwd: f.repo }, { repo: f.repo, now: NOW, agyDir: f.agy, lockRetry: busy });
  assert.match(reason(call(f.ok(), 'toolu_1')), /could not be reserved.*Run the command again/);
  assert.deepEqual(call('agy -p "Build T" --output-format json > $(mktemp)', 'toolu_2'), {});
  rmSync(lock, { recursive: true }); assert.equal(f.launches().length, 0);
});
test('an output folder path that is a regular file: unchecked, recorded untracked, and the budget check still runs', (t) => {
  const f = fixture(t); mkdirSync(join(f.agy, '..'), { recursive: true }); writeFileSync(f.agy, 'not a folder');
  assert.deepEqual(f.call(f.ok(HEX, 'Build U')), {});
  assert.equal(f.diags('agy-output-unchecked').length, 1); assert.equal(f.launches()[0].meta.launch.out, null);
  overBudget(f);
  assert.match(reason(f.call(f.ok(), 'toolu_2')), /T: task cost USD 9\.01/);
});
test('an output folder inside a git work tree is unchecked: the hook records the run untracked and never makes the folder', (t) => {
  const f = fixture(t), tree = join(f.agy, '..', 'tree'); mkdirSync(join(tree, '.git'), { recursive: true });
  const inside = join(tree, 'deep', 'agy');
  const r = handleBudget({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'toolu_1', tool_input: { command: `agy -p "Build T" --output-format json > ${join(inside, `${HEX}.json`)}` }, session_id: 's', cwd: f.repo }, { repo: f.repo, now: NOW, agyDir: inside });
  assert.deepEqual(r, {}); assert.equal(existsSync(inside), false);
  assert.match(f.diags('agy-output-unchecked')[0].detail, /git work tree/); assert.equal(f.launches()[0].meta.launch.out, null);
});
