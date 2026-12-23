#!/usr/bin/env node
// Synchronous Claude PreToolUse: pre-dispatch and subagent tool calls. No decision on any unavailable input.
import { readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// The hook is wired with matcher `*`: it starts for every tool call of every session. Only an Agent/Task dispatch, a Codex
// launch through Bash and a subagent's own calls can concern a budget, so the engine (the dispatch hook and scripts/lib) is
// loaded after that is known.
// Run as the hook, the entry reads the payload first and loads the engine only for such a call. Imported as a module, the
// engine is loaded at once, so `handleBudget` is ready and synchronous for its caller.
let bindByBranch, diagnose, findChildTranscript, resolveRefs, sessionRun, rosterOf, budgetedItem, budgetInputs, budgetRuns, canonicalBudgetItem, recordBudget,
  deliveryDir, ownerRepo, retryBusy, sha256, whoAmI, nowIso, taskCosts, taskKey, liveTaskCost, priorTaskCost, incrementalUsage, recordLaunch, planLinkMode, deliberatelyUnlinked, planLinkMessage,
  agentText, noticeAgent, noticeFailed, noticesOn, noticeTask, runningUsage, sessionText, takeNotices;
async function loadEngine() {
  ({ bindByBranch, diagnose, findChildTranscript, noticeFailed, resolveRefs, sessionRun, rosterOf } = await import('./dispatch-hook.mjs'));
  ({ budgetedItem, budgetInputs, budgetRuns, canonicalBudgetItem, recordBudget } = await import('../scripts/lib/budget.mjs'));
  ({ deliveryDir, ownerRepo, retryBusy, sha256, whoAmI, nowIso } = await import('../scripts/lib/paths.mjs'));
  ({ taskCosts, taskKey, liveTaskCost, priorTaskCost } = await import('../scripts/lib/task-costs.mjs'));
  ({ incrementalUsage } = await import('../scripts/lib/transcript-usage.mjs'));
  ({ recordLaunch } = await import('../scripts/lib/codex-import.mjs'));
  ({ planLinkMode, deliberatelyUnlinked, planLinkMessage } = await import('../scripts/lib/plan-link.mjs'));
  ({ agentText, noticeAgent, noticesOn, noticeTask, runningUsage, sessionText } = await import('../scripts/lib/step-notices.mjs'));
  ({ takeNotices } = await import('../scripts/lib/notices.mjs'));
}
/** A Codex launch: a simple command `codex exec` (after any `NAME=value` words), found by splitting the command at `;`, `&&`,
 * `||`, `|`, newlines and parentheses, with quoted text and heredoc bodies left out. Its folders, from the command text alone:
 * each `cd` before it that is still in effect (not in a pipeline or a closed subshell), then its own `-C`/`--cd`; `$NAME` comes from the
 * command's `NAME=value` words, and a folder that starts with `$PWD` is kept for `launchCwd`. Any other `$` leaves it unknown (null). */
const ASSIGN = /(?:^|[\s;&|(])([A-Za-z_]\w*)=("[^"]*"|'[^']*'|[^\s;&|)]+)/g, PWD = /^\$(?:\{PWD\}|PWD)(?=\/|$)/;
const blank = (s) => s.replace(/"[^"]*"|'[^']*'/g, (q) => '_'.repeat(q.length));
const unquote = (w) => (/^(["']).*\1$/s.test(w) ? w.slice(1, -1) : w);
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
function codexLaunch(command) {
  const text = withoutHeredocs(command), flat = blank(text), vars = {};
  for (const [, k, v] of text.matchAll(ASSIGN)) vars[k] = unquote(v);
  const fold = (w) => { let d = unquote(w).replace(/\$\{(\w+)\}|\$(\w+)/g, (x, a, b) => vars[a ?? b] ?? x); if (d === '~' || d.startsWith('~/')) d = join(homedir(), d.slice(1)); return d.replace(PWD, '').includes('$') ? null : d; };
  const scopes = [[]], SEP = /\n|;|&&|\|\||\||\(|\)/g;
  for (let from = 0, prev = null; ;) {
    const sep = SEP.exec(flat), words = text.slice(from, sep ? sep.index : text.length).match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
    let i = 0; while (i < words.length && /^[A-Za-z_]\w*=/.test(words[i])) i++;
    const piped = prev === '|' || sep?.[0] === '|';
    if (words[i] === 'cd' && words[i + 1]) { if (!piped) scopes.at(-1).push(fold(words[i + 1])); }
    else if (words[i] === 'codex' && words[i + 1] === 'exec') {
      const dirs = scopes.flat();
      for (let j = i + 2; j < words.length; j++) {
        if ((words[j] === '-C' || words[j] === '--cd') && words[j + 1]) dirs.push(fold(words[++j]));
        else if (words[j].startsWith('--cd=')) dirs.push(fold(words[j].slice(5)));
      }
      return { dirs };
    }
    if (!sep) return null;
    if (sep[0] === '(') scopes.push([]); else if (sep[0] === ')' && scopes.length > 1) scopes.pop();
    from = sep.index + sep[0].length; if (words.length || sep[0] !== '\n') prev = sep[0];
  }
}
const isCodexLaunch = (payload) => payload?.tool_name === 'Bash' && typeof payload.tool_input?.command === 'string' && codexLaunch(payload.tool_input.command) !== null;
/** The folder a launch runs in: Claude's cwd, then each folder the command names, in order (`$PWD` is the folder reached so far);
 * null where one is unknown. */
function launchCwd(payload) {
  let at = typeof payload.cwd === 'string' ? payload.cwd : null;
  for (let d of codexLaunch(payload.tool_input.command).dirs) {
    if (d !== null && PWD.test(d)) d = `.${d.replace(PWD, '')}`;
    at = d === null ? null : isAbsolute(d) ? d : at == null ? null : resolve(at, d);
  }
  return at;
}
export { codexLaunch, launchCwd };
/** The fast guard, from the payload alone: an Agent/Task dispatch, a Codex launch or a subagent's call, on Claude, with a session. A
 * subagent's SubagentHandback is exempt: it ends the run and is the only way its report reaches the caller, so refusing
 * it after a stop loses the report and makes the caller retry, which costs more than the stop saved. */
const concernsBudget = (payload) => Boolean((payload?.agent_id || ['Agent', 'Task'].includes(payload?.tool_name) || isCodexLaunch(payload)) && payload?.tool_name !== 'SubagentHandback' && (!payload.host || payload.host === 'claude') && payload.session_id);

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
/** `onTask`: called with the planned task an allowed or refused call was checked against, and its cost; `onFailure`: the check could not be made. */
export function handleBudget(payload, { repo, now = Date.now(), lockRetry, onTask = () => {}, onFailure = () => {} } = {}) {
  // This guard precedes owner resolution, filesystem reads and user lookup.
  if (!concernsBudget(payload)) return {};
  let slug;
  try {
    repo ??= ownerRepo(payload, process.env);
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
    // A Codex launch in a bound session is recorded before the run, on the single task its command names (with or without a USD
    // range), else on the plan's campaign item; then a task with a USD range gets the pre-dispatch check. A subagent's launch goes
    // on to its own in-run check. The launch is written once, at this call: a busy lock is retried before it is lost.
    if (isCodexLaunch(payload)) {
      const match = resolveRefs(run, { description: payload.tool_input.command, firstUserText: '' });
      const task = match.items.length === 1 && match.items[0].level === 'task' ? match.items[0] : null;
      const { id } = retryBusy(() => recordLaunch(repo, { run, item: task ?? run.items.find((i) => i.level === 'campaign') ?? null, session: payload.session_id, toolUseId: payload.tool_use_id, agentId: payload.agent_id ?? null, cwd: launchCwd(payload), now }), lockRetry);
      if (budgetedItem(task)) {
        const launchCost = taskCosts(repo, { resolved: inputs().resolved }).tasks.get(taskKey(run.run, task.item_id))?.cost_usd ?? 0;
        if (!Number.isFinite(launchCost) || launchCost < 0) throw new Error('invalid task cost');
        const result = retryBusy(() => recordBudget(repo, { run, item: task, cost: launchCost, dispatchKey: id, source: 'pre-dispatch', profile: inputs().profile, session: payload.session_id, agentId: payload.agent_id, now }), lockRetry);
        if (result.stopped) return decision(result.reason);
        if (!payload.agent_id) onTask({ run, item: task, cost: launchCost, profile: inputs().profile });
      }
      if (!payload.agent_id) return {};
    }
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
    onTask({ run, item, cost, profile: inputs().profile });
    if (state && ['Agent', 'Task'].includes(payload.tool_name)) return handleBudget({ ...payload, agent_id: null, agent_type: null }, { repo, now });
    return {};
  } catch (e) {
    onFailure();
    try { repo ??= ownerRepo(payload, process.env); slug ??= whoAmI(repo).slug; diagnose(repo, slug, 'budget-check-unavailable', payload, String(e.message), now, { lockRetry }); } catch { /* diagnostics are best effort */ }
    return {};
  }
}
/** What an allowed call has to say about cost, or null. An agent hears once that it, or its task, passed the limit; the main session
 * hears at a launch of its own what its agents and turns passed. `task`: the planned task the call was checked against. */
function costMessage(repo, payload, { task, failed, now }) {
  const session = payload.session_id, agent = payload.agent_id;
  if (!agent) {
    if (task) noticeTask(repo, { task, session, now });
    const told = takeNotices(repo, session, 'session');
    return told.length ? sessionText(told) : null;
  }
  // After a failed check it is not known whether a task's range applies; the agent's stop looks again.
  const child = failed ? null : findChildTranscript(payload); if (!child) return null;
  const made = noticeAgent(repo, { task, session, agent, role: payload.agent_type ?? null, usage: () => runningUsage(repo, { session, agent, path: child.path }), now });
  return made && agentText(made);
}
/** The call's decision, then its cost message. A refusal is returned at once, and trouble with the message leaves the decision as it is. */
export function handlePreToolUse(payload, options = {}) {
  if (!concernsBudget(payload)) return {};
  let task = null, failed = false;
  const now = options.now ?? Date.now(), result = handleBudget(payload, { ...options, now, onTask: (x) => { task = x; }, onFailure: () => { failed = true; } });
  if (result.hookSpecificOutput?.permissionDecision === 'deny') return result;
  let repo = options.repo;
  try {
    repo ??= ownerRepo(payload, process.env);
    const text = noticesOn(repo) ? costMessage(repo, payload, { task, failed, now }) : null;
    if (!text) return result;
    const linkMessage = result.hookSpecificOutput?.additionalContext;
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: [linkMessage, text].filter(Boolean).join('\n\n') } };
  } catch (e) { noticeFailed(repo, payload, e, now); return result; }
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
    if (!concernsBudget(payload)) return;
    await loadEngine();
    const result = handlePreToolUse(payload); if (result.hookSpecificOutput) process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch { /* malformed payload or an engine that cannot load: no decision */ }
}
const isEntry = Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) main().then(() => process.exit(0), () => process.exit(0));
else await loadEngine();
