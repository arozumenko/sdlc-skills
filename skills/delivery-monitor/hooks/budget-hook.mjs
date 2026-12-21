#!/usr/bin/env node
// Synchronous Claude PreToolUse: pre-dispatch and subagent tool calls. No decision on any unavailable input.
import { lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// The hook is wired with matcher `*`: it starts for every tool call of every session. Only an Agent/Task dispatch, a builder
// launch through Bash and a subagent's own calls can concern a budget, so the engine (the dispatch hook and scripts/lib) is
// loaded after that is known.
// Run as the hook, the entry reads the payload first and loads the engine only for such a call. Imported as a module, the
// engine is loaded at once, so `handleBudget` is ready and synchronous for its caller.
let bindByBranch, classifyStage, diagnose, findChildTranscript, noteEffort, resolveRefs, sessionRun, rosterOf, budgetedItem, budgetInputs, budgetRuns, canonicalBudgetItem, recordBudget,
  deliveryDir, ownerRepo, retryBusy, sha256, whoAmI, nowIso, withLock, taskCosts, taskKey, liveTaskCost, priorTaskCost, incrementalUsage, recordLaunch, planLinkMode, deliberatelyUnlinked, planLinkMessage,
  AGY_NAME, IN_WORK_TREE, agyDirProblem, agyModel, reservedAgyNames;
async function loadEngine() {
  ({ bindByBranch, classifyStage, diagnose, findChildTranscript, noteEffort, resolveRefs, sessionRun, rosterOf } = await import('./dispatch-hook.mjs'));
  ({ budgetedItem, budgetInputs, budgetRuns, canonicalBudgetItem, recordBudget } = await import('../scripts/lib/budget.mjs'));
  ({ deliveryDir, ownerRepo, retryBusy, sha256, whoAmI, nowIso, withLock } = await import('../scripts/lib/paths.mjs'));
  ({ taskCosts, taskKey, liveTaskCost, priorTaskCost } = await import('../scripts/lib/task-costs.mjs'));
  ({ incrementalUsage } = await import('../scripts/lib/transcript-usage.mjs'));
  ({ recordLaunch } = await import('../scripts/lib/codex-import.mjs'));
  ({ planLinkMode, deliberatelyUnlinked, planLinkMessage } = await import('../scripts/lib/plan-link.mjs'));
  ({ AGY_NAME, IN_WORK_TREE, agyDirProblem, agyModel, reservedAgyNames } = await import('../scripts/lib/agy-import.mjs'));
}
/** The builder launches in one Bash command, in order: `{ cli, dirs, ... }`. The command is split at `;`, `&&`, `||`, `|`, newlines and
 * parentheses, with quoted text, `#` comments and heredoc bodies left out, and each part read as words and redirection operators.
 * A launch is a simple command whose first word after any `NAME=value` words is `codex exec`, or `agy` with `--print`, `-p` or
 * `--prompt` before any `--` (also after `eval`). Its folders, from the command text alone: each `cd` before it that is still in
 * effect (not in a pipeline or a closed subshell; null when joined by `||`), then Codex's own `-C`/`--cd`. `$NAME` resolves only
 * from a bare `NAME=value` command earlier in the chain that is not joined by `||`; a folder that starts with `$PWD` is kept for
 * `launchCwd`; any other `$` leaves it unknown (null). Codex: `prompt`. An agy launch is `trackable` only in the strict shape
 * (`strictAgy`), which then gives its fields; nothing is read from any other agy command. */
const PWD = /^\$(?:\{PWD\}|PWD)(?=\/|$)/, ASSIGN = /^([A-Za-z_]\w*)=(.*)$/s;
const TOKENS = /\d*(?:>>|>&|>\||>|<<<|<<-?|<&|<>|<)|&>>?|(?:"[^"]*"|'[^']*'|[^\s"'<>])+/g, OP = /^(?:\d*(?:>>|>&|>\||>|<<<|<<-?|<&|<>|<)|&>>?)$/;
/** `codex exec` options that take a value: the word after one is not the prompt. */
const VALUE_FLAGS = new Set(['-m', '--model', '-c', '--config', '-p', '--profile', '-s', '--sandbox', '-i', '--image', '-o', '--output-last-message', '--output-schema', '--color', '--add-dir', '-a', '--ask-for-approval']);
const blank = (s) => s.replace(/"[^"]*"|'[^']*'/g, (q) => '_'.repeat(q.length));
const unquote = (w) => w.replace(/"([^"]*)"|'([^']*)'/g, (x, a, b) => a ?? b);
/** A `#` that starts an unquoted word comments out the rest of its line. */
const withoutComments = (text) => text.split('\n').map((line) => { const m = /(^|[\s;&|()])#/.exec(blank(line)); return m ? line.slice(0, m.index + m[1].length) : line; }).join('\n');
function withoutHeredocs(command) {
  const kept = []; let end = null;
  for (const line of command.split('\n')) {
    if (end) { if (line.replace(/^\t+/, '') === end) end = null; continue; }
    kept.push(line);
    const at = blank(line).indexOf('<<'), m = at < 0 ? null : /^<<-?\s*((?:[^\s;&|<>()'"]|'[^']*'|"[^"]*")+)/.exec(line.slice(at));
    if (m) end = m[1].replace(/['"]/g, '');
  }
  return kept.join('\n');
}
const PRINT = /^(?:--print|-p|--prompt)(?:=|$)/;
const SAFE = '[A-Za-z0-9_./:=@+,%-]+';
const STRICT_WORD = new RegExp(String.raw`"\$\(cat ([A-Za-z0-9_./-]+)\)"|"([^"$\`\\]*)"|'([^']*)'|(${SAFE})`, 'y');
const STRICT = /^(?:umask 077[ \t]*(?:;|&&)[ \t]*)?agy[ \t]+([\s\S]*?)[ \t]+>[ \t]*(\/[A-Za-z0-9_./-]+\.json)$/;
/** The one agy launch shape the hook tracks: optional `umask 077;` (or `&&`), then `agy` with words that are flags, flag values or one
 * quoted prompt (`"$(cat <literal path>)"` allowed), and exactly one redirect, `> /literal/absolute/path.json`, as the last word.
 * The `>` follows a space (so `2>` is no stdout redirect) and the path has no `.` or `..` segment. No other redirect, `#`, `$`,
 * separator or newline outside the quoted prompt. `{ prompt, model, outputJson, out }` (`prompt` null
 * when it is read from a file), else null. */
function strictAgy(command) {
  const m = STRICT.exec(command.trim());
  if (!m || m[2].split('/').some((s) => s === '.' || s === '..')) return null;
  const body = m[1], words = [];
  for (let i = 0; i < body.length;) {
    STRICT_WORD.lastIndex = i;
    const w = STRICT_WORD.exec(body);
    if (!w) return null;
    words.push({ text: w[0], quoted: w[4] === undefined, value: w[1] !== undefined ? null : w[2] ?? w[3] ?? w[4] });
    i = STRICT_WORD.lastIndex;
    const gap = /^[ \t]*/.exec(body.slice(i))[0];
    if (i < body.length && !gap) return null;
    i += gap.length;
  }
  if (words.filter((w) => w.quoted).length > 1 || words.some((w) => w.text === '--')) return null;
  const f = { prompt: null, model: null, outputJson: false, out: m[2] }; let print = false;
  for (let k = 0; k < words.length; k++) {
    const w = words[k].text, eq = w.indexOf('='), name = eq < 0 ? w : w.slice(0, eq), v = () => (eq < 0 ? words[++k] : { value: w.slice(eq + 1) });
    if (words[k].quoted) f.prompt = words[k].value;
    else if (PRINT.test(w)) { print = true; const x = v(); if (x) f.prompt = x.value; }
    else if (name === '--model') f.model = v()?.value ?? null;
    else if (name === '--output-format') f.outputJson = v()?.value === 'json';
  }
  return print ? f : null;
}
function builderLaunches(command) {
  const strict = strictAgy(command);
  if (strict) return [{ cli: 'agy', dirs: [], trackable: true, ...strict }];
  const text = withoutHeredocs(withoutComments(command)), flat = blank(text), scopes = [{ dirs: [], vars: {} }], found = [];
  const vars = () => Object.assign({}, ...scopes.map((s) => s.vars));
  const fold = (w, v = vars()) => { let d = unquote(w).replace(/\$\{(\w+)\}|\$(\w+)/g, (x, a, b) => v[a ?? b] ?? x); if (d === '~' || d.startsWith('~/')) d = join(homedir(), d.slice(1)); return d.replace(PWD, '').includes('$') ? null : d; };
  const SEP = /\n|;|&&|\|\||\||\(|\)/g;
  for (let from = 0, prev = null; ;) {
    const sep = SEP.exec(flat), next = sep?.[0] ?? null, words = text.slice(from, sep ? sep.index : text.length).match(TOKENS) ?? [];
    let i = 0; while (i < words.length && ASSIGN.test(words[i])) i++;
    const piped = prev === '|' || next === '|';
    // A bare assignment persists; one that may not run (joined by `||`) leaves the name unknown.
    if (i && i === words.length && !piped) for (const w of words) { const [, k, v] = ASSIGN.exec(w); scopes.at(-1).vars[k] = prev === '||' || next === '||' ? null : unquote(v); }
    const evaled = words[i] === 'eval', at = evaled ? i + 1 : i;
    if (words[i] === 'cd' && words[i + 1]) { if (!piped) scopes.at(-1).dirs.push(next === '||' || prev === '||' ? null : fold(words[i + 1])); }
    else if (words[i] === 'codex' && words[i + 1] === 'exec') {
      const dirs = scopes.flatMap((s) => s.dirs), args = []; let opts = true;
      for (let j = i + 2; j < words.length; j++) {
        if (OP.test(words[j])) j++; // a redirect's target
        else if (opts && words[j] === '--') opts = false;
        else if (opts && (words[j] === '-C' || words[j] === '--cd') && words[j + 1]) dirs.push(fold(words[++j]));
        else if (opts && words[j].startsWith('--cd=')) dirs.push(fold(words[j].slice(5)));
        else if (opts && VALUE_FLAGS.has(words[j])) j++; // an option's value
        else if (!opts || !words[j].startsWith('-')) args.push(unquote(words[j]));
      }
      // `codex exec resume --last [PROMPT]` or `codex exec resume <SESSION_ID> [PROMPT]`: the prompt follows the session.
      if (args[0] === 'resume') args.splice(0, words.includes('--last') ? 1 : 2);
      found.push({ cli: 'codex', dirs, prompt: args[0] ?? null });
    } else if (words[at] === 'agy' && words.slice(at + 1, (words.indexOf('--', at + 1) + 1 || words.length + 1) - 1).some((w) => PRINT.test(w))) {
      found.push({ cli: 'agy', dirs: scopes.flatMap((s) => s.dirs), trackable: false, prompt: null, model: null });
    }
    if (!sep) return found;
    if (sep[0] === '(') scopes.push({ dirs: [], vars: {} }); else if (sep[0] === ')' && scopes.length > 1) scopes.pop();
    from = sep.index + sep[0].length; if (words.length || sep[0] !== '\n') prev = sep[0];
  }
}
/** The first Codex launch of a command (`{ dirs, prompt }`), else null. */
function codexLaunch(command) { const l = builderLaunches(command).find((x) => x.cli === 'codex'); return l ? { dirs: l.dirs, prompt: l.prompt } : null; }
const launchesOf = (payload) => (payload?.tool_name === 'Bash' && typeof payload.tool_input?.command === 'string' ? builderLaunches(payload.tool_input.command) : []);
/** The folder a launch runs in: Claude's cwd, then each folder the command names, in order (`$PWD` is the folder reached so far);
 * null where one is unknown. */
function launchCwd(payload, launch = codexLaunch(payload.tool_input.command)) {
  let at = typeof payload.cwd === 'string' ? payload.cwd : null;
  for (let d of launch.dirs) {
    if (d !== null && PWD.test(d)) d = `.${d.replace(PWD, '')}`;
    at = d === null ? null : isAbsolute(d) ? d : at == null ? null : resolve(at, d);
  }
  return at;
}
/** The stage the Codex request itself names (its prompt argument), never the rest of the shell command; `unknown` when the
 * prompt is not on the command line (stdin, a heredoc, `-`). */
const launchStage = (command) => { const prompt = codexLaunch(command).prompt; return prompt && prompt !== '-' ? classifyStage(prompt) : 'unknown'; };
export { builderLaunches, codexLaunch, launchCwd, launchStage };
/** The fast guard, from the payload alone: an Agent/Task dispatch, a builder launch (Codex or agy) or a subagent's call, on Claude, with a session. A
 * subagent's SubagentHandback is exempt: it ends the run and is the only way its report reaches the caller, so refusing
 * it after a stop loses the report and makes the caller retry, which costs more than the stop saved. */
const concernsBudget = (payload, dir = null) => Boolean((!payload?.host || payload.host === 'claude') && payload?.tool_name !== 'SubagentHandback'
  && (((payload?.agent_id || ['Agent', 'Task'].includes(payload?.tool_name) || launchesOf(payload).length) && payload.session_id) || (dir && namesFolder(payload, dir))));
/** The agy output folder as `DELIVERY_AGY_DIR` or the default names it; `defaultAgyDir`, repeated here: importing it would load the
 * engine before the guard. */
const agyFolder = (env = process.env) => (env.DELIVERY_AGY_DIR ? resolve(env.DELIVERY_AGY_DIR) : join(homedir(), '.cache', 'delivery-monitor', 'agy'));
const real = (p) => { try { return realpathSync(p); } catch { return null; } };
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Whether a Bash call's raw text names the agy output folder as a whole path (followed by `/`, a quote, whitespace or the end): as
 * configured, as its real path, and as `~/…`, `$HOME/…` or `${HOME}/…` when it is under the home folder. No parsing. */
function namesFolder(payload, dir) {
  if (payload?.tool_name !== 'Bash' || typeof payload.tool_input?.command !== 'string') return false;
  const paths = [...new Set([resolve(dir), real(dir)].filter(Boolean))], names = [...paths];
  for (const home of new Set([homedir(), real(homedir())].filter(Boolean))) {
    for (const p of paths) if (p.startsWith(`${home}/`)) { const rest = p.slice(home.length); names.push(`~${rest}`, `$HOME${rest}`, `\${HOME}${rest}`); }
  }
  return names.some((n) => new RegExp(`${escape(n)}(?=[/"'\\s]|$)`).test(payload.tool_input.command));
}
const GUARD_TEXT = 'This command names the agy output folder but is not a trackable agy launch. Only `umask 077; agy --print "…" --model <id> --output-format json > <folder>/<hex>.json` may name it; read an agy reply with the Read tool, not through Bash.';

/** A top-level dispatch or Codex launch from a session linked to no open plan, by the profile's `planLink`: "off" nothing, "warn" one
 * line of context for the agent, "require" a refusal. A session told to dispatch outside any plan (`session set --none`) is left
 * alone. It never refuses on evidence it cannot read: that is one `plan-link-unavailable` diagnostic and the call proceeds. */
function unlinkedVerdict(repo, payload, runs, slug, now, lockRetry) {
  try {
    const mode = planLinkMode(repo);
    if (mode === 'off' || deliberatelyUnlinked(repo, 'claude', payload.session_id)) return {};
    const message = planLinkMessage(repo, mode, runs.filter(r => r.status === 'open'));
    return mode === 'require' ? decision(message) : { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: message } };
  } catch (e) {
    diagnose(repo, slug, 'plan-link-unavailable', payload, String(e.message), now, { lockRetry });
    return {};
  }
}
const decision = reason => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });
const modeOf = (repo) => { try { return planLinkMode(repo); } catch { return null; } };
/** A directory as the file system names it: its real path when it exists, else the normalised path. */
const dirId = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };
/** Whether a file of that name is in the folder: true, false, or the error code when the file system cannot say. */
const present = (dir, name) => { try { lstatSync(join(dir, name)); return true; } catch (e) { return e.code === 'ENOENT' ? false : e.code ?? 'unreadable'; } };
const agyShape = (dir) => `start agy as: umask 077; agy --print "$(cat brief.md)" --model <id> --output-format json > ${join(resolve(dir), '<16 to 64 random hex characters>.json')}`;
const clashText = (name) => `agy output ${name} is taken: an earlier launch reserved it or the file exists. Pick a new random name (16 to 64 hex characters).`;
const inFolder = (out, dir) => dirId(dirname(out)) === dirId(dir);
/** A known clash, for a trackable agy launch into the agy folder: a name an earlier launch reserved (active or retracted) or a file
 * that exists; or a folder inside a git work tree. Checked before anything that could allow the call, for bound and unbound
 * sessions in every planLink mode. A name the file system cannot check is no clash: the output rule finds it. */
function agyClash(repo, launch, dir) {
  if (!launch?.trackable || !inFolder(launch.out, dir)) return null;
  if (agyDirProblem(dir) === IN_WORK_TREE) return `agy output folder ${resolve(dir)} is inside a git work tree: set DELIVERY_AGY_DIR to a folder outside every repo.`;
  const name = basename(launch.out);
  if (present(dir, name) === true) return clashText(name);
  return reserved(repo, name) ? clashText(name) : null;
}
const retryText = (name, why) => `agy output ${name} could not be reserved: ${why}. Run the command again.`;
/** Whether an earlier launch reserved the name; a ledger that cannot be read leaves the name unreservable: the call is refused. */
function reserved(repo, name) {
  try { return reservedAgyNames(repo).has(name); } catch (e) { if (e?.code === 'LOCK-BUSY') throw e; const x = new Error(String(e.message)); x.unreservable = retryText(name, 'the delivery ledger could not be read'); throw x; }
}
/** The agy output rule: `{ name }` (a proven JSON output into an opaque file name in the agy folder, the import target), `{ breach }`
 * or `{ unknown }` (a field the parser cannot read, or a folder or file the file system cannot check). */
function agyOutputCheck(l, dir) {
  if (!l.trackable) return { breach: 'not the one agy launch shape the hook can track' };
  if (!l.outputJson) return { breach: 'no --output-format json' };
  const out = l.out;
  if (!inFolder(out, dir)) return { breach: 'the output file must be in the agy output folder' };
  if (!AGY_NAME.test(basename(out))) return { breach: 'the output file name must be 16 to 64 random hex characters and .json' };
  let problem; try { problem = agyDirProblem(dir, { create: true }); } catch (e) { problem = `folder unusable (${e.code ?? e.message})`; }
  return problem === IN_WORK_TREE ? { breach: problem, always: true } : problem ? { unknown: problem } : { name: basename(out) };
}
const denies = (r) => r?.hookSpecificOutput?.permissionDecision === 'deny';
/** An agy launch in a bound session. A proven breach of the output rule: `require` refuses, `warn` adds one line of context, `off`
 * nothing; an unknown field or a failed check is one `agy-output-unchecked` diagnostic. Then, under one hold of the ledger lock:
 * the name is checked again, the task's pre-dispatch budget check runs under the launch id, a subagent's own in-run check runs
 * (`after`), and only when all of them allow the call is the launch recorded: that record reserves the name. A launch without a
 * verified name is recorded with `out: null` (untracked). A name that cannot be reserved because the lock stays busy is refused:
 * run the command again. */
function agyLaunch(repo, payload, run, launch, { dir, now, lockRetry, inputs, slug, after }) {
  const command = payload.tool_input.command, mode = modeOf(repo), check = agyOutputCheck(launch, dir);
  if (check.breach && (mode === 'require' || check.always)) return decision(`agy output: ${check.breach}; ${agyShape(dir)}`);
  if (check.unknown || (check.breach && mode === null)) diagnose(repo, slug(), 'agy-output-unchecked', payload, check.unknown ?? check.breach, now);
  const warn = check.breach && mode === 'warn' ? { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: `agy output: ${check.breach}, so this run is not counted; ${agyShape(dir)}` } } : {};
  const match = resolveRefs(run, { description: command, firstUserText: '' });
  const task = match.items.length === 1 && match.items[0].level === 'task' ? match.items[0] : null, id = `agy-launch:${payload.session_id}:${payload.tool_use_id}`;
  const prompt = launch.prompt, stage = prompt && prompt !== '-' && !prompt.includes('$') ? classifyStage(prompt) : 'unknown';
  const hold = () => withLock(repo, () => {
    let name = check.name ?? null;
    if (name) {
      const there = present(dir, name);
      if (there === true) return decision(clashText(name));
      if (reserved(repo, name)) return decision(clashText(name));
      if (there) { diagnose(repo, slug(), 'agy-output-unchecked', payload, `output file unreadable (${there})`, now); name = null; }
    }
    // Each budget check fails open, on record, when its evidence cannot be read, without skipping the other; the name is still
    // reserved before the call is allowed.
    const failOpen = (check) => { try { return check(); } catch (e) { if (e?.code === 'LOCK-BUSY') throw e; diagnose(repo, slug(), 'budget-check-unavailable', payload, String(e.message), now, { lockRetry }); return {}; } };
    const pre = failOpen(() => {
      if (!budgetedItem(task)) return {};
      const cost = taskCosts(repo, { resolved: inputs().resolved }).tasks.get(taskKey(run.run, task.item_id))?.cost_usd ?? 0;
      if (!Number.isFinite(cost) || cost < 0) throw new Error('invalid task cost');
      const result = recordBudget(repo, { run, item: task, cost, dispatchKey: id, source: 'pre-dispatch', profile: inputs().profile, session: payload.session_id, agentId: payload.agent_id, now });
      return result.stopped ? decision(result.reason) : {};
    });
    if (denies(pre)) return pre;
    if (after) { const r = failOpen(after); if (denies(r)) return r; }
    recordLaunch(repo, { cli: 'agy', run, item: task ?? run.items.find((i) => i.level === 'campaign') ?? null, session: payload.session_id, toolUseId: payload.tool_use_id, agentId: payload.agent_id ?? null,
      cwd: launchCwd(payload, launch), stage, model: agyModel(launch.model), out: name, now });
    return warn;
  });
  // A parallel launch holds the lock through its budget check: wait up to 2 s.
  try { return retryBusy(hold, { tries: 50, ...lockRetry }); } catch (e) {
    if (e?.unreservable) return decision(e.unreservable);
    if (e?.code === 'LOCK-BUSY' && check.name) return decision(retryText(check.name, 'the delivery ledger stayed busy'));
    throw e;
  }
}
/** The verdict; then an allowed Agent call's stated effort is kept for the stop hook (a denied call starts no run). */
export function handleBudget(payload, options = {}) {
  const result = budgetVerdict(payload, options);
  if (result.hookSpecificOutput?.permissionDecision !== 'deny' && payload?.tool_input?.effort != null && concernsBudget(payload)) {
    try { noteEffort(options.repo ?? ownerRepo(payload, process.env), payload); } catch { /* the run is recorded without its effort */ }
  }
  return result;
}
function budgetVerdict(payload, { repo, now = Date.now(), lockRetry, agyDir } = {}) {
  // This guard precedes owner resolution, filesystem reads and user lookup.
  const dir = agyDir ?? agyFolder(process.env);
  if (!concernsBudget(payload, dir)) return {};
  // Only a trackable launch may name the agy output folder, in every mode, bound or not: no other command can touch a reserved file.
  const launches = launchesOf(payload), launch = launches.length === 1 ? launches[0] : null;
  if (!launch?.trackable && namesFolder(payload, dir)) return decision(GUARD_TEXT);
  let slug;
  try {
    repo ??= ownerRepo(payload, process.env);
    let clash; try { clash = agyClash(repo, launch, dir); } catch (e) { if (!e?.unreservable) throw e; clash = e.unreservable; }
    if (clash) return decision(clash);
    const runs = budgetRuns(repo);
    if (!runs.some(r => r.status === 'open')) return {};
    // Who the user is costs two git processes. Only binding by branch and a diagnostic need it.
    const run = sessionRun(repo, 'claude', payload.session_id) ?? bindByBranch(repo, payload, now, slug = whoAmI(repo).slug);
    // Only a top-level call is checked: a subagent's own calls inherit its session's binding.
    if (!run) return payload.agent_id ? {} : unlinkedVerdict(repo, payload, runs, slug, now, lockRetry);
    // The events ledger, the profile and the prices are read only for a call that is budgeted: every return above and
    // every "not budgeted" return below costs no ledger read. A budgeted call still fails open, on record, when one of
    // them cannot be read.
    let loaded; const inputs = () => loaded ??= budgetInputs(repo, { runs });
    let item, dispatchKey, cost, state = null, cache = null;
    // A rename replaces the cache whole, so a reader never finds it half written and two writers cannot interleave
    // (parallel tool calls of one subagent run this hook at the same time).
    const writeCache = (value) => { const tmp = `${cache}.${process.pid}.tmp`; try { writeFileSync(tmp, JSON.stringify(value)); renameSync(tmp, cache); } catch (e) { rmSync(tmp, { force: true }); throw e; } };
    // A subagent's own call (and an Agent/Task dispatch): the in-run or pre-dispatch check.
    const inRun = () => {
      // The plan as it is now. An "unbudgeted" verdict holds only for this exact plan and the exact text of the dispatch
      // metadata it was made from: a re-cut, a new estimate, a refreshed roster, or metadata that gains a description
      // changes a mark and the subagent is evaluated again. The subagent's first message is not marked: a transcript is
      // only ever appended to.
      const planMark = sha256(JSON.stringify(run));
      if (payload.agent_id) {
        dispatchKey = `claude:${payload.session_id}:${payload.agent_id}`;
        cache = join(deliveryDir(repo), `.pending-budget-${sha256(dispatchKey)}.json`);
        // A cache that does not parse (cut short by a crash, or written by a version that rewrote it in place) counts as
        // absent: the dispatch is evaluated again from the ledger and its live usage, so a stop is enforced again.
        try { state = JSON.parse(readFileSync(cache, 'utf8')); } catch (e) { if (e.code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e; }
        if (state?.unbudgeted) {
          let holds = false;
          try { holds = state.v === 1 && state.dispatchKey === dispatchKey && state.run === run.run && state.plan === planMark && state.meta === sha256(readFileSync(state.metaPath, 'utf8')); } catch { /* metadata gone: evaluate again */ }
          if (holds) return {};
          state = null;
        }
        const child = findChildTranscript(payload);
        if (!child) throw new Error('child transcript unavailable');
        if (!state) {
          const metaText = readFileSync(child.metaPath, 'utf8'), metaMark = sha256(metaText);
          // Remembers that this subagent is not budgeted, so its later calls stop at the check above. Kept only once the
          // evidence is complete; a failed write is harmless, the next call evaluates again.
          const unbudgeted = (complete = true) => { if (complete) try { writeCache({ v: 1, dispatchKey, run: run.run, plan: planMark, metaPath: child.metaPath, meta: metaMark, unbudgeted: true }); } catch { /* evaluated again next call */ } return {}; };
          const meta = JSON.parse(metaText);
          if (typeof meta.toolUseId !== 'string' || !meta.toolUseId) throw new Error('dispatch metadata toolUseId unavailable');
          const role = meta.agentType ?? payload.agent_type;
          if (role && !rosterOf(run).has(role)) return unbudgeted();
          const live = incrementalUsage(child.path);
          const match = resolveRefs(run, { description: meta.description ?? '', firstUserText: live.cursor.firstUserText, role });
          item = match.items.length === 1 && match.how !== 'role' ? match.items[0] : null;
          // Without its first message the subagent may still name a task on a later call.
          if (!budgetedItem(item)) return unbudgeted(Boolean(live.cursor.firstUserText));
          state = { v: 1, dispatchKey, toolUseId: meta.toolUseId, run: run.run, item_id: item.item_id, computed_at: nowIso(now),
            prior: priorTaskCost(taskCosts(repo, { resolved: inputs().resolved }), run, item, dispatchKey), cursor: live.cursor, stopped: false };
          cost = liveTaskCost(state.prior, live.usage, inputs().prices);
        } else {
          if (state.v !== 1 || state.dispatchKey !== dispatchKey || state.run !== run.run) throw new Error('invalid budget cache');
          item = run.items.find(i => i.item_id === canonicalBudgetItem(run, state.item_id));
          if (!budgetedItem(item)) return {};
          const live = incrementalUsage(child.path, state.cursor); state.cursor = live.cursor;
          cost = liveTaskCost(state.prior, live.usage, inputs().prices);
        }
      } else {
        const input = payload.tool_input ?? {}, role = input.subagent_type;
        if (role && !rosterOf(run).has(role)) return {};
        const match = resolveRefs(run, { description: input.description ?? '', firstUserText: input.prompt ?? '', role });
        item = match.items.length === 1 && match.how !== 'role' ? match.items[0] : null;
        if (!budgetedItem(item)) return {};
        dispatchKey = `claude:${payload.session_id}:${payload.tool_use_id ?? 'pre-dispatch'}`;
        cost = taskCosts(repo, { resolved: inputs().resolved }).tasks.get(taskKey(run.run, item.item_id))?.cost_usd ?? 0;
      }
      if (!Number.isFinite(cost) || cost < 0) throw new Error('invalid task cost');
      const result = recordBudget(repo, { run, item, cost, dispatchKey, source: state ? 'in-run' : 'pre-dispatch', profile: inputs().profile, session: payload.session_id, agentId: payload.agent_id, now });
      if (state) {
        state.stopped ||= result.stopped; state.reason ??= result.stopped ? result.reason : null;
        writeCache(state);
      }
      if (result.stopped || state?.stopped) return decision(state?.reason ?? result.reason);
      if (state && ['Agent', 'Task'].includes(payload.tool_name)) return budgetVerdict({ ...payload, agent_id: null, agent_type: null }, { repo, now });
      return {};
    };
    // A Codex launch in a bound session is recorded before the run, on the single task its command names (with or without a USD
    // range), else on the plan's campaign item; then a task with a USD range gets the pre-dispatch check. A subagent's launch goes
    // on to its own in-run check. The launch is written once, at this call: a busy lock is retried before it is lost.
    if (launches.length > 1) {
      diagnose(repo, slug ??= whoAmI(repo).slug, 'builder-launch-ambiguous', payload, `${launches.length} builder launches in one command; none recorded`, now);
      if (modeOf(repo) === 'require') return decision('start one builder per command: this command starts several (Codex or agy), and none can be tracked.');
      if (!payload.agent_id) return {};
    } else if (launch?.cli === 'agy') {
      return agyLaunch(repo, payload, run, launch, { dir, now, lockRetry, inputs, slug: () => slug ??= whoAmI(repo).slug, after: payload.agent_id ? inRun : null });
    } else if (launch?.cli === 'codex') {
      const match = resolveRefs(run, { description: payload.tool_input.command, firstUserText: '' });
      const task = match.items.length === 1 && match.items[0].level === 'task' ? match.items[0] : null;
      const { id } = retryBusy(() => recordLaunch(repo, { run, item: task ?? run.items.find((i) => i.level === 'campaign') ?? null, session: payload.session_id, toolUseId: payload.tool_use_id, agentId: payload.agent_id ?? null, cwd: launchCwd(payload, launch), stage: launchStage(payload.tool_input.command), now }), lockRetry);
      if (budgetedItem(task)) {
        const launchCost = taskCosts(repo, { resolved: inputs().resolved }).tasks.get(taskKey(run.run, task.item_id))?.cost_usd ?? 0;
        if (!Number.isFinite(launchCost) || launchCost < 0) throw new Error('invalid task cost');
        const result = retryBusy(() => recordBudget(repo, { run, item: task, cost: launchCost, dispatchKey: id, source: 'pre-dispatch', profile: inputs().profile, session: payload.session_id, agentId: payload.agent_id, now }), lockRetry);
        if (result.stopped) return decision(result.reason);
      }
      if (!payload.agent_id) return {};
    }
    return inRun();
  } catch (e) {
    try { repo ??= ownerRepo(payload, process.env); slug ??= whoAmI(repo).slug; diagnose(repo, slug, 'budget-check-unavailable', payload, String(e.message), now, { lockRetry }); } catch { /* diagnostics are best effort */ }
    return {};
  }
}
/** The dispatch hook's `readStdinBounded`, repeated here: importing it would load the engine before the guard. */
function readStdinBounded(ms = 2000, max = 65536) {
  return new Promise((done) => {
    let buf = '', finished = false; const finish = () => { if (!finished) { finished = true; clearTimeout(timer); done(buf); } }; const timer = setTimeout(finish, ms);
    try { process.stdin.setEncoding('utf8'); process.stdin.on('data', (d) => { buf += d; if (buf.length > max) { buf = buf.slice(0, max); finish(); return; } try { JSON.parse(buf); finish(); } catch { /* incomplete */ } }); process.stdin.on('end', finish); process.stdin.on('error', finish); } catch { finish(); }
  });
}
async function main() {
  try {
    const payload = JSON.parse(await readStdinBounded());
    if (!concernsBudget(payload, agyFolder(process.env))) return;
    await loadEngine();
    const result = handleBudget(payload); if (result.hookSpecificOutput) process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch { /* malformed payload or an engine that cannot load: no decision */ }
}
const isEntry = Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) main().then(() => process.exit(0), () => process.exit(0));
else await loadEngine();
