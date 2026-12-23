#!/usr/bin/env node
// STDLIB ONLY. Claude SubagentStop/Stop capture and PreToolUse budget hooks (spec §6.1, §6.6, D15).
// It never commits, pushes or creates a repository: what happens to the records is the project's choice.
// bin/init.mjs runs its own copy of this with --skill-dir (and --remove when tracking is switched off).
import { realpathSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { currentSession, deliveryDir, sessionPath, sessionsDir, resolveOwnerRepo } from './lib/paths.mjs';
import { peopleWithoutSteps } from './lib/dispatches.mjs';
import { listRuns } from './lib/plan.mjs';
import { checkoutOf, git as gitq, gitState } from './lib/git.mjs';
import { installRecordProblem, planAgents, rosterNews, rosterNewsText } from './lib/plan-agents.mjs';
import { UNCONDITIONAL_CAVEATS, budgetCheckText, readDiagnostics } from './lib/report.mjs';
import { budgetCheckState } from './lib/budget.mjs';
import { pricesAge, pricesStaleText } from './lib/cost.mjs';
import { NONE_BOUND_BY, PLAN_LINK_DEFAULT, planLinkMode } from './lib/plan-link.mjs';

export const MARKER = '_delivery';
export const skillRootOf = (url = import.meta.url) => dirname(dirname(fileURLToPath(url)));
const posix = (p) => p.split('\\').join('/');
const readJson = (p, fb) => { if (!existsSync(p)) return fb; try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return fb; } };
/** Why a settings file cannot be read as settings, or null. Writing it back would drop every key it holds, so install and
 * --remove stop on this instead. A missing or empty file holds nothing to lose and is not a problem. The file is read
 * directly and only "no such file" means missing: `existsSync` is false for a permission error too (a folder on the way
 * with no search permission), and that file is there. */
export function settingsProblem(file) {
  let text; try { text = readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; return `cannot be read (${e.code ?? 'error'})`; }
  if (!text.trim()) return null;
  let parsed; try { parsed = JSON.parse(text); } catch (e) { return `is not valid JSON (${String(e.message).split('\n')[0]})`; }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? null : 'is not a JSON object';
}
const settingsFile = (repo, local) => join(repo, '.claude', local ? 'settings.local.json' : 'settings.json');
const HOOK_FILES = ['dispatch-hook.mjs', 'budget-hook.mjs'];
const DEFAULT_REL = '.claude/skills/delivery-monitor';
const inside = (rel) => rel !== '' && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
const gitTop = (dir) => { try { return realpathSync(execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20000 }).trim()); } catch { return null; } };

/** Where, relative to the target, the hook commands point. Always a copy INSIDE the target: a copy in another checkout or a
 * linked worktree would wire the target to files it does not own, and every SubagentStop fails once that worktree is gone.
 * The running copy is used when it lives in the target; otherwise the target's copy at the same place in its checkout, else
 * at the default install place. Null when the target has no copy of the hooks. */
export function hookRel(target, root = skillRootOf()) {
  const t = realpathSync(target), r = realpathSync(root), top = gitTop(r);
  // A linked worktree may sit inside the target's folder; its copy is still not the target's own.
  const own = posix(relative(t, r)); if (inside(own) && (!top || top === t)) return own;
  for (const rel of [top && posix(relative(top, r)), DEFAULT_REL]) if (rel && inside(rel) && HOOK_FILES.every((h) => existsSync(join(t, rel, 'hooks', h)))) return rel;
  return null;
}

/** An explicit --repo must name a repository root, a linked worktree root, or a folder outside any repository. A folder
 * inside a repository would otherwise resolve to that repository, and the install would write a project nobody named. */
function explicitRepoProblem(dir) {
  if (!existsSync(dir)) return `--repo ${dir} does not exist`;
  const top = gitTop(dir), real = realpathSync(dir);
  if (top && top !== real) return `--repo ${dir} is inside the repository ${top}, not its root; pass the root`;
  const owner = resolveOwnerRepo(dir);
  return realpathSync(owner) !== real ? `--repo ${dir} belongs to ${owner} (a linked worktree or a submodule); run it there` : null;
}

const writeJson = (p, o) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, `${JSON.stringify(o, null, 2)}\n`); };

export function installClaude(repo, rel, { local = false, remove = false } = {}) {
  const file = settingsFile(repo, local);
  const problem = settingsProblem(file); if (problem) throw new Error(`${file} ${problem}`);
  const existed = existsSync(file);
  const settings = readJson(file, {}); settings.hooks = settings.hooks && typeof settings.hooks === 'object' ? settings.hooks : {};
  for (const [event, script, flag] of [['SubagentStop', 'dispatch-hook.mjs', ' --stop'], ['Stop', 'dispatch-hook.mjs', ' --session-stop'], ['PreToolUse', 'budget-hook.mjs', '']]) {
    const kept = (Array.isArray(settings.hooks[event]) ? settings.hooks[event] : []).filter(e => !e || !e[MARKER]);
    if (!remove) kept.push({ matcher: '*', hooks: [{ type: 'command', command: `node "\${CLAUDE_PROJECT_DIR}/${posix(join(rel, 'hooks', script))}"${flag}`, timeout: 30 }], [MARKER]: true });
    if (kept.length) settings.hooks[event] = kept; else delete settings.hooks[event];
  }
  if (!Object.keys(settings.hooks).length) delete settings.hooks;
  // --remove on a settings file that never existed, with nothing else left to write, must not
  // conjure an empty settings.json into existence.
  if (remove && !existed && !Object.keys(settings).length) return file;
  writeJson(file, settings); return file;
}

const BEGIN = '# >>> delivery-monitor (managed)', END = '# <<< delivery-monitor';
const ROOT_PATTERNS = ['.agents/telemetry/delivery/reports/', '.agents/telemetry/delivery/.lock/', '.agents/telemetry/delivery/.pending-*'];
const INNER_PATTERNS = ['/delivery/reports/', '/delivery/.lock/', '/delivery/.pending-*'];
// The step, link and diagnostic files. Their lines live in the delivery folder's own .gitignore, so they hold whichever repository
// the folder belongs to, now or later.
const RECORD_PATTERNS = ['/dispatches-*.jsonl', '/links-*.jsonl', '/diagnostics-*.jsonl'];
const RECORD_MODES = ['local', 'shared'];
const blockRe = () => new RegExp(`\\n?${BEGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^\\n]*[\\s\\S]*?${END}\\n?`);
const textOf = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : '');
const hasBlock = (file) => blockRe().test(textOf(file));
function spliceBlock(file, lines, note) {
  const stripped = textOf(file).replace(blockRe(), '\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${stripped.replace(/\n*$/, stripped ? '\n\n' : '')}${BEGIN} — ${note}\n${lines.join('\n')}\n${END}\n`);
}
const recordIgnore = (repo) => join(deliveryDir(repo), '.gitignore');
/** "local": git ignores the step and diagnostic files, the choice of a new install. "shared": the project commits them, as every
 * install did before the choice existed. The ignore files on disk are the only record of it. */
export function recordsMode(repo, git = gitq) {
  if (hasBlock(recordIgnore(repo))) return 'local';
  if (hasBlock(join(repo, '.gitignore')) || hasBlock(join(repo, '.agents', 'telemetry', '.gitignore'))) return 'shared';
  return existsSync(deliveryDir(repo)) && git(deliveryDir(repo), ['ls-files', '--', 'dispatches-*.jsonl']) ? 'shared' : 'local';
}
export function installIgnoreBlocks(repo, { records = recordsMode(repo) } = {}) {
  const note = 'transients only; plans/events/calibration stay COMMITTED', file = recordIgnore(repo);
  const tel = join(repo, '.agents', 'telemetry'), hadTelemetry = existsSync(tel);
  // First: with only the root block on disk, a later run would take this for an install from before the choice.
  if (records === 'local') spliceBlock(file, RECORD_PATTERNS, 'step records stay on this machine; to commit them: install-hooks.mjs --records shared');
  spliceBlock(join(repo, '.gitignore'), ROOT_PATTERNS, note);
  if (hadTelemetry) spliceBlock(join(tel, '.gitignore'), INNER_PATTERNS, note);
  if (records === 'shared' && hasBlock(file)) { const rest = textOf(file).replace(blockRe(), '\n').trim(); if (rest) writeFileSync(file, `${rest}\n`); else rmSync(file); }
  return { root: 'installed', inner: hadTelemetry ? 'installed' : 'skipped (no .agents/telemetry)', records };
}

export function telemetryMode(repo) { return existsSync(join(repo, '.agents', 'telemetry', '.git')) ? 'submodule' : 'plain-dir'; }

// F6: `--no-index` answers purely from the .gitignore files on disk, so it works both before and
// after .agents/telemetry becomes a submodule (unlike a plain
// `git check-ignore -q <probe>`, which refuses any pathspec inside a registered submodule's working
// tree). If check-ignore refuses for some other reason, `checkIgnoreOne` returns `hit: null` rather
// than guessing, and the fallback in `checkPatterns` reads the owner's actual `.gitignore` and looks
// for the pattern as a literal line, in any block — never a probe compared against itself.
// Default `gitExec(cwd, args) → { ok, status, reason? }`: the direct spawn, with git's first stderr
// line as `reason`; doctor injects its hardened runner (no `reason`, so the exit status stands in).
function gitExecq(cwd, args) {
  try { execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] }); return { ok: true, status: 0 }; }
  catch (e) { return { ok: false, status: typeof e.status === 'number' ? e.status : null, reason: (e.stderr ? String(e.stderr) : String(e.message)).trim().split('\n')[0] || null }; }
}
function checkIgnoreOne(cwd, probe, gitExec) {
  const r = gitExec(cwd, ['check-ignore', '-q', '--no-index', '--', probe]);
  if (r.ok) return { hit: true };
  if (r.status === 1) return { hit: false };
  return { hit: null, reason: r.reason || `exit ${r.status}` };
}
function gitignoreLines(cwd) {
  const file = join(cwd, '.gitignore');
  if (!existsSync(file)) return null;
  try { return readFileSync(file, 'utf8').split('\n').map((l) => l.trim()); } catch { return null; }
}
function checkPatterns(cwd, patterns, probeOf, gitExec) {
  let fellBack = false, undetermined = null;
  const okCount = patterns.reduce((n, p) => {
    const r = checkIgnoreOne(cwd, probeOf(p), gitExec);
    let hit = r.hit;
    if (hit === null) {
      fellBack = true;
      const lines = gitignoreLines(cwd);
      if (lines === null) { undetermined = undetermined ?? r.reason; hit = false; } else hit = lines.includes(p.trim());
    }
    return n + (hit ? 1 : 0);
  }, 0);
  return { okCount, total: patterns.length, fellBack, undetermined };
}
function renderIgnoreLine(label, res) {
  if (res.undetermined) return `ignore ${label}: undetermined (git refused: ${res.undetermined})`;
  return `ignore ${label}: ${res.okCount === res.total ? 'ok' : 'MISSING'} (${res.okCount}/${res.total})${res.fellBack ? ' (pattern-check)' : ''}`;
}

// F6: check-ignore only proves the PATTERN matches a probe path; it never proves git would actually
// skip these paths on a real `git add -A` inside the telemetry repo (e.g. a typo'd pattern can still
// look right to the eye). Untracked, unignored transients are exactly what `git add -A` would stage;
// `ls-files --others --exclude-standard` lists them read-only, with no index of any kind written.
const TRANSIENT = ['delivery/reports', 'delivery/.lock', 'delivery/.pending-*'];
function stagingLeaks(tel, git) {
  const out = git(tel, ['ls-files', '--others', '--exclude-standard', '--', ...TRANSIENT]);
  return out == null ? null : out.split('\n').filter(Boolean);
}

/** One structured finding per doctor line. `git(cwd, args) → string|null` (lib/git.mjs `git` contract) and
 * `gitExec(cwd, args) → { ok, status, reason? }` default to direct spawns; doctor injects its hardened runner. */
export function doctorFindings(repo, rel, { env = process.env, git = gitq, gitExec = gitExecq, now = Date.now(), checkout: ranIn = null } = {}) {
  const physical = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };
  const asked = physical(repo);
  repo = resolveOwnerRepo(repo, git);
  const checkout = asked === physical(repo) ? 'main' : 'linked';
  const findings = [];
  const add = (severity, line, fix = null) => findings.push({ severity, message: line, fix, checkout, line });
  // A settings file that does not parse reads as "no hooks" below; say why, so "not wired" is not taken for "never installed".
  for (const name of ['settings.json', 'settings.local.json']) {
    const problem = settingsProblem(join(repo, '.claude', name));
    if (problem) add('warning', `settings: .claude/${name} ${problem} — its hooks are not read and install-hooks.mjs will not replace it; fix the file by hand`);
  }
  const asObject = (v) => (v && typeof v === 'object' ? v : {});
  const settings = asObject(readJson(join(repo, '.claude', 'settings.json'), {})), local = asObject(readJson(join(repo, '.claude', 'settings.local.json'), {}));
  const entries = (event, script, flag = '') => [...(settings.hooks?.[event] ?? []), ...(local.hooks?.[event] ?? [])].flatMap(e =>
    e?.matcher === '*' ? (e.hooks ?? []).filter(h => h.type === 'command' && h.command?.includes(`${posix(join(rel, 'hooks', script))}"${flag}`)) : []);
  const fix = `node ${rel}/scripts/install-hooks.mjs`;
  const stops = entries('SubagentStop', 'dispatch-hook.mjs', ' --stop');
  if (stops.some(h => h.async !== true)) add('ok', `hook: wired (Claude SubagentStop, marker ${MARKER})`);
  else if (stops.length) add('info', 'hook: wired (async) - re-run install-hooks.mjs to make it synchronous', fix);
  else add('warning', `hook: not wired (Claude SubagentStop, marker ${MARKER})`, fix);
  // The session Stop hook records the main session's own steps.
  if (entries('Stop', 'dispatch-hook.mjs', ' --session-stop').length) add('ok', 'session hook: wired (Claude Stop, main-session steps)');
  else add('warning', `session hook: not wired (Claude Stop, marker ${MARKER}) - the main session's own steps are not recorded`, fix);
  // The budget hook must be synchronous to deny, so an async entry does not count.
  const budget = entries('PreToolUse', 'budget-hook.mjs').some(h => h.async !== true);
  add(budget ? 'ok' : 'warning', `budget hook: ${budget ? 'wired' : 'MISSING'} (Claude PreToolUse, synchronous Agent|Task + subagent calls + Codex launches)`, budget ? null : fix);
  // Wired is not the same as working: the hook allows what it cannot evaluate, and says so only in the diagnostics file.
  const check = budgetCheckState(repo, { now });
  add(check.off || check.unreadable ? 'warning' : 'ok', `budget check: ${budgetCheckText(check)}`);
  // The plan-link check lives in the budget hook; this says which mode it runs in.
  try { const mode = planLinkMode(repo); add('info', `plan link: ${mode}${mode === PLAN_LINK_DEFAULT ? ' (default unless the profile sets planLink)' : ''}`); }
  catch (e) { add('warning', `plan link: the hook allows every unlinked dispatch (${String(e.message).split('\n')[0]})`); }
  add('info', `step records: ${recordsMode(repo, git)}`);
  const others = peopleWithoutSteps(repo); if (others) add('info', `steps not on this machine: ${others} ${others === 1 ? 'person has' : 'people have'} events here and no step records`);
  const runs = listRuns(repo); add('info', `plans: ${runs.filter((r) => r.status === 'open').length} open, ${runs.length} total`);
  add('info', `sessions bound: ${existsSync(sessionsDir(repo)) ? readdirSync(sessionsDir(repo)).length : 0}`);
  // The count alone hid that the orchestrating session was never bound — say so for THIS session.
  const me = currentSession(env);
  if (me) {
    let mine = null; try { mine = JSON.parse(readFileSync(sessionPath(repo, me.host, me.session), 'utf8')).plan; } catch { /* unbound */ }
    const open = runs.filter((r) => r.status === 'open').map((r) => r.run);
    if (mine) add('info', `this session: ${me.host}:${me.session} -> ${mine}${open.includes(mine) ? '' : ' (not open — the hook records nothing for it)'}`);
    else add('info', `this session: ${me.host}:${me.session} unbound${open.length ? ` — the hook records this session's dispatches only once bound (or when its branch maps to one open run): delivery.mjs session set --plan <${open.join('|')}>` : ''}`);
  }
  const rootRes = checkPatterns(repo, ROOT_PATTERNS, (p) => p.replace(/\*$/, 'x').replace(/\/$/, '/x'), gitExec);
  add(rootRes.undetermined || rootRes.okCount !== rootRes.total ? 'warning' : 'ok', renderIgnoreLine('root', rootRes));
  const tel = join(repo, '.agents', 'telemetry'); const mode = telemetryMode(repo); add('info', `telemetry: ${mode}${mode === 'plain-dir' ? ' (records are plain files of this project)' : ''}`);
  // An older version of this script set up a telemetry submodule and could leave files it could not put back here.
  const stash = `${tel}.pre-submodule`;
  if (existsSync(stash)) {
    const stranded = readdirSync(stash);
    add('warning', `stranded interim files: ${stranded.length} in .agents/telemetry.pre-submodule (${stranded.join(', ')}) — move the files back by hand, then rm -r .agents/telemetry.pre-submodule`);
  }
  if (mode === 'submodule') {
    const innerRes = checkPatterns(tel, INNER_PATTERNS, (p) => p.replace(/^\//, '').replace(/\*$/, 'x').replace(/\/$/, '/x'), gitExec);
    add(innerRes.undetermined || innerRes.okCount !== innerRes.total ? 'warning' : 'ok', renderIgnoreLine('inner', innerRes));
    const tracked = (git(tel, ['ls-files', '--', ...TRANSIENT]) ?? '').split('\n').filter(Boolean);
    add(tracked.length ? 'warning' : 'ok', `tracked transients: ${tracked.length}${tracked.length ? ` — ${tracked.join(', ')} (git -C .agents/telemetry rm --cached <path>)` : ''}`);
    const leaked = stagingLeaks(tel, git);
    if (leaked === null) add('warning', 'staging: undetermined (ls-files failed)');
    else add(leaked.length ? 'warning' : 'ok', `staging: ${leaked.length ? 'LEAKING' : 'ok'} (ls-files: ${leaked.length ? `would stage ${leaked.join(', ')}` : 'no untracked transient path'})`);
    const s = gitState(tel, git); add(s.unmerged.length || s.merging ? 'warning' : 'ok', `telemetry git: unmerged=${s.unmerged.length} merging=${s.merging} dirty=${s.dirty} unpushed=${s.unpushed ?? 'no upstream'}`);
  }
  const diag = existsSync(deliveryDir(repo)) ? readdirSync(deliveryDir(repo)).filter((f) => f.startsWith('diagnostics-')) : [];
  // A stop hook that failed captured nothing for that dispatch; the count is said here because nothing else shows it. It counts
  // lines, not subagents: the hook writes at most one line per session and agent within its recent diagnostics window.
  let stopFailed = 0; try { stopFailed = readDiagnostics(repo)['stop-hook-failed']; } catch { /* the line count below still prints */ }
  add('info', `diagnostics: ${diag.reduce((n, f) => n + readFileSync(join(deliveryDir(repo), f), 'utf8').split('\n').filter(Boolean).length, 0)} line(s)${stopFailed ? `, stop-hook-failed=${stopFailed} (${stopFailed} stop hook failure(s) on record: the spend of those dispatches may be missing from the totals, not zero)` : ''}`);
  // Printed only when stale: a model missing from an old table is unpriced, and nothing else says so.
  const stalePrices = pricesStaleText(pricesAge(repo, { now }));
  if (stalePrices) add('warning', `prices: stale — ${stalePrices}`);
  const open = runs.filter((r) => r.status === 'open'), newsOf = open.length ? rosterNews(repo, { checkout: ranIn ?? asked }) : null;
  const recordProblem = open.length ? installRecordProblem(repo, { checkout: ranIn ?? asked }) : null;
  if (recordProblem) add('warning', `roster: ${recordProblem}`);
  for (const r of open) {
    const news = planAgents(r) ? rosterNewsText(r, newsOf(r)) : null;
    if (news) add('warning', `roster: ${news}`);
    else add(planAgents(r) ? 'ok' : 'warning', `roster: ${r.run} ${planAgents(r) ? 'valid' : 'INVALID (refresh with plan roster)'}`);
  }
  if (existsSync(sessionsDir(repo))) {
    for (const f of readdirSync(sessionsDir(repo)).filter((n) => n.endsWith('.json')).sort()) {
      let sess = null; try { sess = JSON.parse(readFileSync(join(sessionsDir(repo), f), 'utf8')); } catch { /* surfaced generically below */ }
      if (!sess || typeof sess !== 'object') { add('warning', `session: ${f} malformed`); continue; }
      if (sess.bound_by === NONE_BOUND_BY) { add('ok', `session: ${sess.host}:${sess.session} -> none (dispatches outside any plan on purpose: ${sess.reason ?? 'no reason'})`); continue; }
      const owner = runs.find((r) => r.run === sess.plan);
      const status = !owner ? 'missing' : owner.status === 'closed' ? 'closed' : 'ok';
      // A binding to a closed plan is history (plans are meant to be closed), not something to fix.
      add(status === 'missing' ? 'warning' : 'ok', `session: ${sess.host}:${sess.session} -> ${sess.plan} ${status}`);
    }
  }
  return findings;
}

export function doctorReport(repo, rel, opts = {}) {
  const f = doctorFindings(repo, rel, opts);
  const lines = f.map((x) => x.line);
  for (const c of UNCONDITIONAL_CAVEATS) lines.push(`caveat: ${c}`);
  const ok = !f.some((x) => x.severity === 'warning');
  lines.push(`doctor: ${ok ? 'ok' : 'attention'}`);
  return { lines, ok };
}

const SWITCHES = ['--doctor', '--ignore-only', '--local', '--no-submodule', '--remove'], VALUE_FLAGS = ['--repo', '--host', '--skill-dir', '--records'];
const USAGE_TEXT = `Usage: node install-hooks.mjs [--repo <dir>] [--local] [--remove] [--doctor]

With no flag: wires the SubagentStop and Stop capture hooks and the PreToolUse budget hook into .claude/settings.json of the
project and adds the managed .gitignore blocks. It never commits, pushes or creates a repository.

  --repo <dir>     the project to write to (default: CLAUDE_PROJECT_DIR, else the working directory)
  --skill-dir <d>  the installed copy of this skill to wire, relative to the project (default: found by itself)
  --local          write .claude/settings.local.json instead of .claude/settings.json
  --no-submodule   accepted for older callers; it changes nothing, since no submodule is ever created
  --remove         take this skill's hook entries out again; the records and their ignore lines stay
  --records <m>    local: git ignores the step records (a new install); shared: the project commits them; changes only this
  --ignore-only    add or refresh only the managed .gitignore blocks; wires nothing
  --doctor         report the wiring and the telemetry state; writes nothing, always exits 0
  --host claude    the only supported host
  --help, -h       print this text; writes nothing
`;
/** The first thing wrong with the command line, or null. A flag this script does not know is refused, never ignored: a
 * mistyped --doctor must not run a full install. */
function argvProblem(argv) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (SWITCHES.includes(a)) continue;
    if (!VALUE_FLAGS.includes(a)) return `unknown argument ${a}; run with --help for the flags`;
    if (argv[i + 1] == null || argv[i + 1].startsWith('--')) return `${a} needs a value`;
    i++;
  }
  return null;
}
export function main(argv = process.argv.slice(2), repo = process.env.CLAUDE_PROJECT_DIR ?? process.cwd()) {
  // Help and a refused command line come before anything is resolved or written.
  if (argv.includes('--help') || argv.includes('-h')) { process.stdout.write(USAGE_TEXT); return 0; }
  const bad = argvProblem(argv); if (bad) { process.stderr.write(`USAGE(${bad})\n`); return 2; }
  const has = (f) => argv.includes(f); const val = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : null; };
  // An explicit --repo wins over cwd and CLAUDE_PROJECT_DIR, and must name the root it means.
  const explicit = val('--repo'); const problem = explicit != null && explicitRepoProblem(explicit);
  if (problem) { process.stderr.write(`USAGE(${problem})\n`); return 2; }
  const checkout = checkoutOf(explicit ?? repo); repo = resolveOwnerRepo(explicit ?? repo);
  const host = val('--host') ?? 'claude'; if (host !== 'claude') { process.stderr.write(`UNSUPPORTED-HOST(${host})\n`); return 2; }
  // The package's own copy wires the copy it installed; the caller names that place, because neither copy can infer it.
  const named = val('--skill-dir');
  if (named != null && !has('--remove') && !(inside(posix(named)) && HOOK_FILES.every((h) => existsSync(join(repo, named, 'hooks', h))))) { process.stderr.write(`USAGE(--skill-dir ${named} holds no delivery-monitor hooks inside ${repo})\n`); return 2; }
  const rel = named != null ? posix(named) : hookRel(repo);
  // Review fix (spec §6.5/D21): doctor always exits 0 — `ok` is informational only, printed as the
  // final `doctor: ok`/`doctor: attention` line (doctorReport), never mapped to a nonzero exit.
  if (has('--doctor')) { const d = doctorReport(repo, rel ?? posix(relative(repo, skillRootOf())), { env: process.env, checkout }); for (const l of d.lines) console.log(l); return 0; }
  const remove = has('--remove'), records = val('--records');
  if (records != null) {
    if (!RECORD_MODES.includes(records)) { process.stderr.write(`USAGE(--records takes ${RECORD_MODES.join(' or ')})\n`); return 2; }
    installIgnoreBlocks(repo, { records }); console.log(`step records: ${records}`); return 0;
  }
  if (has('--ignore-only')) { console.log(`step records: ${installIgnoreBlocks(repo).records}`); return 0; }
  if (!remove && rel == null) { process.stderr.write(`USAGE(no copy of the delivery-monitor hooks inside ${repo}; install the skill there first, then run its own install-hooks.mjs)\n`); return 2; }
  // Checked before the first write: a settings file that does not parse is never replaced, and nothing else is written either.
  const target = settingsFile(repo, has('--local')), unreadable = settingsProblem(target);
  if (unreadable) { process.stderr.write(`USAGE(${target} ${unreadable}; fix or delete the file, then run this again — nothing was written)\n`); return 2; }
  // Before the hooks, so no record is written that git would pick up. --remove leaves the ignore lines: the records stay on
  // disk, and another tool may stage the folder.
  const ig = remove ? null : installIgnoreBlocks(repo);
  const file = installClaude(repo, rel, { local: has('--local'), remove });
  console.log(`${remove ? 'REMOVED' : 'INSTALLED'} ${file}`);
  if (ig) { console.log(`ignore blocks: root=${ig.root} inner=${ig.inner}`); console.log(`step records: ${ig.records}`); }
  console.log(`telemetry: ${telemetryMode(repo)}`);
  return 0;
}
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main());
