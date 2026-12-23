import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, existsSync, symlinkSync  , rmdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installClaude, installIgnoreBlocks, doctorReport, doctorFindings, MARKER } from './install-hooks.mjs';
import { UNCONDITIONAL_CAVEATS } from './lib/report.mjs';
import { runPath, sessionPath, sessionsDir } from './lib/paths.mjs';

const SCRIPT = fileURLToPath(new URL('./install-hooks.mjs', import.meta.url));
const DELIVERY = fileURLToPath(new URL('./delivery.mjs', import.meta.url));
const ENV = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' };
/** No real home and no real git configuration for fixture creation (`g`, `tmp`) and for the scripts run with `isolated`:
 * a global `commit.gpgsign=true` with no key, or any other personal setting, must not reach them. */
const SANDBOX = mkdtempSync(join(tmpdir(), 'dm-install-home-'));
const ISOLATED = { HOME: SANDBOX, XDG_CONFIG_HOME: join(SANDBOX, '.config'), XDG_CACHE_HOME: join(SANDBOX, '.cache'), SDLC_SKILLS_CACHE_DIR: join(SANDBOX, '.cache', 'sdlc-skills'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const isolated = (repo) => ({ ...process.env, ...ENV, ...ISOLATED, CLAUDE_PROJECT_DIR: repo });
const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...ENV, ...ISOLATED } }).trim();
const tmp = () => { const r = mkdtempSync(join(tmpdir(), 'dm-install-')); g(r, 'init', '-q', '-b', 'main'); g(r, 'commit', '-q', '--allow-empty', '-m', 'root'); return r; };
const REL = '.claude/skills/delivery-monitor';
/** Gives a fixture its own installed copy of the two hook files, so the installer has something inside the target to wire. */
const stubHooks = (repo) => { mkdirSync(join(repo, REL, 'hooks'), { recursive: true }); for (const h of ['dispatch-hook.mjs', 'budget-hook.mjs']) writeFileSync(join(repo, REL, 'hooks', h), ''); return repo; };
/** A doctor run as a script takes the real clock. A project price table dated today keeps `doctor: ok` independent of the age
 * of the shipped table (older than 45 days, it is a warning finding). */
const freshPrices = (repo) => { const d = join(repo, '.agents', 'telemetry', 'delivery'); mkdirSync(d, { recursive: true }); writeFileSync(join(d, 'prices.json'), JSON.stringify({ as_of: new Date().toISOString().slice(0, 10), models: {} })); return repo; };
const hookCommands = (repo) => Object.values(JSON.parse(readFileSync(join(repo, '.claude', 'settings.json'), 'utf8')).hooks).flat().filter((e) => e[MARKER]).map((e) => e.hooks[0].command);
const runScript = (args, opts) => { try { return { code: 0, out: execFileSync('node', [SCRIPT, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }) }; } catch (e) { return { code: e.status, out: e.stdout, err: e.stderr }; } };
/** Makes .agents/telemetry a submodule on its own branch, as another telemetry tool or an older version of this one does. */
const telemetrySubmodule = (repo) => {
  const tel = join(repo, '.agents', 'telemetry'), tree = g(repo, 'hash-object', '-w', '-t', 'tree', '/dev/null');
  g(repo, 'update-ref', 'refs/heads/telemetry', g(repo, 'commit-tree', tree, '-m', 'telemetry: root'));
  g(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', '-b', 'telemetry', '--', './', '.agents/telemetry');
  writeFileSync(join(tel, 'README.md'), '# telemetry\n'); installIgnoreBlocks(repo); g(tel, 'add', '-A'); g(tel, 'commit', '-q', '-m', 'seed');
};

test('installClaude: marked entry, foreign entries and later user edits preserved, idempotent, --remove strips ours only', () => {
  const repo = tmp(); mkdirSync(join(repo, '.claude'), { recursive: true });
  writeFileSync(join(repo, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(npm test)'] }, hooks: { SubagentStop: [{ matcher: '*', hooks: [{ type: 'command', command: 'node tok.mjs --dispatch', timeout: 60, async: true }], _tokenomics: true }] } }, null, 2));
  const file = installClaude(repo, REL, {}); let s = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(s.hooks.SubagentStop.length, 2); const ours = s.hooks.SubagentStop.find((e) => e[MARKER]); assert.match(ours.hooks[0].command, /dispatch-hook\.mjs" --stop$/); assert.ok(ours.hooks[0].command.startsWith('node "${CLAUDE_PROJECT_DIR}/') && ours.hooks[0].command.includes(`${REL}/hooks/dispatch-hook.mjs`), ours.hooks[0].command); assert.notEqual(ours.hooks[0].async, true); assert.equal(ours.hooks[0].timeout, 30);
  assert.deepEqual(s.permissions, { allow: ['Bash(npm test)'] });
  installClaude(repo, REL, {}); s = JSON.parse(readFileSync(file, 'utf8')); assert.equal(s.hooks.SubagentStop.length, 2);
  s.hooks.SubagentStop.push({ matcher: 'x', hooks: [], note: 'user edit after install' }); writeFileSync(file, JSON.stringify(s));
  installClaude(repo, REL, { remove: true }); s = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(s.hooks.SubagentStop.length, 2); assert.ok(s.hooks.SubagentStop.some((e) => e._tokenomics)); assert.ok(s.hooks.SubagentStop.some((e) => e.note)); assert.ok(!s.hooks.SubagentStop.some((e) => e[MARKER]));
  assert.match(installClaude(repo, REL, { local: true }), /settings\.local\.json$/);
});

test('installIgnoreBlocks: root block replaced in place beside other owners; inner block created when the telemetry dir exists', () => {
  const repo = tmp();
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n# >>> tokenomics (managed)\n.agents/telemetry/automation/live/\n# <<< tokenomics\n');
  let r = installIgnoreBlocks(repo, {}); assert.equal(r.inner, 'skipped (no .agents/telemetry)');
  let gi = readFileSync(join(repo, '.gitignore'), 'utf8'); assert.match(gi, /# >>> delivery-monitor \(managed\)[\s\S]*\.agents\/telemetry\/delivery\/\.lock\/[\s\S]*# <<< delivery-monitor/); assert.match(gi, /tokenomics \(managed\)/);
  installIgnoreBlocks(repo, {}); assert.equal((readFileSync(join(repo, '.gitignore'), 'utf8').match(/delivery-monitor \(managed\)/g) || []).length, 1);
  mkdirSync(join(repo, '.agents', 'telemetry'), { recursive: true });
  r = installIgnoreBlocks(repo, {}); assert.equal(r.inner, 'installed'); assert.match(readFileSync(join(repo, '.agents', 'telemetry', '.gitignore'), 'utf8'), /\/delivery\/reports\//, 'created even though no inner .gitignore existed');
  assert.match(gi, /node_modules/);
});

const RECORDS = '.agents/telemetry/delivery';
const ignored = (repo, name, dir = repo, base = RECORDS) => { try { g(dir, 'check-ignore', '-q', '--no-index', '--', `${base}/${name}`); return true; } catch { return false; } };
const COMMITTABLE = ['events-t.jsonl', 'history-t.jsonl', 'runs/x.json', 'profile.json', 'calibration.json'];
test('a new install ignores the step and diagnostic files, and keeps events, plans and calibration committable', () => {
  const repo = tmp(); installIgnoreBlocks(repo);
  for (const f of ['dispatches-t.jsonl', 'diagnostics-t.jsonl']) assert.ok(ignored(repo, f), f);
  for (const f of COMMITTABLE) assert.ok(!ignored(repo, f), f);
});

test('a telemetry repository that another tool stages whole does not get the step files, also after --remove', () => {
  const repo = tmp(), tel = join(repo, '.agents', 'telemetry'), dir = join(tel, 'delivery');
  mkdirSync(dir, { recursive: true }); g(tel, 'init', '-q');
  stubHooks(repo);
  assert.equal(runScript(['--repo', repo], { cwd: repo, env: isolated(repo) }).code, 0); assert.equal(hookCommands(repo).length, 3);
  assert.equal(runScript(['--remove', '--repo', repo], { cwd: repo, env: isolated(repo) }).code, 0); assert.doesNotMatch(readFileSync(join(repo, '.claude', 'settings.json'), 'utf8'), /_delivery/);
  for (const f of ['dispatches-t.jsonl', 'diagnostics-t.jsonl', 'events-t.jsonl']) writeFileSync(join(dir, f), '{}\n');
  g(tel, 'add', '-A');
  assert.deepEqual(g(tel, 'ls-files', 'delivery').split('\n'), ['delivery/.gitignore', 'delivery/events-t.jsonl']);
});

test('an install from before the choice existed keeps committing its step files, through updates', () => {
  const repo = tmp();
  writeFileSync(join(repo, '.gitignore'), '# >>> delivery-monitor (managed) — transients only; plans/events/calibration stay COMMITTED\n.agents/telemetry/delivery/reports/\n# <<< delivery-monitor\n');
  for (let i = 0; i < 2; i++) { installIgnoreBlocks(repo); assert.ok(!ignored(repo, 'dispatches-t.jsonl')); assert.ok(ignored(repo, 'reports/x.html')); }
});

test('step files that are already tracked stay shared when the ignore block is missing', () => {
  const repo = tmp(), dir = join(repo, RECORDS);
  mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'dispatches-t.jsonl'), '{}\n'); g(repo, 'add', '-A');
  installIgnoreBlocks(repo);
  assert.ok(!ignored(repo, 'dispatches-t.jsonl'));
});

test('a tracked file of the same name elsewhere in the project does not make a new install shared', () => {
  const repo = tmp(); writeFileSync(join(repo, 'dispatches-example.jsonl'), '{}\n'); g(repo, 'add', '-A');
  installIgnoreBlocks(repo);
  assert.ok(ignored(repo, 'dispatches-t.jsonl'));
});

test('no hook is wired when the ignore lines cannot be written, and a later try still keeps the records local', () => {
  const repo = stubHooks(tmp()), blocked = join(repo, '.agents', 'telemetry', 'delivery', '.gitignore'); mkdirSync(blocked, { recursive: true });
  assert.notEqual(runScript(['--repo', repo], { cwd: repo, env: isolated(repo) }).code, 0);
  assert.equal(existsSync(join(repo, '.claude', 'settings.json')), false);
  rmdirSync(blocked);
  assert.equal(runScript(['--repo', repo], { cwd: repo, env: isolated(repo) }).code, 0);
  assert.ok(ignored(repo, 'dispatches-t.jsonl'));
});

test('--records shared and --records local switch the choice, wire nothing, and later installs keep it', () => {
  const repo = stubHooks(tmp()), cli = (...a) => runScript([...a, '--repo', repo], { cwd: repo, env: isolated(repo) });
  assert.equal(cli('--records', 'shared').code, 0); assert.ok(!ignored(repo, 'dispatches-t.jsonl'));
  assert.equal(existsSync(join(repo, '.claude', 'settings.json')), false);
  assert.equal(cli().code, 0); assert.ok(!ignored(repo, 'dispatches-t.jsonl'));
  assert.equal(cli('--records', 'local').code, 0); assert.ok(ignored(repo, 'dispatches-t.jsonl'));
  assert.equal(cli('--records', 'maybe').code, 2);
  assert.match(cli('--doctor').out, /step records: local/);
});

test('installer and doctor use the same main owner from a linked worktree', () => {
  const repo = tmp();
  const wt = join(mkdtempSync(join(tmpdir(), 'dm-linked-')), 'linked'); g(repo, 'commit', '-q', '--allow-empty', '-m', 'init'); g(repo, 'worktree', 'add', '-q', '-b', 'linked', wt); stubHooks(repo);
  execFileSync('node', [SCRIPT, '--no-submodule'], { cwd: wt, env: { ...process.env, CLAUDE_PROJECT_DIR: wt } });
  assert.equal(existsSync(join(repo, '.claude', 'settings.json')), true);
  assert.equal(existsSync(join(wt, '.claude', 'settings.json')), false);
  assert.deepEqual(doctorReport(wt, 'skills/delivery-monitor'), doctorReport(repo, 'skills/delivery-monitor'));
});

test('doctorReport: wiring, plans, every ignore pattern in its owner, tracked transients, git state, caveats', () => {
  const repo = tmp(); mkdirSync(join(repo, '.claude'), { recursive: true });
  let d = doctorReport(repo, REL);
  assert.ok(d.lines.some((l) => /hook: not wired/.test(l))); assert.ok(d.lines.some((l) => /plans: 0 open/.test(l))); assert.ok(d.lines.some((l) => /telemetry: plain-dir/.test(l))); assert.equal(d.ok, false);
  telemetrySubmodule(repo); installClaude(repo, REL, {}); installIgnoreBlocks(repo, {});
  d = doctorReport(repo, REL);
  // F6: proving fixture for the blocker — once .agents/telemetry is a real
  // submodule, a naive `git check-ignore -q <probe>` from the MAIN repo hits git's
  // "Pathspec '...' is in submodule" refusal and silently reports 0/3. This must read 3/3.
  assert.ok(d.lines.some((l) => /hook: wired/.test(l))); assert.ok(d.lines.some((l) => /ignore root: ok \(3\/3\)/.test(l))); assert.ok(d.lines.some((l) => /ignore inner: ok \(3\/3\)/.test(l))); assert.ok(d.lines.some((l) => /telemetry: submodule/.test(l))); assert.ok(d.lines.some((l) => /caveat: concurrency: best-effort/.test(l)));
  // F6: disposable-index staging check — proves git would actually skip these paths on a real
  // `add -A` in the telemetry repo (not just that a pattern string matches).
  assert.ok(d.lines.some((l) => /^staging: ok \(ls-files/.test(l)));
  // F6: git-state inspection, diagnostic only — never modifies the telemetry repo.
  assert.ok(d.lines.some((l) => /^telemetry git: unmerged=0 merging=false dirty=false/.test(l)));
  // F19: every unconditional caveat from the shared list is printed, not a hand-picked subset.
  for (const c of UNCONDITIONAL_CAVEATS) assert.ok(d.lines.includes(`caveat: ${c}`), `missing caveat: ${c}`);
  mkdirSync(join(repo, '.agents', 'telemetry', 'delivery', 'reports'), { recursive: true }); writeFileSync(join(repo, '.agents', 'telemetry', 'delivery', 'reports', 'x.html'), 'x');
  g(join(repo, '.agents', 'telemetry'), 'add', '-f', 'delivery/reports/x.html');
  d = doctorReport(repo, REL); assert.ok(d.lines.some((l) => /tracked transients: 1/.test(l))); assert.equal(d.ok, false);
});

test('doctorFindings: structured, severity per finding, unwired hook is a warning with the install command', () => {
  const repo = tmp();
  const f = doctorFindings(repo, REL);
  const hook = f.find((x) => /^hook:/.test(x.line));
  assert.equal(hook.severity, 'warning'); assert.match(hook.fix, /install-hooks\.mjs/);
  assert.deepEqual(doctorReport(repo, REL).lines.slice(0, f.length), f.map((x) => x.line));
});

test('doctorFindings: an unwired session Stop hook is a warning with the install command; the budget label names Codex launches', () => {
  const repo = tmp(); mkdirSync(join(repo, '.claude'), { recursive: true });
  installClaude(repo, REL, {});
  const wired = doctorFindings(repo, REL);
  assert.equal(wired.find((x) => /^session hook:/.test(x.line)).severity, 'ok');
  assert.match(wired.find((x) => /^budget hook:/.test(x.line)).line, /Codex launches/);
  const file = join(repo, '.claude', 'settings.json'), s = JSON.parse(readFileSync(file, 'utf8'));
  delete s.hooks.Stop; writeFileSync(file, JSON.stringify(s));
  const stop = doctorFindings(repo, REL).find((x) => /^session hook:/.test(x.line));
  assert.equal(stop.severity, 'warning'); assert.match(stop.line, /not wired \(Claude Stop/); assert.match(stop.fix, /install-hooks\.mjs$/);
});

test('staging check uses ls-files: untracked and tracked transients both detected, nothing staged', () => {
  const repo = tmp(); telemetrySubmodule(repo); const tel = join(repo, '.agents', 'telemetry');
  mkdirSync(join(tel, 'delivery'), { recursive: true });
  writeFileSync(join(tel, 'delivery', '.pending-x'), 'p');               // untracked, would be staged if ignore broke
  const ignore = join(tel, '.gitignore'); writeFileSync(ignore, readFileSync(ignore, 'utf8').replace('/delivery/.pending-*', ''));
  let d = doctorReport(repo, REL);
  assert.ok(d.lines.some((l) => /^staging: LEAKING \(ls-files: .*delivery\/\.pending-x/.test(l)), d.lines.join('\n'));
  assert.equal(g(tel, 'diff', '--cached', '--name-only'), '', 'doctor stages nothing');
  execFileSync('git', ['-C', tel, 'add', '-f', 'delivery/.pending-x']);
  d = doctorReport(repo, REL);
  assert.ok(d.lines.some((l) => /tracked transients: 1 — delivery\/\.pending-x/.test(l)), d.lines.join('\n'));
});

// Every git call on the doctorFindings path goes through the injected runner: a `git` first on PATH that
// leaves a sentinel proves no direct spawn remains, and a tree snapshot proves nothing is written.
test('doctorFindings: injected git/gitExec carry every git call (linked worktree included), and nothing is written', { skip: process.platform === 'win32' }, () => {
  const repo = tmp(); mkdirSync(join(repo, '.claude'), { recursive: true });
  telemetrySubmodule(repo); installClaude(repo, REL, {}); installIgnoreBlocks(repo, {});
  const wt = join(mkdtempSync(join(tmpdir(), 'dm-linked-')), 'linked'); g(repo, 'worktree', 'add', '-q', '-b', 'linked', wt);
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = mkdtempSync(join(tmpdir(), 'dm-fakebin-')), sentinel = join(bin, 'DIRECT_GIT_RAN');
  writeFileSync(join(bin, 'git'), `#!/bin/sh\ntouch '${sentinel}'\nexit 1\n`, { mode: 0o755 });
  const calls = [];
  const git = (cwd, args) => { calls.push(args[0]); try { return execFileSync(realGit, ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; } };
  const gitExec = (cwd, args) => { calls.push(args[0]); try { execFileSync(realGit, ['-C', cwd, ...args], { stdio: 'ignore' }); return { ok: true, status: 0 }; } catch (e) { return { ok: false, status: e.status ?? null }; } };
  const snap = (dir) => { const out = []; const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else { const s = statSync(p); out.push(`${p} ${s.size} ${s.mtimeMs}`); } } }; walk(dir); return out.sort(); };
  // The injected call runs first, on fresh fixture paths no other call has resolved: a default-runner
  // call before it would fill the owner cache and hide a direct spawn from the path helpers.
  const before = snap(repo);
  const path = process.env.PATH; process.env.PATH = `${bin}:${path}`;
  let f; try { f = doctorFindings(wt, REL, { env: {}, git, gitExec }); } finally { process.env.PATH = path; }
  const expected = doctorFindings(repo, REL, { env: {} });
  assert.equal(existsSync(sentinel), false, 'a direct git spawn bypassed the injected runner');
  assert.deepEqual(snap(repo), before, 'doctorFindings wrote into the project');
  assert.ok(calls.includes('check-ignore') && calls.includes('ls-files') && calls.includes('worktree'), calls.join(','));
  assert.deepEqual(f.map((x) => x.line), expected.map((x) => x.line));
  assert.ok(f.every((x) => x.checkout === 'linked') && expected.every((x) => x.checkout === 'main'));
});

test('F6 fallback: when check-ignore refuses, the fallback reads the real .gitignore (present vs absent pattern), not a tautological probe-vs-itself check', () => {
  // A plain (non-git) directory: `git check-ignore --no-index` refuses with "not a git repository"
  // for every probe, forcing every ROOT_PATTERNS check through the fallback.
  const dir = mkdtempSync(join(tmpdir(), 'dm-norepo-'));
  writeFileSync(join(dir, '.gitignore'), 'node_modules/\n.agents/telemetry/delivery/reports/\nsomething/else/\n');
  const d = doctorReport(dir, REL);
  // Exactly one of the three ROOT_PATTERNS is a literal line in that file. A tautological
  // probe-derived-from-the-same-pattern check would read either 0/3 or 3/3 regardless of content;
  // reading the real file must land on 1/3.
  assert.ok(d.lines.some((l) => /^ignore root: MISSING \(1\/3\) \(pattern-check\)$/.test(l)), d.lines.join('\n'));
});

test('F6 fallback: a missing .gitignore during the fallback is undetermined, not a false ok/MISSING', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dm-norepo-'));
  const d = doctorReport(dir, REL);
  assert.ok(d.lines.some((l) => /^ignore root: undetermined \(git refused: .+\)$/.test(l)), d.lines.join('\n'));
  assert.equal(d.ok, false);
});

test('doctor names the files an older version left in the stash folder', () => {
  const repo = tmp(), stash = join(repo, '.agents', 'telemetry.pre-submodule');
  mkdirSync(stash, { recursive: true }); writeFileSync(join(stash, 'collide.txt'), 'interim content\n');
  const d = doctorReport(repo, REL);
  assert.ok(d.lines.some((l) => l === 'stranded interim files: 1 in .agents/telemetry.pre-submodule (collide.txt) — move the files back by hand, then rm -r .agents/telemetry.pre-submodule'), d.lines.join('\n'));
  assert.equal(d.ok, false);
});

test('installClaude --remove never creates settings.json (or settings.local.json) when none existed', () => {
  const repo = tmp();
  const file = installClaude(repo, REL, { remove: true });
  assert.equal(existsSync(file), false);
  const localFile = installClaude(repo, REL, { remove: true, local: true });
  assert.equal(existsSync(localFile), false);
});

// Review fix (spec §6.5/D21): doctor always exits 0, whether or not it is `ok` — `ok` is purely
// informational, surfaced as the trailing `doctor: ok`/`doctor: attention` line. This replaces the
// earlier "doctor exits 1 when not ok" contract.
test('doctor always exits 0, not ok — both the standalone script and `delivery.mjs doctor` — with an informational doctor: ok/attention line', () => {
  const repo = freshPrices(stubHooks(tmp())); mkdirSync(join(repo, '.claude'), { recursive: true });
  const notOk = execFileSync('node', [SCRIPT, '--doctor'], { cwd: repo, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: repo } });
  assert.match(notOk, /doctor: attention/);
  const dNotOk = execFileSync('node', [DELIVERY, 'doctor'], { cwd: repo, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: repo } });
  assert.match(dNotOk, /doctor: attention/);
  execFileSync('node', [SCRIPT, '--no-submodule'], { cwd: repo, env: { ...process.env, CLAUDE_PROJECT_DIR: repo } });
  const okOut = execFileSync('node', [SCRIPT, '--doctor'], { cwd: repo, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: repo } });
  assert.match(okOut, /doctor: ok/);
  const dOkOut = execFileSync('node', [DELIVERY, 'doctor'], { cwd: repo, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: repo } });
  assert.match(dOkOut, /doctor: ok/);
});

test('doctorReport: git-state surfaces a dirty telemetry tree without touching it (no unmerged/merging state exercised here)', () => {
  const repo = tmp(); mkdirSync(join(repo, '.claude'), { recursive: true });
  telemetrySubmodule(repo); installClaude(repo, REL, {}); installIgnoreBlocks(repo, {});
  const tel = join(repo, '.agents', 'telemetry');
  writeFileSync(join(tel, 'README.md'), 'dirty edit\n');
  const d = doctorReport(repo, REL);
  assert.ok(d.lines.some((l) => /^telemetry git: unmerged=0 merging=false dirty=true/.test(l)));
  // g() trims output, so the leading unstaged-status space is gone; the surviving 'M' (not
  // staged-and-unstaged 'MM', and not committed away) proves doctor read but never touched it.
  assert.equal(g(tel, 'status', '--porcelain'), 'M README.md', 'doctor must never stage/commit/discard — dirty state left exactly as found');
  assert.equal(g(tel, 'diff', '--cached'), '', 'doctor must never stage the dirty file');
});

test('doctorReport: per-open-run roster validity (tampered map_sha256 → INVALID) and per-session ok/closed/missing lines', () => {
  const repo = tmp();
  const cli = (...args) => execFileSync('node', [DELIVERY, ...args], { cwd: repo, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: repo } });
  const block = (runId, ref) => ({ campaign_id: 'sec', run_id: runId, version: 1, factory: 'feature-development', observation_start: '2026-09-14T00:00:00Z', source_epoch: { from: '2026-09-14T00:00:00Z', until: null, integration_ref: 'main' }, campaign: { ref: 'sec' }, mission_kind: 'group', missions: [{ ref: 'G1', sequence: 1, tasks: [{ ref }] }] });
  const write = (name, obj) => { writeFileSync(join(repo, name), `\`\`\`json delivery-plan\n${JSON.stringify(obj)}\n\`\`\`\n`); return name; };
  cli('plan', 'register', '--from', write('p1.md', block('run-1', 'TASK-001')), '--id', 'reg-1', '--created-at', '2026-09-14T00:00:00Z');
  cli('plan', 'register', '--from', write('p2.md', block('run-2', 'TASK-002')), '--id', 'reg-2', '--created-at', '2026-09-14T00:00:00Z');
  cli('session', 'set', '--host', 'claude', '--session', 's1', '--plan', 'sec/run-1');
  cli('session', 'set', '--host', 'claude', '--session', 's2', '--plan', 'sec/run-2');
  // A session file can name a plan that no longer resolves (e.g. an orphaned/hand-edited file) —
  // `session set` itself always validates the plan exists, so this is written directly.
  mkdirSync(sessionsDir(repo), { recursive: true });
  writeFileSync(sessionPath(repo, 'claude', 'ghost'), `${JSON.stringify({ host: 'claude', session: 'ghost', plan: 'sec/does-not-exist', at: '2026-09-14T00:00:00.000Z' })}\n`);
  cli('plan', 'close', '--plan', 'sec/run-2');
  // Tamper run-1's saved roster snapshot — a stale/hand-edited `map_sha256` must be caught by
  // `validRoster`, not silently trusted.
  const runFile = runPath(repo, 'sec/run-1');
  const rec = JSON.parse(readFileSync(runFile, 'utf8'));
  rec.roster = { ...rec.roster, map_sha256: 'deadbeef'.repeat(8) };
  writeFileSync(runFile, `${JSON.stringify(rec, null, 2)}\n`);
  const d = doctorReport(repo, REL);
  assert.ok(d.lines.some((l) => /^roster: sec\/run-1 INVALID \(refresh with plan roster\)$/.test(l)), d.lines.join('\n'));
  // run-2 is closed, so it no longer appears in the open-run roster check.
  assert.ok(!d.lines.some((l) => l.startsWith('roster: sec/run-2 ')));
  assert.ok(d.lines.some((l) => l === 'session: claude:s1 -> sec/run-1 ok'), d.lines.join('\n'));
  assert.ok(d.lines.some((l) => l === 'session: claude:s2 -> sec/run-2 closed'), d.lines.join('\n'));
  assert.ok(d.lines.some((l) => l === 'session: claude:ghost -> sec/does-not-exist missing'), d.lines.join('\n'));
  assert.equal(d.ok, false);
  assert.match(d.lines.join('\n'), /doctor: attention/);
});

test('script: --host copilot exits 2 UNSUPPORTED-HOST; default installs and prints INSTALLED', () => {
  const repo = stubHooks(tmp()); mkdirSync(join(repo, '.claude'), { recursive: true });
  let code = 0, err = ''; try { execFileSync('node', [SCRIPT, '--host', 'copilot'], { cwd: repo, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: repo }, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { code = e.status; err = e.stderr; }
  assert.equal(code, 2); assert.match(err, /^UNSUPPORTED-HOST\(copilot\)/);
  const out = execFileSync('node', [SCRIPT, '--no-submodule'], { cwd: repo, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: repo } });
  assert.match(out, /INSTALLED .*settings\.json/); assert.match(out, /telemetry: plain-dir/); assert.ok(existsSync(join(repo, '.claude', 'settings.json')));
});

test('doctor: says whether THIS session is bound; a binding to a closed plan is history, not attention', () => {
  const repo = tmp();
  const cli = (...args) => execFileSync('node', [DELIVERY, ...args], { cwd: repo, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: repo, CLAUDE_CODE_SESSION_ID: '' } });
  const block = (runId) => ({ campaign_id: 'sec', run_id: runId, version: 1, factory: 'feature-development', observation_start: '2026-09-14T00:00:00Z', source_epoch: { from: '2026-09-14T00:00:00Z', until: null, integration_ref: 'main' }, campaign: { ref: 'sec' }, mission_kind: 'group', missions: [{ ref: 'G1', sequence: 1, tasks: [{ ref: 'TASK-001' }] }] });
  for (const r of ['run-1', 'run-2']) { writeFileSync(join(repo, `${r}.md`), `\`\`\`json delivery-plan\n${JSON.stringify(block(r))}\n\`\`\`\n`); cli('plan', 'register', '--from', `${r}.md`, '--id', r, '--created-at', '2026-09-14T00:00:00Z'); }
  const unbound = doctorReport(repo, REL, { env: { CLAUDE_CODE_SESSION_ID: 'me' } }).lines;
  assert.ok(unbound.includes('this session: claude:me unbound — the hook records this session\'s dispatches only once bound (or when its branch maps to one open run): delivery.mjs session set --plan <sec/run-1|sec/run-2>'), unbound.join('\n'));
  assert.ok(!doctorReport(repo, REL, { env: {} }).lines.some((l) => l.startsWith('this session:')));
  cli('session', 'set', '--host', 'claude', '--session', 'me', '--plan', 'sec/run-2');
  cli('plan', 'close', 'sec/run-2');
  const d = doctorReport(repo, REL, { env: { CLAUDE_CODE_SESSION_ID: 'me' } });
  assert.ok(d.lines.includes('this session: claude:me -> sec/run-2 (not open — the hook records nothing for it)'), d.lines.join('\n'));
  assert.ok(d.lines.includes('session: claude:me -> sec/run-2 closed'));
  assert.ok(!d.lines.some((l) => /^session: .* (missing|malformed)$/.test(l)));
});

 test('budget hooks install synchronously, doctor checks paths and flags async, removal preserves foreign entries', () => {
  const repo=tmp();installClaude(repo,REL);installIgnoreBlocks(repo);
  const path=join(repo,'.claude/settings.json'),s=JSON.parse(readFileSync(path,'utf8'));
  const pre=s.hooks.PreToolUse.find(e=>e[MARKER]);assert.equal(pre.matcher,'*');
  assert.match(pre.hooks[0].command,/budget-hook\.mjs/);assert.notEqual(pre.hooks[0].async,true);
  assert.ok(doctorReport(repo,REL).lines.some(l=>/budget.*wired/.test(l)));
  pre.hooks[0].async=true;writeFileSync(path,JSON.stringify(s));
  assert.ok(doctorReport(repo,REL).lines.some(l=>/budget.*MISSING/.test(l)));
  installClaude(repo,REL,{remove:true});assert.ok(doctorReport(repo,REL).lines.some(l=>/budget.*MISSING/.test(l)));
 });

 test('delivery doctor resolves an aliased repository before deriving hook script paths', () => {
  const repo=freshPrices(stubHooks(tmp())), base=mkdtempSync(join(tmpdir(),'dm-doctor-alias-')), alias=join(base,'a/b/c/d/e/alias');
  mkdirSync(join(base,'a/b/c/d/e'),{recursive:true});symlinkSync(repo,alias,'dir');
  execFileSync('node',[SCRIPT,'--no-submodule'],{cwd:repo,env:{...process.env,CLAUDE_PROJECT_DIR:repo}});
  const output=execFileSync('node',[DELIVERY,'doctor'],{cwd:alias,encoding:'utf8',env:{...process.env,CLAUDE_PROJECT_DIR:alias,CLAUDE_CODE_SESSION_ID:''}});
  assert.match(output,/hook: wired/);assert.match(output,/budget hook: wired/);assert.match(output,/doctor: ok/);
 });

const asyncEntry = (script, flag = '') => ({ matcher: '*', hooks: [{ type: 'command', command: `node "\${CLAUDE_PROJECT_DIR}/${REL}/hooks/${script}"${flag}`, timeout: 30, async: true }], [MARKER]: true });

test('doctor: an async SubagentStop entry is reported as wired (async) with a re-run hint, not as not wired', () => {
  const repo = tmp(); mkdirSync(join(repo, '.claude'), { recursive: true });
  writeFileSync(join(repo, '.claude', 'settings.json'), JSON.stringify({ hooks: { SubagentStop: [asyncEntry('dispatch-hook.mjs', ' --stop')] } }));
  const hook = doctorFindings(repo, REL).find((x) => /^hook:/.test(x.line));
  assert.equal(hook.line, 'hook: wired (async) - re-run install-hooks.mjs to make it synchronous');
  assert.doesNotMatch(hook.line, /not wired/);
});

test('doctor: every SubagentStop/budget fix hint names the hook installer', () => {
  const repo = tmp();
  const fixes = doctorFindings(repo, REL).filter((x) => /^(hook|budget hook):/.test(x.line)).map((x) => x.fix);
  assert.equal(fixes.length, 2); for (const f of fixes) assert.match(f, /install-hooks\.mjs$/);
});

test('install/--remove honour an explicit --repo over cwd and CLAUDE_PROJECT_DIR', () => {
  const c1 = stubHooks(tmp()), c2 = stubHooks(tmp()); const env = { ...process.env, CLAUDE_PROJECT_DIR: c2 };
  const settings = (r) => join(r, '.claude', 'settings.json');
  execFileSync('node', [SCRIPT, '--no-submodule', '--repo', c1], { cwd: c2, env, encoding: 'utf8' });
  assert.ok(existsSync(settings(c1)), 'c1 written'); assert.ok(!existsSync(settings(c2)), 'c2 untouched');
  assert.ok(JSON.parse(readFileSync(settings(c1), 'utf8')).hooks.SubagentStop.some((e) => e[MARKER]));
  execFileSync('node', [SCRIPT, '--no-submodule', '--repo', c2], { cwd: c2, env, encoding: 'utf8' });
  execFileSync('node', [SCRIPT, '--remove', '--repo', c1], { cwd: c2, env, encoding: 'utf8' });
  assert.ok(!JSON.parse(readFileSync(settings(c1), 'utf8')).hooks, 'c1 stripped'); assert.ok(JSON.parse(readFileSync(settings(c2), 'utf8')).hooks.SubagentStop.some((e) => e[MARKER]), 'c2 still installed');
});

test('an explicit --repo that is a folder inside another repository is refused; the enclosing repository is not written', () => {
  const outer = stubHooks(tmp()); const inner = join(outer, 'fixture'); mkdirSync(inner);
  const r = runScript(['--no-submodule', '--repo', inner], { cwd: outer, env: { ...process.env, CLAUDE_PROJECT_DIR: outer } });
  assert.equal(r.code, 2, r.out); assert.match(r.err, /USAGE/);
  for (const f of ['.claude/settings.json', '.gitignore', 'fixture/.claude', 'fixture/.gitignore']) assert.ok(!existsSync(join(outer, f)), `${f} written`);
});

test('an explicit --repo whose ledger belongs to another checkout (a linked worktree of any git layout, a submodule) is refused; nothing is written', () => {
  const main = join(mkdtempSync(join(tmpdir(), 'dm-sep-')), 'main');
  g(tmpdir(), 'init', '-q', '-b', 'main', '--separate-git-dir', join(dirname(main), 'git'), main); stubHooks(main);
  g(main, 'add', '-A'); g(main, 'commit', '-q', '-m', 'skill');
  const wt = join(dirname(main), 'wt'); g(main, 'worktree', 'add', '-q', '-b', 'wt', wt);
  const sub = tmp(); stubHooks(sub); g(sub, 'add', '-A'); g(sub, 'commit', '-q', '-m', 'skill');
  g(main, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'vendored');
  for (const target of [wt, join(main, 'vendored')]) {
    const r = runScript(['--no-submodule', '--repo', target], { cwd: target, env: { ...process.env, CLAUDE_PROJECT_DIR: target } });
    assert.equal(r.code, 2, r.out); assert.match(r.err, /USAGE\(.*belongs to/);
    for (const f of [join(main, '.claude/settings.json'), join(target, '.claude/settings.json')]) assert.ok(!existsSync(f), `${f} written`);
  }
});

test('run from a linked worktree, the hook command points at the main checkout\'s own copy, never into the worktree', () => {
  const repo = stubHooks(tmp()); g(repo, 'add', '-A'); g(repo, 'commit', '-q', '-m', 'skill');
  const wt = join(mkdtempSync(join(tmpdir(), 'dm-linked-')), 'linked'); g(repo, 'worktree', 'add', '-q', '-b', 'linked', wt);
  // The worktree's own installed copy of the real skill runs the install, as an agent in that worktree would.
  execFileSync('cp', ['-R', `${fileURLToPath(new URL('..', import.meta.url))}/.`, join(wt, REL)]);
  execFileSync('node', [join(wt, REL, 'scripts', 'install-hooks.mjs'), '--no-submodule'], { cwd: wt, env: { ...process.env, CLAUDE_PROJECT_DIR: wt } });
  const cmds = hookCommands(repo); assert.equal(cmds.length, 3);
  for (const c of cmds) { assert.ok(c.includes(`\${CLAUDE_PROJECT_DIR}/${REL}/hooks/`), c); assert.ok(!c.includes('..'), c); }
});

test('run from a linked worktree nested inside the main checkout, install and doctor use the main checkout\'s own copy', () => {
  const repo = stubHooks(tmp()); g(repo, 'add', '-A'); g(repo, 'commit', '-q', '-m', 'skill');
  const wt = join(repo, '.claude', 'worktrees', 'linked'); g(repo, 'worktree', 'add', '-q', '-b', 'linked', wt);
  execFileSync('cp', ['-R', `${fileURLToPath(new URL('..', import.meta.url))}/.`, join(wt, REL)]);
  const script = join(wt, REL, 'scripts', 'install-hooks.mjs'), env = { ...process.env, CLAUDE_PROJECT_DIR: wt };
  execFileSync('node', [script, '--no-submodule'], { cwd: wt, env });
  const cmds = hookCommands(repo); assert.equal(cmds.length, 3);
  for (const c of cmds) { assert.ok(c.includes(`\${CLAUDE_PROJECT_DIR}/${REL}/hooks/`), c); assert.ok(!c.includes('worktrees'), c); }
  const doctor = execFileSync('node', [script, '--doctor'], { cwd: wt, env, encoding: 'utf8' });
  assert.match(doctor, /budget hook: wired/); assert.doesNotMatch(doctor, /MISSING|not wired/);
});

test('a target with no installed copy of the hooks is refused and nothing is written', () => {
  const repo = tmp();
  const r = runScript(['--no-submodule', '--repo', repo], { cwd: repo, env: { ...process.env, CLAUDE_PROJECT_DIR: repo } });
  assert.equal(r.code, 2, r.out); assert.match(r.err, /USAGE/);
  assert.ok(!existsSync(join(repo, '.claude', 'settings.json'))); assert.ok(!existsSync(join(repo, '.gitignore')));
  assert.equal(g(repo, 'status', '--porcelain'), '');
});

test('--remove still works when the target no longer has the hook files', () => {
  const repo = stubHooks(tmp());
  execFileSync('node', [SCRIPT, '--no-submodule', '--repo', repo], { cwd: repo, env: { ...process.env, CLAUDE_PROJECT_DIR: repo } });
  execFileSync('rm', ['-rf', join(repo, '.claude', 'skills')]);
  const r = runScript(['--remove', '--repo', repo], { cwd: repo, env: { ...process.env, CLAUDE_PROJECT_DIR: repo } });
  assert.equal(r.code, 0, r.err); assert.ok(!JSON.parse(readFileSync(join(repo, '.claude', 'settings.json'), 'utf8')).hooks);
});

// A settings file that does not parse is never replaced: every other key in it would be lost.
const BROKEN = '{\n  "permissions": { "allow": ["Bash(npm test)"] },\n  "hooks": {},\n}\n';
const brokenSettings = (name = 'settings.json') => { const repo = stubHooks(tmp()); g(repo, 'add', '-A'); g(repo, 'commit', '-q', '-m', 'skill'); mkdirSync(join(repo, '.claude'), { recursive: true }); writeFileSync(join(repo, '.claude', name), BROKEN); return repo; };

test('install on a settings file that does not parse exits 2 naming the file and writes nothing', () => {
  const repo = brokenSettings(); const before = g(repo, 'status', '--porcelain', '--untracked-files=all');
  const r = runScript(['--repo', repo], { cwd: repo, env: isolated(repo) });
  assert.equal(r.code, 2, r.out);
  assert.match(r.err, /^USAGE\(.*\.claude\/settings\.json is not valid JSON.*\)\n$/, r.err);
  assert.equal(readFileSync(join(repo, '.claude', 'settings.json'), 'utf8'), BROKEN, 'settings file replaced');
  assert.ok(!existsSync(join(repo, '.gitignore')), '.gitignore written'); assert.ok(!existsSync(join(repo, '.agents')), 'telemetry bootstrapped'); assert.ok(!existsSync(join(repo, '.gitmodules')), '.gitmodules written');
  assert.equal(g(repo, 'status', '--porcelain', '--untracked-files=all'), before);
  assert.throws(() => g(repo, 'rev-parse', '--verify', 'refs/heads/telemetry'), 'telemetry branch created');
});

test('--remove on a settings file that does not parse exits 2 and writes nothing', () => {
  const repo = brokenSettings(); writeFileSync(join(repo, '.gitignore'), 'node_modules/\n# >>> delivery-monitor (managed)\n.agents/telemetry/delivery/.lock/\n# <<< delivery-monitor\n');
  const ignore = readFileSync(join(repo, '.gitignore'), 'utf8');
  const r = runScript(['--remove', '--repo', repo], { cwd: repo, env: isolated(repo) });
  assert.equal(r.code, 2, r.out); assert.match(r.err, /^USAGE\(.*\.claude\/settings\.json is not valid JSON.*\)\n$/, r.err);
  assert.equal(readFileSync(join(repo, '.claude', 'settings.json'), 'utf8'), BROKEN); assert.equal(readFileSync(join(repo, '.gitignore'), 'utf8'), ignore, 'ignore block removed');
});

test('--local checks settings.local.json: a broken one is refused, a broken settings.json beside it is left alone', () => {
  const local = brokenSettings('settings.local.json');
  const r = runScript(['--no-submodule', '--local', '--repo', local], { cwd: local, env: isolated(local) });
  assert.equal(r.code, 2, r.out); assert.match(r.err, /^USAGE\(.*settings\.local\.json is not valid JSON/, r.err);
  assert.equal(readFileSync(join(local, '.claude', 'settings.local.json'), 'utf8'), BROKEN); assert.ok(!existsSync(join(local, '.gitignore')));
  const shared = brokenSettings();
  const ok = runScript(['--no-submodule', '--local', '--repo', shared], { cwd: shared, env: isolated(shared) });
  assert.equal(ok.code, 0, ok.err); assert.equal(readFileSync(join(shared, '.claude', 'settings.json'), 'utf8'), BROKEN, 'the file not being written is untouched');
  assert.ok(JSON.parse(readFileSync(join(shared, '.claude', 'settings.local.json'), 'utf8')).hooks.SubagentStop.some((e) => e[MARKER]));
});

test('a settings file whose top level is not an object is refused; a missing or empty one still installs', () => {
  for (const body of ['[]', 'null', '"x"']) {
    const repo = stubHooks(tmp()); mkdirSync(join(repo, '.claude'), { recursive: true }); writeFileSync(join(repo, '.claude', 'settings.json'), body);
    const r = runScript(['--no-submodule', '--repo', repo], { cwd: repo, env: isolated(repo) });
    assert.equal(r.code, 2, `${body}: ${r.out}`); assert.match(r.err, /^USAGE\(.*settings\.json is not a JSON object/, r.err);
    assert.equal(readFileSync(join(repo, '.claude', 'settings.json'), 'utf8'), body);
  }
  for (const body of [null, '', ' \n']) {
    const repo = stubHooks(tmp()); mkdirSync(join(repo, '.claude'), { recursive: true }); if (body != null) writeFileSync(join(repo, '.claude', 'settings.json'), body);
    const r = runScript(['--no-submodule', '--repo', repo], { cwd: repo, env: isolated(repo) });
    assert.equal(r.code, 0, r.err); assert.equal(hookCommands(repo).length, 3);
  }
});

test('installClaude itself refuses to replace a settings file that does not parse', () => {
  const repo = brokenSettings();
  for (const opts of [{}, { remove: true }]) assert.throws(() => installClaude(repo, REL, opts), /settings\.json is not valid JSON/);
  assert.equal(readFileSync(join(repo, '.claude', 'settings.json'), 'utf8'), BROKEN);
});

test('doctor reports a settings file that does not parse as a warning finding and still exits 0', () => {
  const repo = brokenSettings();
  const f = doctorFindings(repo, REL).find((x) => /^settings:/.test(x.line));
  assert.ok(f, 'no settings finding'); assert.equal(f.severity, 'warning'); assert.match(f.line, /^settings: \.claude\/settings\.json is not valid JSON/);
  const r = runScript(['--doctor', '--repo', repo], { cwd: repo, env: isolated(repo) });
  assert.equal(r.code, 0, r.err); assert.match(r.out, /^settings: \.claude\/settings\.json is not valid JSON/m); assert.match(r.out, /doctor: attention/);
  assert.equal(readFileSync(join(repo, '.claude', 'settings.json'), 'utf8'), BROKEN);
  const clean = stubHooks(tmp()); assert.ok(!doctorFindings(clean, REL).some((x) => /^settings:/.test(x.line)), 'a missing settings file is no finding');
});

test('doctor: the diagnostics line counts stop-hook-failed lines when there are any, and is unchanged when there are none', () => {
  const repo = tmp(); const dir = join(repo, '.agents', 'telemetry', 'delivery'); mkdirSync(dir, { recursive: true });
  const line = (kind, agent) => `${JSON.stringify({ at: '2026-11-20T10:00:00.000Z', kind, session: 's', agent_id: agent, detail: 'x' })}\n`;
  writeFileSync(join(dir, 'diagnostics-u.jsonl'), line('unbound-session', 'a'));
  assert.ok(doctorReport(repo, REL).lines.includes('diagnostics: 1 line(s)'));
  writeFileSync(join(dir, 'diagnostics-u.jsonl'), line('unbound-session', 'a') + line('stop-hook-failed', 'a') + line('stop-hook-failed', 'b'));
  const f = doctorFindings(repo, REL).find((x) => x.line.startsWith('diagnostics:'));
  assert.equal(f.line, 'diagnostics: 3 line(s), stop-hook-failed=2 (2 stop hook failure(s) on record: the spend of those dispatches may be missing from the totals, not zero)');
  assert.equal(f.severity, 'info');
});

test('doctor: a recent budget-check-unavailable diagnostic is a warning finding with its reason; none is an ok line; exit stays 0', () => {
  const repo = stubHooks(tmp()); const dir = join(repo, '.agents', 'telemetry', 'delivery'); mkdirSync(dir, { recursive: true });
  const now = Date.parse('2026-11-20T12:00:00Z');
  const check = () => doctorFindings(repo, REL, { now }).find((x) => x.line.startsWith('budget check:'));
  assert.deepEqual([check().severity, check().line], ['ok', 'budget check: ok (no budget-check-unavailable diagnostic in the last 7 days)']);
  const line = (at, detail, session) => `${JSON.stringify({ at, kind: 'budget-check-unavailable', session, agent_id: null, detail })}\n`;
  writeFileSync(join(dir, 'diagnostics-u.jsonl'), line('2026-11-01T00:00:00.000Z', 'long ago', 'old'));
  assert.equal(check().severity, 'ok');
  writeFileSync(join(dir, 'diagnostics-u.jsonl'), line('2026-11-01T00:00:00.000Z', 'long ago', 'old') + line('2026-11-19T10:00:00.000Z', 'invalid budgetSoftMultiplier', 's3'));
  assert.deepEqual([check().severity, check().line], ['warning', 'budget check: OFF since 2026-11-19T10:00:00.000Z — invalid budgetSoftMultiplier (session s3; 1 session(s) could not evaluate in the last 7 days; their calls were allowed)']);
  assert.equal(doctorReport(repo, REL, { now }).ok, false);
  // The scripts take the real clock: a diagnostic written now is inside the window.
  writeFileSync(join(dir, 'diagnostics-u.jsonl'), line(new Date().toISOString(), 'child transcript unavailable', 'live'));
  for (const [script, args] of [[SCRIPT, ['--doctor']], [DELIVERY, ['doctor']]]) {
    const out = execFileSync('node', [script, ...args], { cwd: repo, encoding: 'utf8', env: isolated(repo) });
    assert.match(out, /^budget check: OFF since .* — child transcript unavailable \(session live;/m); assert.match(out, /doctor: attention/);
  }
});

test('doctor: a price table more than 45 days old is a warning finding naming the date and the file; a fresh one adds no line; exit stays 0', () => {
  const repo = stubHooks(tmp()); const dir = join(repo, '.agents', 'telemetry', 'delivery'); mkdirSync(dir, { recursive: true });
  const DAY = 86_400_000, shipped = JSON.parse(readFileSync(new URL('../references/prices.json', import.meta.url), 'utf8')).as_of, t0 = Date.parse(shipped);
  const prices = (now) => doctorFindings(repo, REL, { now }).find((x) => x.line.startsWith('prices:'));
  assert.equal(prices(t0 + 45 * DAY), undefined);
  const f = prices(t0 + 46 * DAY);
  assert.equal(f.severity, 'warning');
  assert.equal(f.line, `prices: stale — price table as of ${shipped} is 46 days old (limit 45): a model released since then is unpriced and its tasks are left out of calibration — update the delivery-monitor skill (references/prices.json), or price newer models in .agents/telemetry/delivery/prices.json`);
  assert.equal(doctorReport(repo, REL, { now: t0 + 46 * DAY }).ok, false);
  // The scripts take the real clock: a project table dated long ago is stale whenever this runs.
  writeFileSync(join(dir, 'prices.json'), JSON.stringify({ as_of: '2020-01-01', models: {} }));
  for (const [script, args] of [[SCRIPT, ['--doctor']], [DELIVERY, ['doctor']]]) {
    const out = execFileSync('node', [script, ...args], { cwd: repo, encoding: 'utf8', env: isolated(repo) });
    assert.match(out, /^prices: stale — price table as of 2020-01-01 is \d+ days old \(limit 45\): .* update \.agents\/telemetry\/delivery\/prices\.json \(its models and its as_of date\)$/m); assert.match(out, /doctor: attention/);
  }
});

// A settings file that exists but cannot be read is not a missing file. `existsSync` says false for it when a folder on the way
// has no search permission, so the check must read the file and take only ENOENT for "missing".
test('install and --remove on a settings file that cannot be read exit 2 naming the file and write nothing', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, (t) => {
  for (const args of [[], ['--remove']]) {
    const repo = stubHooks(tmp()); g(repo, 'add', '-A'); g(repo, 'commit', '-q', '-m', 'skill');
    // The settings file is a link into a folder with no search permission: it is there, and nothing can read it.
    const locked = mkdtempSync(join(tmpdir(), 'dm-install-locked-')); mkdirSync(join(locked, 'inner'));
    writeFileSync(join(locked, 'inner', 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(npm test)'] } }));
    symlinkSync(join(locked, 'inner', 'settings.json'), join(repo, '.claude', 'settings.json'));
    g(repo, 'add', '-A'); g(repo, 'commit', '-q', '-m', 'settings link');
    chmodSync(locked, 0o000); t.after(() => { try { chmodSync(locked, 0o755); } catch { /* already restored */ } });
    assert.equal(existsSync(join(repo, '.claude', 'settings.json')), false, 'the fixture is the case existsSync gets wrong');
    const before = g(repo, 'status', '--porcelain', '--untracked-files=all');
    const r = runScript([...args, '--repo', repo], { cwd: repo, env: isolated(repo) });
    assert.equal(r.code, 2, `${args}: ${r.out}${r.err}`);
    assert.match(r.err, /^USAGE\(.*\.claude\/settings\.json cannot be read \(EACCES\); .*nothing was written\)\n$/, r.err);
    for (const f of ['.gitignore', '.agents', '.gitmodules']) assert.ok(!existsSync(join(repo, f)), `${args}: ${f} written`);
    assert.throws(() => g(repo, 'rev-parse', '--verify', 'refs/heads/telemetry'), 'telemetry branch created');
    assert.equal(g(repo, 'status', '--porcelain', '--untracked-files=all'), before);
    assert.throws(() => installClaude(repo, REL, args.length ? { remove: true } : {}), /settings\.json cannot be read \(EACCES\)/);
    const f = doctorFindings(repo, REL).find((x) => /^settings:/.test(x.line));
    assert.ok(f, 'doctor: no settings finding'); assert.equal(f.severity, 'warning'); assert.match(f.line, /^settings: \.claude\/settings\.json cannot be read \(EACCES\)/);
    chmodSync(locked, 0o755);
    assert.deepEqual(JSON.parse(readFileSync(join(locked, 'inner', 'settings.json'), 'utf8')), { permissions: { allow: ['Bash(npm test)'] } }, 'the linked file is untouched');
  }
});

test('--help and -h print the usage, exit 0 and write nothing, whatever else is on the line', () => {
  for (const args of [['--help'], ['-h'], ['--no-submodule', '--help'], ['--remove', '-h']]) {
    const repo = stubHooks(tmp());
    const r = runScript(args, { cwd: repo, env: isolated(repo) });
    assert.equal(r.code, 0, args.join(' ')); assert.match(r.out, /^Usage: .*install-hooks\.mjs/); assert.match(r.out, /--no-submodule/); assert.match(r.out, /--remove/);
    assert.ok(!existsSync(join(repo, '.claude', 'settings.json')), `${args.join(' ')}: no settings written`);
    assert.ok(!existsSync(join(repo, '.gitignore')), `${args.join(' ')}: no .gitignore written`);
    assert.ok(!existsSync(join(repo, '.agents')), `${args.join(' ')}: no telemetry bootstrap`);
  }
});

test('an unknown flag, a stray argument or a value flag without its value is refused: exit 2, nothing written', () => {
  for (const [args, named] of [[['--no-submodul'], '--no-submodul'], [['--dry-run', '--no-submodule'], '--dry-run'], [['install'], 'install'], [['--no-submodule', '--repo'], '--repo'], [['--host'], '--host']]) {
    const repo = stubHooks(tmp());
    const r = runScript(args, { cwd: repo, env: isolated(repo) });
    assert.equal(r.code, 2, args.join(' ')); assert.match(r.err, /^USAGE\(/); assert.ok(r.err.includes(named), `${args.join(' ')}: names ${named}`);
    assert.ok(!existsSync(join(repo, '.claude', 'settings.json')), `${args.join(' ')}: no settings written`);
    assert.ok(!existsSync(join(repo, '.gitignore')), `${args.join(' ')}: no .gitignore written`);
  }
});
