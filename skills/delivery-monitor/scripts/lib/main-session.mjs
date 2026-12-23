// STDLIB ONLY. The orchestrating (main) Claude session as a step: a Stop-time reader of the session transcript and the
// recorder that writes what it read as a delta snapshot to the dispatch store, under `claude:<session>:main.<segment>`.
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deliveryDir, retryBusy, sha256 } from './paths.mjs';
import { sessionRun } from './plan.mjs';
import { ingestDispatch, readDispatches, reduce, snapshotFromTranscript } from './dispatches.mjs';
import { ShellRuns } from './shell-runs.mjs';
import { usageRecord } from './transcript-usage.mjs';

export const CHUNK = 64 * 1024;
/** Agent time: assistant records at most this far apart join one stretch of activity, and the stretches are summed. */
export const AGENT_GAP_MS = 300_000;
const HUMAN_TEXT = /^(?:<command-name>|<bash-input>)/;
const isObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const iso = (ms) => new Date(ms).toISOString();
const leadingText = (c) => (typeof c === 'string' ? c : Array.isArray(c) && c[0]?.type === 'text' && typeof c[0].text === 'string' ? c[0].text : '').trimStart();
/** A human event: a main-chain user record a person sent (typed prompt, slash command, `!` command), not a host injection or tool result. */
const isHuman = (r) => r.type === 'user' && r.isMeta !== true && r.isSidechain !== true && (r.origin?.kind === 'human' || HUMAN_TEXT.test(leadingText(r.message?.content)));

/** Reads the transcript from `cursor.offset` in fixed chunks: never the whole file, only bytes appended since the last call.
 * The cursor always ends at a line boundary, so a trailing line still being written is read whole at the next call. A complete
 * line that does not parse is counted in `cursor.skipped` and passed. Only main-chain assistant records are priced (a
 * sub-agent's tokens live in its own transcript). `human`: one [prev, t] pair per human event, prev being the time of the record
 * before it (carried across calls; a first record pairs with itself). `agent`: assistant times merged into stretches while the
 * gap is at most 300 s; a stretch open at the last call continues from its end. */
export function readMainDelta(path, cursor = {}) {
  const fd = openSync(path, 'r');
  try {
    const stat = fstatSync(fd), identity = `${stat.dev}:${stat.ino}`;
    const c = cursor?.identity === identity && Number.isSafeInteger(cursor.offset) && cursor.offset >= 0 && cursor.offset <= stat.size
      ? { identity, offset: cursor.offset, skipped: cursor.skipped ?? 0, prevTs: cursor.prevTs ?? null, agentLast: cursor.agentLast ?? null }
      : { identity, offset: 0, skipped: 0, prevTs: null, agentLast: null };
    const out = { fromStart: c.offset === 0, messages: {}, firstTs: null, lastTs: null, records: 0, human: [], agent: [], bytes: 0, torn: false, last_uuid: null }, skippedBefore = c.skipped;
    let stretch = c.agentLast == null ? null : { a: c.agentLast, b: c.agentLast, fresh: false };
    const close = () => { if (stretch?.fresh) out.agent.push([iso(stretch.a), iso(stretch.b)]); };
    const shell = new ShellRuns(); out.shell = shell;
    const handle = (bytes, lineAt) => {
      const text = bytes.toString('utf8'); if (!text.trim()) return;
      let r; try { r = JSON.parse(text); } catch { c.skipped++; return; }
      if (!r || typeof r !== 'object' || Array.isArray(r)) { c.skipped++; return; }
      out.records++; if (r.isSidechain !== true) shell.add(r);
      if (typeof r.uuid === 'string') out.last_uuid = r.uuid;
      const t = typeof r.timestamp === 'string' ? Date.parse(r.timestamp) : NaN, timed = Number.isFinite(t);
      if (timed) {
        if (out.firstTs == null || t < Date.parse(out.firstTs)) out.firstTs = iso(t);
        if (out.lastTs == null || t > Date.parse(out.lastTs)) out.lastTs = iso(t);
        if (isHuman(r)) out.human.push([iso(Math.min(c.prevTs ?? t, t)), iso(t)]);
      }
      if (r.type === 'assistant' && r.isSidechain !== true) {
        if (timed) {
          if (stretch && t - stretch.b <= AGENT_GAP_MS) { stretch.b = Math.max(stretch.b, t); stretch.fresh = true; }
          else { close(); stretch = { a: t, b: t, fresh: true }; }
        }
        const rec = usageRecord(r);
        if (rec && !Object.values(rec.usage).every((v) => Number.isSafeInteger(v) && v >= 0)) c.skipped++;
        else if (rec) {
          // One API message streams as several records whose counters grow: keep each counter's maximum per message id.
          const id = rec.id ?? `anonymous:${lineAt}`, prev = Object.hasOwn(out.messages, id) ? out.messages[id] : null;
          Object.defineProperty(out.messages, id, { value: { model: rec.model, ...Object.fromEntries(Object.entries(rec.usage).map(([k, v]) => [k, Math.max(v, prev?.[k] ?? 0)])) }, enumerable: true, configurable: true, writable: true });
        }
      }
      if (timed) c.prevTs = t;
    };
    const chunk = Buffer.alloc(CHUNK);
    let pos = c.offset, lineAt = c.offset, pieces = [];
    while (pos < stat.size) {
      const n = readSync(fd, chunk, 0, Math.min(CHUNK, stat.size - pos), pos); if (!n) break;
      pos += n; out.bytes += n;
      const part = chunk.subarray(0, n);
      let start = 0, end;
      while ((end = part.indexOf(10, start)) !== -1) {
        const line = pieces.length ? Buffer.concat([...pieces, part.subarray(start, end)]) : part.subarray(start, end);
        handle(line, lineAt); lineAt += line.length + 1; pieces = []; start = end + 1;
      }
      if (start < n) pieces.push(Buffer.from(part.subarray(start))); // the chunk buffer is reused: keep a copy
    }
    out.torn = pieces.some((b) => b.toString('utf8').trim());
    close();
    c.offset = lineAt; c.agentLast = stretch ? stretch.b : c.agentLast;
    return { cursor: c, ...out, skipped: c.skipped - skippedBefore };
  } finally { closeSync(fd); }
}

const seal = (total) => ({ ...total, check: sha256(JSON.stringify([total.usage, total.last])) });
const isTotal = (x) => isObject(x) && isObject(x.usage) && x.check === seal(x).check;
/** The usage of a segment so far, kept in the cursor file so that a turn need not read the store. `last`: the newest message, which
 * may still grow in the next turn; only its growth is added then. A segment the file does not know, or whose `check` does not fit,
 * starts from the stored steps, which count each message once. */
function segmentTotal(repo, key, known, messages) {
  const list = Object.entries(messages), last = list.length ? { id: list.at(-1)[0], ...list.at(-1)[1] } : known?.last ?? null;
  if (!isTotal(known)) return list.length ? seal({ usage: reduce(readDispatches(repo)).get(key)?.usage ?? {}, last }) : null;
  const usage = structuredClone(known.usage);
  for (const [id, { model, ...counts }] of list) {
    const before = known.last?.id === id && known.last.model === model ? known.last : {}, into = usage[model] ??= {};
    for (const [k, v] of Object.entries(counts)) into[k] = (into[k] ?? 0) + Math.max(0, v - (before[k] ?? 0));
  }
  return seal({ usage, last });
}
/** Records what the main session did since its last Stop. The key's segment is the open plan bound to the session at this Stop
 * (first 8 hex of sha256 of the run id), else `unbound`: a session with no plan is recorded, never dropped. The snapshot is a
 * delta (only messages read now; `reduce` unions message ids per key and joins intervals), with no refs, so attribution never
 * gives it a task. The cursor advances only after the snapshot is stored, so a failed write is read again at the next Stop. A
 * busy lock (a parallel Stop or hook) is retried a few times first (`lockRetry`, see `retryBusy`). */
export function recordMainSession(repo, { session, transcriptPath, now = Date.now(), lockRetry }) {
  const dir = deliveryDir(repo), file = join(dir, `.pending-main-${sha256(String(session))}.json`);
  let cursor = {}; try { cursor = JSON.parse(readFileSync(file, 'utf8')) ?? {}; } catch { /* first Stop of the session */ }
  const delta = readMainDelta(transcriptPath, cursor);
  const run = sessionRun(repo, 'claude', session), agent_id = `main.${run ? sha256(run.run).slice(0, 8) : 'unbound'}`;
  const key = `claude:${session}:${agent_id}`;
  const wrote = Object.keys(delta.messages).length > 0 || delta.human.length > 0 || delta.agent.length > 0;
  if (wrote) {
    const { prompts, ...snap } = snapshotFromTranscript({ firstTs: delta.firstTs, lastRecordAt: delta.lastTs, records: delta.records, complete: !delta.torn, torn: delta.torn, last_uuid: delta.last_uuid, messages: delta.messages }, { session, agent_id, agent_type: 'orchestrator', repo, now });
    retryBusy(() => ingestDispatch(repo, { ...snap, branch: null, human: delta.human, agent: delta.agent }), lockRetry);
  }
  // The transcript was read from its start (a new or replaced file): the totals start again from the stored steps too. A failure
  // here costs this turn's comparison only, never the cursor.
  const segments = delta.fromStart || !isObject(cursor?.segments) ? {} : { ...cursor.segments };
  let total = null, totalError = null;
  try { total = segmentTotal(repo, key, segments[agent_id], delta.messages); if (total) segments[agent_id] = total; } catch (e) { totalError = e; delete segments[agent_id]; }
  mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`; writeFileSync(tmp, JSON.stringify({ ...delta.cursor, segments })); renameSync(tmp, file);
  return { key, plan: run?.run ?? null, usage: total?.usage ?? null, totalError, wrote, skipped: delta.skipped, shell: delta.shell };
}
