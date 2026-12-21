#!/usr/bin/env node
// STDLIB ONLY. Claude SubagentStop → dispatched / dispatch_ended (+ rework_observed) observations (spec §6.6).
// Claude Stop (--session-stop) → the main session's delta snapshot (main-session.mjs).
// Never prints to stdout, always exits 0. Admission: open run, session→run association, role in the run's roster snapshot.
import { realpathSync, rmSync, appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, openSync, fstatSync, readSync, closeSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deliveryDir, nowIso, retryBusy, sha256, whoAmI, ownerRepo, resolveOwnerRepo, withLock } from '../scripts/lib/paths.mjs';
import { associate, wordHit } from '../scripts/lib/associate.mjs';
import { writeBinding } from '../scripts/lib/history.mjs';
import { appendObservation, makeObservation } from '../scripts/lib/events.mjs';
import { costOf, loadPricesChecked } from '../scripts/lib/cost.mjs';
import { listRuns, sessionRun } from '../scripts/lib/plan.mjs';
import { git } from '../scripts/lib/git.mjs';
import { validRoster } from '../scripts/lib/roster.mjs';
import { effortOf, ingestDispatch, snapshotFromTranscript } from '../scripts/lib/dispatches.mjs';

import { budgetedItem, budgetInputs, recordBudget } from '../scripts/lib/budget.mjs';
import { taskCosts, taskKey } from '../scripts/lib/task-costs.mjs';
import { usageRecord } from '../scripts/lib/transcript-usage.mjs';
import { recordMainSession } from '../scripts/lib/main-session.mjs';

export const SUPPORTED_SHAPES = ['claude-projects-subagents-v1'];
const STAGE = [[/\b(fix round|address review)\b/i, 'fix'], [/\b(mini-gate|hardening gate|gate)\b/i, 'gate'], [/\bmerge\b/i, 'merge'], [/\breview\w*/i, 'review'], [/\b(implement\w*|build)\b/i, 'build']];
// Spike finding S2: over a full first message every stage word tends to appear ("implement …; do not
// merge; request review"), so list order picked `merge` for an implementation dispatch and the task
// never got a measured start. The earliest match in the text wins instead — what the message is
// about comes first; caveats come later.
export function classifyStage(text) {
  let best = null;
  for (const [re, s] of STAGE) { const m = re.exec(text ?? ''); if (m && (best === null || m.index < best.index)) best = { index: m.index, s }; }
  return best ? best.s : 'other';
}

export function readStdinBounded(ms = 2000, max = 65536) {
  return new Promise((done) => {
    let buf = '', finished = false; const finish = () => { if (!finished) { finished = true; clearTimeout(timer); done(buf); } }; const timer = setTimeout(finish, ms);
    try { process.stdin.setEncoding('utf8'); process.stdin.on('data', (d) => { buf += d; if (buf.length > max) { buf = buf.slice(0, max); finish(); return; } try { JSON.parse(buf); finish(); } catch { /* incomplete */ } }); process.stdin.on('end', finish); process.stdin.on('error', finish); } catch { finish(); }
  });
}

export { ownerRepo } from '../scripts/lib/paths.mjs';
export { sessionRun } from '../scripts/lib/plan.mjs';
export const rosterOf = (run) => new Set(validRoster(run.roster) ? run.roster.agents : []);

export function findChildTranscript(payload) {
  const { session_id: sid, agent_id: aid } = payload; if (!sid || !aid) return null;
  const okName = (p) => [`${aid}.jsonl`, `agent-${aid}.jsonl`].includes(basename(p));
  const cands = [];
  if (payload.agent_transcript_path && okName(payload.agent_transcript_path) && payload.agent_transcript_path.split('/').includes(sid)) cands.push(payload.agent_transcript_path);
  if (payload.transcript_path) { const base = join(dirname(payload.transcript_path), sid, 'subagents'); cands.push(join(base, `${aid}.jsonl`), join(base, `agent-${aid}.jsonl`)); }
  for (const p of cands) if (existsSync(p)) return { path: p, metaPath: p.replace(/\.jsonl$/, '.meta.json'), shape: SUPPORTED_SHAPES[0] };
  return null;
}
const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => (typeof x === 'string' ? x : x?.text ?? '')).join('\n') : '');

// F13: "at least one non-user record after a user record" is not completion evidence — a progress row
// (e.g. a mid-run tool_use with no text) or a truncated trailing write satisfies that test while proving
// nothing about whether the subagent actually finished. Completion evidence is narrower: an `assistant`
// record carrying a real text block or a `stop_reason`, or a record whose `type` is in a small allowlist
// of host-emitted terminal record kinds (`result`). Anything else — including a record that fails to
// parse at all (a torn trailing write) — contributes no evidence and is silently skipped.
const hasTextBlock = (content) => (typeof content === 'string' ? content.trim().length > 0
  : Array.isArray(content) ? content.some((c) => c && c.type === 'text' && typeof c.text === 'string' && c.text.trim().length > 0) : false);
const COMPLETION_TYPES = new Set(['result']);
function isCompletionEvidence(r) {
  if (r.type === 'assistant') return hasTextBlock(r.message?.content) || r.stop_reason != null || r.message?.stop_reason != null;
  return COMPLETION_TYPES.has(r.type);
}

/** `hasActivity` (F13, beyond the brief's documented `{firstTs, lastTs, firstUserText, records,
 * complete}` shape): true iff the transcript contains at least one non-user record after the first
 * user record, *regardless* of whether that record is completion evidence. This is what tells the
 * caller apart a transcript that is merely "the host's own dispatch payload, nothing else happened
 * yet" (no activity — the child transcript proves nothing, so `handleStop` emits nothing at all) from
 * one that shows real work in flight but no proof it finished (some activity — `dispatched` is
 * emitted, `dispatch_ended` withheld, diagnostic `incomplete-transcript`). */
// Resumed agents (seen in production): an orchestrator that messages a running subagent with its next task leaves one
// transcript whose first user record names only the first task. `followUps` are the later messages from the orchestrator —
// `origin.kind: 'coordinator'` (flagged isMeta by the host), or any other non-meta user text; host notifications, skill preloads
// and compaction summaries are not — so the caller can see the agent crossing into another task.
// `stats` is the per-agent context profile: API turns (deduplicated by message id), turns above 500k context, the peak, and
// compactions — what the fresh-dispatch rule is measured by.
export const CONTEXT_HEAVY = 500_000;
const NOT_AUTHORED = [/^<command-/, /^\[SYSTEM NOTIFICATION/, /^<task-notification>/];
const isFollowUp = (r, text) => (r.origin?.kind === 'coordinator' && text.trim().length > 0) || !r.isMeta && !r.isCompactSummary && !r.isVisibleInTranscriptOnly && text.trim() && !NOT_AUTHORED.some((re) => re.test(text.trimStart()));
const contextOf = (u) => (u ? (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) : 0);
export function parseTranscript(path) {
  const out = { firstTs: null, lastTs: null, firstUserText: '', records: 0, complete: false, hasActivity: false, followUps: [], stats: { turns: 0, turns_over_500k: 0, max_context: 0, compactions: 0 }, usage: {}, messages: {}, anon: { records: 0, usage: {} }, last_uuid: null, torn: false, branch: null, lastRecordAt: null };
  let text; try { text = readFileSync(path, 'utf8'); } catch { return out; }
  const lines = text.split('\n');
  // F13 (review round): a torn/truncated FINAL line means the write is mid-flight, and the
  // transcript as a whole is not trustworthy yet — even when an earlier, well-formed record already
  // looks like completion evidence. Find the last *non-blank* line and check it parses on its own,
  // independent of the main pass below (which silently skips unparseable lines wherever they occur).
  let lastNonBlank = -1;
  for (let i = lines.length - 1; i >= 0; i--) { if (lines[i].trim()) { lastNonBlank = i; break; } }
  let tornTail = false;
  if (lastNonBlank >= 0) { try { JSON.parse(lines[lastNonBlank]); } catch { tornTail = true; } }
  let sawUser = false, lastRecord = null, lastRecordTs = null; const seen = new Set(), msgUsage = new Map();
  for (const line of lines) {
    if (!line.trim()) continue;
    let r; try { r = JSON.parse(line); } catch { continue; } // malformed/torn lines contribute no evidence to lastRecord
    if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
    if (out.records === 0) out.branch = typeof r.gitBranch === 'string' ? r.gitBranch : null;
    out.records++;
    out.last_uuid = typeof r.uuid === 'string' ? r.uuid : null;
    out.lastRecordAt = r.timestamp && Number.isFinite(Date.parse(r.timestamp)) ? new Date(r.timestamp).toISOString() : null;
    const t = r.timestamp ? Date.parse(r.timestamp) : NaN;
    if (!Number.isNaN(t)) { const iso = new Date(t).toISOString(); if (!out.firstTs || iso < out.firstTs) out.firstTs = iso; lastRecord = r; lastRecordTs = iso; }
    if (r.type === 'user') sawUser = true; else if (sawUser) out.hasActivity = true;
    if (r.type === 'user') {
      const ut = textOf(r.message?.content);
      if (!out.firstUserText) out.firstUserText = ut;
      else if (isFollowUp(r, ut)) out.followUps.push({ at: r.timestamp ?? null, text: ut });
      if (r.isCompactSummary) out.stats.compactions++;
    } else if (r.type === 'assistant' && r.message?.usage) {
      const id = r.message.id ?? r.requestId;
      // Per-model token usage for pricing. One API message is written as several records while it streams, and its usage
      // grows (output 1 → 1,000): keep the largest value of each counter per message id, summed after the pass.
      const u = r.message.usage, m = `${r.message.model ?? 'unknown'}${u.speed === 'fast' ? '#fast' : ''}`;
      const cur = usageRecord(r).usage;
      // Stable capture identities never depend on transcript position. Keep the legacy aggregate below unchanged.
      if (id != null) {
        const previous = Object.hasOwn(out.messages, id) ? out.messages[id] : null;
        Object.defineProperty(out.messages, id, { value: { model: m, ...Object.fromEntries(Object.keys(cur).map((k) => [k, Math.max(cur[k], previous?.[k] ?? 0)])) }, enumerable: true, configurable: true, writable: true });
      } else {
        out.anon.records++;
        if (!Object.hasOwn(out.anon.usage, m)) Object.defineProperty(out.anon.usage, m, { value: { input: 0, output: 0, cache_write: 0, cache_write_1h: 0, cache_read: 0 }, enumerable: true });
        for (const k of Object.keys(cur)) out.anon.usage[m][k] += cur[k];
      }
      const key = id ?? `line-${out.records}`, prev = msgUsage.get(key);
      msgUsage.set(key, { m, u: prev ? Object.fromEntries(Object.keys(cur).map((k) => [k, Math.max(cur[k], prev.u[k])])) : cur });
      if (id && seen.has(id)) continue; if (id) seen.add(id);
      const ctx = contextOf(r.message.usage); out.stats.turns++; if (ctx > CONTEXT_HEAVY) out.stats.turns_over_500k++; if (ctx > out.stats.max_context) out.stats.max_context = ctx;
    }
  }
  // 1-hour cache writes are billed at 2× input, 5-minute writes at 1.25×: kept apart so the price is right.
  for (const { m, u } of msgUsage.values()) { const acc = (out.usage[m] ??= { input: 0, output: 0, cache_write: 0, cache_write_1h: 0, cache_read: 0 }); for (const k of Object.keys(acc)) acc[k] += u[k]; }
  // Completion requires the LAST timestamped (well-formed) record — not merely some earlier non-user
  // record — to be real completion evidence, AND the file's actual last line must itself have parsed
  // (`!tornTail`); a progress row, or a torn trailing line after real evidence, leaves `complete`
  // false even though `hasActivity` is true.
  if (!tornTail && sawUser && lastRecord && lastRecord.type !== 'user' && isCompletionEvidence(lastRecord)) { out.complete = true; out.lastTs = lastRecordTs; }
  out.torn = tornTail;
  return out;
}
// Case-insensitive (review minor b): a lowercase `task-023` in a description/message must match
// `TASK-023` the same way the branch alias comparison already lowercases both sides.
const matchLevel = (items, { description, firstUserText, branch }) => {
  const inDesc = items.filter((i) => wordHit(description, i.ref)); if (inDesc.length === 1) return { items: inDesc, how: 'description' }; if (inDesc.length > 1) return { items: [], how: 'ambiguous' };
  const inMsg = items.filter((i) => wordHit(firstUserText, i.ref)); if (inMsg.length === 1) return { items: inMsg, how: 'message' }; if (inMsg.length > 1) return { items: [], how: 'ambiguous' };
  if (branch) { const b = items.filter((i) => i.branch && i.branch.toLowerCase() === branch.toLowerCase()); if (b.length === 1) return { items: b, how: 'branch' }; }
  return { items: [], how: null };
};
// Controller ruling (review round): task-level items take precedence over mission-level items. Only
// when no task-level match is found (and the task-level result isn't itself ambiguous — that stays
// ambiguous rather than falling through to a mission-level guess) do we consider mission-level items.
//
// Role ruling (a consumer project, 2026-10-08): when the dispatched role owns tasks in the plan (`tasks[].role`), only those tasks are
// matched (except under the briefed-task ruling below) — a ref that is also an ordinary word ("qa", "review") in another role's
// prompt must not win over the role's own task. The role's only task takes the dispatch even with no textual hit; several
// unmatched → unattributed. Another role's task is reached only through a digit-bearing ref in the description.
// A role that owns no task (a tech-lead reviewing a js-dev task) keeps the plain text matching below.
// Briefed-task ruling (production case, 2026-11-13): a description that names none of the role's own tasks but exactly one other task
// by an id-like ref (it holds a digit, so it is no ordinary word) is the task the dispatch is for: "QA and land T1.11" goes to
// T1.11 although the brief also names QA's own T1.16 as a later gap. Trade-off, chosen from a replay of two projects' ledgers
// (2026-11-14: 16 of 17 moved dispatches were QA of a build task): a role's own task that is itself about the named task
// ("TASK-024: review TASK-023") loses a "Review TASK-023" dispatch to TASK-023.
const idLike = (ref) => /\d/.test(String(ref));
export function resolveRefs(run, opts) {
  const candidates = run.items.filter((i) => i.level !== 'campaign' && !i.cancelled);
  const owned = opts.role ? candidates.filter((i) => i.level === 'task' && i.role === opts.role) : [];
  if (owned.length && !owned.some((i) => wordHit(opts.description, i.ref))) {
    const named = candidates.filter((i) => i.level === 'task' && i.role !== opts.role && idLike(i.ref) && wordHit(opts.description, i.ref));
    if (named.length === 1) return { items: named, how: 'description' };
  }
  if (owned.length) {
    const r = matchLevel(owned, opts);
    return r.items.length || r.how === 'ambiguous' || owned.length > 1 ? r : { items: owned, how: 'role' };
  }
  const taskResult = matchLevel(candidates.filter((i) => i.level === 'task'), opts);
  if (taskResult.items.length || taskResult.how === 'ambiguous') return taskResult;
  return matchLevel(candidates.filter((i) => i.level === 'mission'), opts);
}
/** Tasks a resumed agent was sent after its first brief: those whose ref is named in its follow-up messages and that are not
 * the item(s) it is attributed to. A role that owns tasks is only checked against its own (the resolveRefs role ruling), unless
 * the briefed-task ruling credited it with another role's task: then other roles' tasks with an id-like ref count too, so a QA
 * agent credited with T1.11 and later sent "QA T1.12" is flagged. Its later work stays on the first item — the hook cannot split
 * one transcript — so this flags it rather than re-attributing. */
export function crossedTasks(run, { followUps, role, attributed }) {
  const tasks = run.items.filter((i) => i.level === 'task' && !i.cancelled && !attributed.has(i.item_id));
  const owned = role ? tasks.filter((i) => i.role === role) : [];
  const foreign = Boolean(role) && run.items.some((i) => attributed.has(i.item_id) && i.level === 'task' && i.role !== role);
  const pool = !owned.length ? tasks : foreign ? tasks.filter((i) => i.role === role || idLike(i.ref)) : owned;
  return pool.filter((i) => followUps.some((f) => wordHit(f.text, i.ref)));
}
export function appendOrRevise(repo, rec, opts) { let r = rec; for (let k = 0; k < 10; k++) { const res = appendObservation(repo, r, opts); if (res.result !== 'ID-CONFLICT') return res; r = { ...r, revision: r.revision + 1 }; } return { result: 'ID-CONFLICT', observation_id: rec.observation_id, revision: rec.revision }; }
// F19: diagnostics lines are exactly {at, kind, session, agent_id, detail} with `kind` drawn from the
// fixed vocabulary the report reader (Task 8) recognises — unbound-session | unknown-role |
// no-transcript | incomplete-transcript | invalid-roster | task-crossing | budget-check-unavailable | stop-hook-failed |
// stop-without-transcript | main-session-capture-failed. Any other
// shape/kind folds into that reader's `malformed` bucket, so this writer never emits one.
const DIAG_TAIL = 1024 * 1024;
/** Bounded read: only the last 1 MiB of the diagnostics file is scanned (files can reach MBs), so "once" holds per (session, kind)
 * within that window — an entry older than the tail may be written again, never unboundedly. `budget-check-unavailable` scans the
 * whole file, so it is written at most once per session. */
function alreadyDiagnosed(file, kind, session, agentId) {
  let fd; try { fd = openSync(file, 'r'); } catch { return false; }
  try {
    const { size } = fstatSync(fd), len = kind === 'budget-check-unavailable' ? size : Math.min(size, DIAG_TAIL), buf = Buffer.alloc(len); readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n'); if (size > len) lines.shift(); // first line of a mid-file tail is partial
    return lines.some((l) => { try { const d = JSON.parse(l); return d.kind === kind && d.session === session && (agentId === undefined || d.agent_id === agentId); } catch { return false; } });
  } catch { return false; } finally { closeSync(fd); }
}
// `once` kinds (unbound-session, invalid-roster) describe the session, not the agent — one line per (session, kind), else a 100-subagent run floods the log.
// `task-crossing` describes one agent and is re-checked on every stop of a resumed agent — one line per (session, agent).
const ONCE_KINDS = new Set(['unbound-session', 'invalid-roster', 'budget-check-unavailable', 'plan-link-unavailable']);
// `stop-hook-failed` is the stop handler's own failure for one agent: a resumed agent stops again and fails the same way.
// `main-session-capture-failed` has no agent id, so it is once per session: the session Stop fires every turn.
// `stop-without-transcript`: the host fires SubagentStop again for the same agent id with no run behind it.
// For these kinds "once" means at most once within the recent diagnostics window: `alreadyDiagnosed` scans only the last 1 MiB
// of the file, so after more than that of other lines the same agent's line is written again. No marker is kept on disk for
// this rare case; a repeated line only raises a count.
const ONCE_PER_AGENT = new Set(['task-crossing', 'stop-hook-failed', 'main-session-capture-failed', 'stop-without-transcript']);
export function diagnose(repo, slug, kind, payload, detail, now, { lockRetry } = {}) {
  try {
    const write = () => {
      mkdirSync(deliveryDir(repo), { recursive: true });
      const file = join(deliveryDir(repo), `diagnostics-${slug}.jsonl`);
      if (ONCE_KINDS.has(kind) && alreadyDiagnosed(file, kind, payload.session_id ?? null)) return null;
      if (ONCE_PER_AGENT.has(kind) && alreadyDiagnosed(file, kind, payload.session_id ?? null, payload.agent_id ?? null)) return kind;
      appendFileSync(file, `${JSON.stringify({ at: nowIso(now), kind, session: payload.session_id ?? null, agent_id: payload.agent_id ?? null, detail })}\n`);
      return kind;
    };
    return kind === 'budget-check-unavailable' ? retryBusy(() => withLock(repo, write), lockRetry) : write();
  } catch { /* best effort */ }
  return kind;
}
const capturePrompts = (repo) => { try { return Boolean(JSON.parse(readFileSync(join(deliveryDir(repo), 'profile.json'), 'utf8')).capturePrompts); } catch { return false; } };

/** F3: an unbound session binds itself when its working branch associates (lib/associate.mjs) to exactly one item of exactly one
 * OPEN run. Zero or several candidates → null (the caller writes the unbound diagnostic); ambiguity is never guessed across. The
 * binding file has the shape `session set` writes, plus `bound_by: 'branch'`, so later stops skip the git call. */
export function bindByBranch(repo, payload, now, slug) {
  try {
    const branch = payload.cwd ? git(payload.cwd, ['branch', '--show-current']) : null; if (!branch) return null;
    const hits = listRuns(repo).filter((r) => r.status === 'open' && associate(r, { head: branch }).items.length === 1);
    if (hits.length !== 1) return null;
    writeBinding(repo, 'claude', payload.session_id, hits[0].run, now, { by: 'branch', bound_by: 'branch', slug });
    return hits[0];
  } catch { return null; }
}

/** An Agent call's `effort` reaches only PreToolUse: kept there under the call's tool_use_id for the stop hook, which records the run. */
const effortNote = (repo, session, toolUseId) => join(deliveryDir(repo), `.pending-effort-${sha256(`${session}:${toolUseId}`)}`);
export function noteEffort(repo, payload) {
  const effort = effortOf(payload?.tool_input?.effort);
  if (!effort || !['Agent', 'Task'].includes(payload.tool_name) || typeof payload.tool_use_id !== 'string' || !payload.tool_use_id) return;
  mkdirSync(deliveryDir(repo), { recursive: true }); writeFileSync(effortNote(repo, payload.session_id, payload.tool_use_id), effort);
}
const readEffort = (path) => { try { return effortOf(readFileSync(path, 'utf8')); } catch { return null; } };
/** The note a stop could not yet store (its lock retries ran out), for `backfill --transcripts`: `{ path, effort }` or null. */
export const keptEffort = (repo, session, toolUseId) => { if (typeof toolUseId !== 'string' || !toolUseId) return null; const path = effortNote(repo, session, toolUseId), effort = readEffort(path); return effort ? { path, effort } : null; };
export const EFFORT_NOTE_MAX_AGE_MS = 7 * 86400_000, EFFORT_SWEEP_MAX = 50;
/** Notes of calls that never started a run (cancelled, or refused by another hook) expire after a week; a stop checks at most
 * `EFFORT_SWEEP_MAX` of them, from a start that moves with the clock, so every note is reached over successive stops. */
export function sweepEffortNotes(repo, now = Date.now()) {
  let names = []; try { names = readdirSync(deliveryDir(repo)).filter((n) => n.startsWith('.pending-effort-')).sort(); } catch { return; }
  const from = names.length ? Math.floor(now / 1000) % names.length : 0;
  for (const n of [...names.slice(from), ...names.slice(0, from)].slice(0, EFFORT_SWEEP_MAX)) {
    const p = join(deliveryDir(repo), n); try { if (now - statSync(p).mtimeMs > EFFORT_NOTE_MAX_AGE_MS) rmSync(p, { force: true }); } catch { /* gone already */ }
  }
}

function handleStopUnsafe(payload, { repo, now = Date.now(), lockRetry } = {}) {
  repo = resolveOwnerRepo(repo);
  const none = { wrote: [], diagnostic: null };
  if (!payload?.session_id || !payload?.agent_id) return none;
  const child = findChildTranscript(payload);
  if (!child) { try { diagnose(repo, whoAmI(repo).slug, 'stop-without-transcript', payload, 'no child transcript for this agent id', now); } catch { /* best effort */ } return none; }
  let meta = {}; try { meta = JSON.parse(readFileSync(child.metaPath, 'utf8')) ?? {}; } catch { /* optional metadata */ }
  const tr = parseTranscript(child.path), note = typeof meta.toolUseId === 'string' && meta.toolUseId ? effortNote(repo, payload.session_id, meta.toolUseId) : null;
  const stated = note && readEffort(note);
  // Evidence is independent of attribution admission. A failed capture must not suppress legacy observations. The effort note is
  // removed only once the snapshot holds it: a busy lock is retried, and a capture that still fails keeps it for the next stop.
  try { retryBusy(() => ingestDispatch(repo, snapshotFromTranscript({ ...tr, effort: stated }, { session: payload.session_id, agent_id: payload.agent_id, agent_type: meta.agentType || payload.agent_type || null, description: meta.description ?? '', repo, now })), lockRetry); if (stated) rmSync(note, { force: true }); } catch { /* hooks never fail the host */ }
  if (!listRuns(repo).some((r) => r.status === 'open')) return none;
  const { slug } = whoAmI(repo);
  const run = sessionRun(repo, 'claude', payload.session_id) ?? bindByBranch(repo, payload, now, slug);
  if (!run) return { wrote: [], diagnostic: diagnose(repo, slug, 'unbound-session', payload, 'run: delivery.mjs session set --host claude --session <id> --plan <run>', now) };
  if (!validRoster(run.roster)) return { wrote: [], diagnostic: diagnose(repo, slug, 'invalid-roster', payload, 'refresh plan roster with this installed skill', now) };
  const role = meta.agentType || payload.agent_type || null;
  let diagnostic = null;
  if (role && !rosterOf(run).has(role)) return none;
  if (!role) diagnostic = diagnose(repo, slug, 'unknown-role', payload, 'agentType missing — admitted, role test relaxed', now);
  if (!tr.firstTs) return { wrote: [], diagnostic: diagnose(repo, slug, 'no-transcript', payload, 'child transcript has no timestamps', now) };
  // F13: a user-only transcript (no activity at all beyond the host's own dispatch payload) is not
  // evidence a subagent ever started — emit nothing, just the diagnostic. A transcript with real
  // activity but no completion evidence still emits `dispatched` (start observed), withholding
  // `dispatch_ended`, per the brief's original rule.
  if (!tr.complete && !tr.hasActivity) return { wrote: [], diagnostic: diagnose(repo, slug, 'incomplete-transcript', payload, 'transcript has only the dispatch payload — no activity observed', now) };
  if (!tr.complete) diagnostic = diagnose(repo, slug, 'incomplete-transcript', payload, 'no completion evidence — dispatched recorded, dispatch_ended withheld', now);
  const description = meta.description ?? '';
  const stage = classifyStage(description) !== 'other' ? classifyStage(description) : classifyStage(tr.firstUserText);
  const branch = payload.cwd ? git(payload.cwd, ['branch', '--show-current']) : null;
  const { items, how } = resolveRefs(run, { description, firstUserText: tr.firstUserText, branch, role });
  const crossedTo = crossedTasks(run, { followUps: tr.followUps, role, attributed: new Set(items.map((i) => i.item_id)) }), crossed = crossedTo.map((i) => i.item_id);
  if (crossed.length) {
    const kind = diagnose(repo, slug, 'task-crossing', payload, `resumed agent sent ${crossedTo.map((i) => i.ref).join(', ')} after its first task (${items.map((i) => i.ref).join(', ') || 'unattributed'}); that work stays on the first item — dispatch a fresh subagent per task`, now);
    diagnostic = diagnostic ?? kind;
  }
  const common = { user: null, host: 'claude', plan: run.run, source: 'hook', source_record_id: `claude:${payload.session_id}:${payload.agent_id}`, session: payload.session_id, agentId: payload.agent_id, role };
  // Effort for calibration: per-model usage and its dollar cost. `split` = how many items this one dispatch is attributed to,
  // so a reader charges each item cost_usd / split and a two-task dispatch is never counted twice.
  // A broken price table (built-in or override: unreadable, unparseable, or with an invalid entry) must not pass as priced:
  // the cost is computed from whatever loaded and the dispatch is marked unpriced, so its task is left out of calibration and
  // cost accuracy instead of being trained on the wrong scale.
  const { prices, problem } = loadPricesChecked(repo);
  const priced = costOf(tr.usage, prices);
  const unpriced = [...priced.unpriced, ...(problem ? ['<prices-unreadable>'] : [])];
  // `crossed` lists the item ids of the tasks named in a resumed agent's follow-up messages (`crossedTasks`): their work is
  // taken to be in this cost, so the timeline marks this item and those tasks `cost_incomplete`. Ids, not refs: an id follows
  // a rename.
  const effort = { usage: tr.usage, cost_usd: priced.cost_usd, ...(unpriced.length ? { unpriced_models: unpriced } : {}), split: Math.max(1, items.length), ...(crossed.length ? { crossed } : {}) };
  const wrote = [];
  for (const it of (items.length ? items : [null])) {
    const label = it ? (capturePrompts(repo) ? description.slice(0, 120) : `${it.ref} ${stage}`) : stage;
    const base = it ? { item_id: it.item_id, ref: it.ref, level: it.level, meta: { stage, version: run.version, ...(it.estimate?.unit === 'usd' && !['description', 'message'].includes(how) ? { budget_eligible: false } : {}) } } : { item_id: null, ref: null, level: null, meta: { stage, version: run.version, unattributed: true } };
    const key = it ? it.item_id : 'unattributed';
    const mk = (event, at, extra = {}) => makeObservation({ ...common, ...base, label, event, at, transition_id: `${key}/${event}/${payload.agent_id}`, meta: { ...base.meta, ...extra } }, { now });
    wrote.push(appendOrRevise(repo, mk('dispatched', tr.firstTs, stated ? { effort: stated } : {}), { slug, now }));
    if (tr.complete) wrote.push(appendOrRevise(repo, mk('dispatch_ended', tr.lastTs, { agent: { ...tr.stats, follow_ups: tr.followUps.length, ...effort } }), { slug, now }));
    if (it && stage === 'fix') wrote.push(appendOrRevise(repo, mk('rework_observed', tr.firstTs, { round: null }), { slug, now }));
  }
  return { wrote, diagnostic };
}

export function handleStop(payload, options = {}) {
  let result;
  try { result = handleStopUnsafe(payload, options); } catch (e) {
    // The result is the same as before, but the failure leaves one line: without it a lost capture looks like no spend.
    result = { wrote: [], diagnostic: null };
    try {
      const repo = resolveOwnerRepo(options.repo ?? ownerRepo(payload ?? {}));
      diagnose(repo, whoAmI(repo).slug, 'stop-hook-failed', payload ?? {}, String(e?.message ?? e).split('\n')[0].slice(0, 300), options.now ?? Date.now());
    } catch { /* diagnostics are best effort; hooks never fail the host */ }
  }
  // Capture and legacy allocation happen first. The budget check is record-only, even above the hard cap.
  if (payload?.agent_id && payload?.session_id && (!payload.host || payload.host === 'claude')) {
    const repo = options.repo ?? ownerRepo(payload), now = options.now ?? Date.now();
    try {
      const inputs = budgetInputs(repo), run = sessionRun(repo, 'claude', payload.session_id);
      if (run) {
        const child = findChildTranscript(payload);
        if (child) {
          const meta = JSON.parse(readFileSync(child.metaPath, 'utf8')), role = meta.agentType ?? payload.agent_type;
          if (!role || rosterOf(run).has(role)) {
            const tr = parseTranscript(child.path), match = resolveRefs(run, { description: meta.description ?? '', firstUserText: tr.firstUserText, role });
            const item = match.items.length === 1 && match.how !== 'role' ? match.items[0] : null;
            if (budgetedItem(item)) {
              const cost = taskCosts(repo, { resolved: inputs.resolved }).tasks.get(taskKey(run.run, item.item_id))?.cost_usd ?? 0;
              recordBudget(repo, { run, item, cost, dispatchKey: `claude:${payload.session_id}:${payload.agent_id}`, source: 'subagent-stop', profile: inputs.profile, session: payload.session_id, agentId: payload.agent_id, now });
            }
          }
        }
      }
    } catch (e) { diagnose(repo, whoAmI(repo).slug, 'budget-check-unavailable', payload, String(e.message), now); }
    try { sweepEffortNotes(repo, now); } catch { /* best effort */ }
    // The PreToolUse cursor is per agent and has no use once the agent has stopped.
    try { rmSync(join(deliveryDir(repo), `.pending-budget-${sha256(`claude:${payload.session_id}:${payload.agent_id}`)}.json`), { force: true }); } catch { /* best effort */ }
  }
  return result;
}

/** Claude Stop: the main session is a step. Records only; it never decides, prints nothing, and a failure leaves a diagnostic. */
export function handleSessionStop(payload, { repo, now = Date.now(), lockRetry } = {}) {
  try {
    if (!payload?.session_id) return null;
    repo = resolveOwnerRepo(repo ?? ownerRepo(payload));
    if (!payload.transcript_path) throw new Error('Stop payload has no transcript_path');
    const result = recordMainSession(repo, { session: payload.session_id, transcriptPath: payload.transcript_path, now, lockRetry });
    if (result.skipped > 0) diagnose(repo, whoAmI(repo).slug, 'incomplete-transcript', payload, `${result.skipped} main-session transcript line(s) could not be read`, now);
    return result;
  } catch (e) {
    try { const r = resolveOwnerRepo(repo ?? ownerRepo(payload ?? {})); diagnose(r, whoAmI(r).slug, 'main-session-capture-failed', payload ?? {}, String(e?.message ?? e).split('\n')[0].slice(0, 300), now); } catch { /* diagnostics are best effort */ }
    return null;
  }
}

async function main() {
  try {
    const raw = await readStdinBounded(); let payload = null; try { payload = JSON.parse(raw); } catch { return; }
    // The session Stop runs every turn: no telemetry sync here, only the SubagentStop path syncs.
    if (process.argv.includes('--session-stop')) { handleSessionStop(payload, { repo: ownerRepo(payload, process.env) }); return; }
    if (!process.argv.includes('--stop')) return;
    const repo = ownerRepo(payload, process.env); handleStop(payload, { repo });
    if (process.env.DELIVERY_NO_SYNC !== '1') { try { const { bestEffortSync } = await import('../scripts/lib/sync.mjs'); bestEffortSync(repo, { env: process.env }); } catch { /* best effort */ } }
  } catch { /* hooks never fail the host */ }
}
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main().then(() => process.exit(0), () => process.exit(0));
