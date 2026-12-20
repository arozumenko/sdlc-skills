// STDLIB ONLY. Codex runs that Claude starts. Before the run, the PreToolUse hook records the launch (`recordLaunch`). After it,
// `importCodex` reads Codex's own rollout files and writes one `codex:<codex session>:<launch tool_use_id | none>` snapshot per
// rollout to the dispatch store. Run by `backfill --codex` and by `report --assess`; not on every Stop.
//
// WHITELIST, the octoshell tokenomics collector's: the only fields read from a rollout are
//   session_meta        id, timestamp, cwd, git.branch, parent_thread_id
//   turn_context        turn_id, model, effort (the reasoning effort the turn ran at)
//   token_usage_record  timestamp, turn_id, response_id, usage counters
//   token_count         timestamp, info.total_token_usage counters (a rollout with no token_usage_record line)
// A line is parsed only when it is one of those record types, and only those values are copied out: no prompt, reply,
// instruction or tool text reaches the store.
//
// Units. Codex `input_tokens` includes the cached and cache-written tokens; `output_tokens` already includes reasoning:
//   input = input_tokens - cached_input_tokens - cache_write_input_tokens; cache_read = cached_input_tokens;
//   cache_write = cache_write_input_tokens; output = output_tokens.
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import * as zlib from 'node:zlib';
import { appendObservation, makeObservation, resolveObservations } from './events.mjs';
import { dispatchIndex, effortOf, ingestDispatch, readDispatches, snapshotFromTranscript, tombstone } from './dispatches.mjs';
import { git } from './git.mjs';
import { nowIso, resolveOwnerRepo, sha256 } from './paths.mjs';

/** A top-level rollout links to a launch in the same folder at most this long before the rollout starts. */
export const LINK_WINDOW_MS = 120_000;
const PART = /^[^\s:/\\]+$/;
const LAUNCH_ID = /^codex-launch:([^\s:/\\]+):([^\s:/\\]+)$/;
export const launchId = (session, toolUseId) => `codex-launch:${session}:${toolUseId}`;
/** The tool_use_id of a Codex launch: a hook `dispatched` observation with `meta.launch` and a `codex-launch:` id; else null. */
export const launchToolOf = (o) => (o?.event === 'dispatched' && o.source === 'hook' && object(o.meta?.launch)
  && typeof o.source_record_id === 'string' && LAUNCH_ID.test(o.source_record_id) ? LAUNCH_ID.exec(o.source_record_id)[2] : null);
export const defaultCodexDir = (env = process.env) => join(env.CODEX_HOME || join(homedir(), '.codex'), 'sessions');

/** A path as the file system spells it: the deepest part that exists is resolved (a symlinked temp folder, a deleted subfolder). */
const physical = (p) => {
  let head = resolve(p), tail = '';
  for (;;) {
    try { return join(realpathSync(head), tail); } catch { /* resolve the parent */ }
    const up = dirname(head); if (up === head) return resolve(p);
    tail = join(basename(head), tail); head = up;
  }
};
/** A folder as the ledger names it, never as a local absolute path: relative to the owner repo, with `/` ('' for the repo root,
 * `.worktrees/x` for a worktree inside it), or `sha256:<16 hex>` of the real path for a folder outside the repo. The importer
 * only compares a launch's folder with a rollout's, so both go through this. */
export function placeOf(owner, dir) {
  const root = physical(owner), p = physical(dir);
  if (p === root) return '';
  if (p.startsWith(root.endsWith(sep) ? root : root + sep)) return relative(root, p).split(sep).join('/');
  return `sha256:${sha256(p).slice(0, 16)}`;
}

/** The launch of a Codex or agy run (`cli`), from Claude's PreToolUse: a `dispatched` observation on `item` (a task, or the plan's
 * campaign item), with the folder it was launched from (see `placeOf`), when, and the stage its command names (`build`, `review`, …);
 * an agy launch also stores its `--model` and the bare name of its output file (`out`, null: no import target). The command text is
 * not stored. */
export function recordLaunch(repo, { cli = 'codex', run, item, session, toolUseId, agentId = null, cwd = null, stage = null, model = null, out = null, now = Date.now() }) {
  if (typeof toolUseId !== 'string' || !PART.test(toolUseId) || !PART.test(String(session))) throw new Error(`${cli} launch without a usable session or tool_use_id`);
  const id = `${cli}-launch:${session}:${toolUseId}`, at = nowIso(now);
  const rec = makeObservation({ host: 'claude', plan: run.run, item_id: item?.item_id ?? null, ref: item?.ref ?? null, level: item?.level ?? null, event: 'dispatched',
    source: 'hook', source_record_id: id, session, agentId, label: cli, at, transition_id: `${item?.item_id ?? 'unattributed'}/dispatched/${id}`,
    meta: { version: run.version, launch: { cwd: typeof cwd === 'string' && isAbsolute(cwd) ? placeOf(resolveOwnerRepo(repo), cwd) : null, at, ...(stage ? { stage } : {}), ...(cli === 'agy' ? { model, out } : {}) }, ...(item ? {} : { unattributed: true }) } }, { now });
  return { id, ...appendObservation(repo, rec, { now }) };
}
const inside = (dir, roots) => roots.some((r) => dir === r || dir.startsWith(r.endsWith(sep) ? r : r + sep));
/** The main checkout and every worktree git lists for it. */
function checkouts(owner) {
  const listed = (git(owner, ['worktree', 'list', '--porcelain', '-z']) ?? '').split('\0').filter((v) => v.startsWith('worktree ')).map((v) => v.slice(9));
  return [...new Set([owner, ...listed].map(physical))];
}
const ZSTD = typeof zlib.zstdDecompressSync === 'function' ? zlib.zstdDecompressSync : null;
function* rolloutFiles(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const full = join(dir, e.name);
    if (e.isDirectory()) yield* rolloutFiles(full);
    else if (e.name.endsWith('.jsonl') || e.name.endsWith('.jsonl.zst')) yield full;
  }
}
/** The first line of a plain rollout, read in chunks: enough to see whose folder it ran in without reading the whole file. */
function firstLine(file, max = 16 * 1024 * 1024) {
  const fd = openSync(file, 'r'), chunk = Buffer.alloc(64 * 1024), parts = [];
  try {
    let size = 0, n;
    while ((n = readSync(fd, chunk, 0, chunk.length, null))) {
      const end = chunk.subarray(0, n).indexOf(10);
      parts.push(Buffer.from(chunk.subarray(0, end === -1 ? n : end))); size += n;
      if (end !== -1 || size >= max) break;
    }
  } finally { closeSync(fd); }
  return Buffer.concat(parts).toString('utf8');
}
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v) => (typeof v === 'string' && v.length > 0 ? v : null);
const date = (v) => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null);
const count = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);
const units = (u) => {
  const cached = count(u.cached_input_tokens), write = count(u.cache_write_input_tokens);
  return { input: Math.max(0, count(u.input_tokens) - cached - write), output: count(u.output_tokens), cache_write: write, cache_write_1h: 0, cache_read: cached };
};
const add = (acc, model, u) => { const t = Object.hasOwn(acc, model) ? acc[model] : null; Object.defineProperty(acc, model, { value: Object.fromEntries(Object.keys(u).map((k) => [k, (t?.[k] ?? 0) + u[k]])), enumerable: true, configurable: true, writable: true }); };
const sessionMeta = (p) => ({ id: text(p.id), timestamp: date(p.timestamp), cwd: text(p.cwd), branch: text(p.git?.branch), parent: text(p.parent_thread_id) });

/** One rollout → its whitelisted facts, or null when it has no session meta or ran outside `roots`. `seen` holds the response
 * ids already counted in this import: a child restates its parent's history, and a response counts once. */
function readRollout(file, roots, seen, zstd) {
  if (!file.endsWith('.zst')) {
    let head; try { head = JSON.parse(firstLine(file)); } catch { head = null; }
    if (head?.type === 'session_meta' && object(head.payload)) { const m = sessionMeta(head.payload); if (!m.cwd || !inside(physical(m.cwd), roots)) return null; }
  }
  const buf = readFileSync(file), body = (file.endsWith('.zst') ? zstd(buf) : buf).toString('utf8');
  let meta = null, model = null, records = 0, lastAt = null, prevTotal = null, perResponse = false;
  const turns = new Map(), efforts = [], messages = {}, anon = { records: 0, usage: {} }, totals = {};
  const stamp = (t) => { if (t && (!lastAt || t > lastAt)) lastAt = t; };
  const lines = body.split('\n'), torn = lines.at(-1).trim().length > 0;
  for (const line of lines) {
    const kind = line.includes('"type":"token_usage_record"') ? 'usage' : line.includes('"type":"token_count"') ? 'count'
      : line.includes('"type":"turn_context"') ? 'turn' : line.includes('"type":"session_meta"') ? 'meta' : null;
    if (!kind) continue;
    let d; try { d = JSON.parse(line); } catch { continue; }
    const p = d?.payload; if (!object(p)) continue;
    const at = date(d.timestamp);
    if (d.type === 'session_meta') { if (!meta) { meta = sessionMeta(p); records++; } continue; } // a later one restates a parent's
    if (d.type === 'turn_context') {
      model = text(p.model) ?? model;
      if (effortOf(p.effort)) efforts.push([text(p.turn_id), p.effort]);
      if (text(p.turn_id)) turns.set(p.turn_id, model); records++; stamp(at); continue; }
    if (d.type === 'token_usage_record' && object(p.usage)) {
      perResponse = true;
      const rid = text(p.response_id), m = (text(p.turn_id) && turns.get(p.turn_id)) || model || '(unknown)';
      if (rid && seen.has(rid)) continue;
      records++; stamp(at);
      if (rid) { seen.add(rid); Object.defineProperty(messages, rid, { value: { model: m, ...units(p.usage) }, enumerable: true, configurable: true, writable: true }); }
      else { anon.records++; add(anon.usage, m, units(p.usage)); }
      continue;
    }
    if (d.type === 'event_msg' && p.type === 'token_count' && object(p.info?.total_token_usage)) {
      // Cumulative: each total's growth since the previous one is charged to the model of the turn it came in.
      const total = units(p.info.total_token_usage), m = model || '(unknown)';
      add(totals, m, Object.fromEntries(Object.entries(total).map(([k, v]) => [k, Math.max(0, v - (prevTotal?.[k] ?? 0))])));
      prevTotal = total; records++; stamp(at);
    }
  }
  if (!meta?.id || !meta.cwd || !inside(physical(meta.cwd), roots)) return null;
  // The per-response records are the run's usage; the cumulative totals only stand in for a rollout that has none.
  const usage = perResponse ? { messages, anon } : { messages: Object.fromEntries(Object.entries(totals).map(([m, u]) => [`total:${m}`, { model: m, ...u }])), anon: { records: 0, usage: {} } };
  return { meta, records, lastAt, torn, efforts, ...usage };
}
const hasUsage = (r) => [...Object.values(r.messages), ...Object.values(r.anon.usage)].some((u) => ['input', 'output', 'cache_write', 'cache_read'].some((k) => u[k] > 0));

/** Imports the Codex rollouts that ran in the repo or one of its worktrees, once per rollout content (a rollout that grew is
 * imported again under its key; `reduce` keeps each response's maximum). A top-level rollout links to the latest launch from the
 * same folder that precedes its start by at most 120 s, else `none`; a child rollout (Codex's own sub-agent) takes its root's
 * link, and a child whose root is not among the imported rollouts is `none`. A rollout stored under a launch keeps that link; one
 * stored as `none` that now matches a launch is re-linked (`relinked`: `none` keys retracted). `skipped`: rollouts of the repo
 * not written (unchanged, retracted, no usage). Present only when not zero: `unreadable`, files that could not be read or
 * decompressed, or name an unusable session id (whose they are is unknown); `unsupported`, `.jsonl.zst` files this Node cannot
 * decompress and that have no `.jsonl` beside them. `zstd` is the decompressor (null: none).
 * `since` (a report's period start): a rollout file last written before it is not read and is counted in `before_since`; none
 * of its records can fall in the period. This assumes a Codex parent writes after its children (it waits for their results):
 * a child read without its parent would link to none and count the parent's restated responses. */
export function importCodex(repo, { codexDir = defaultCodexDir(), now = Date.now(), zstd = ZSTD, since = null } = {}) {
  const owner = resolveOwnerRepo(repo), roots = checkouts(owner), out = { imported: 0, skipped: 0, ...(since ? { before_since: 0 } : {}) };
  if (!existsSync(codexDir)) return out;
  const found = new Map(), seen = new Set(), tally = (k) => { out[k] = (out[k] ?? 0) + 1; }, cutoff = since ? Date.parse(since) : null;
  for (const file of rolloutFiles(codexDir)) {
    if (cutoff != null) { let m; try { m = statSync(file).mtimeMs; } catch { m = Infinity; } if (m < cutoff) { out.before_since++; continue; } }
    if (file.endsWith('.zst') && !zstd) { if (!existsSync(file.slice(0, -4))) tally('unsupported'); continue; }
    let r; try { r = readRollout(file, roots, seen, zstd); } catch { tally('unreadable'); continue; }
    if (!r || found.has(r.meta.id)) continue; // a session present as both .jsonl and .jsonl.zst counts once
    if (!PART.test(r.meta.id)) { tally('unreadable'); continue; }
    found.set(r.meta.id, r);
  }
  const launches = resolveObservations(owner).active.filter((o) => launchToolOf(o) != null)
    // A launch recorded before folders were stored relative to the repo holds an absolute path: compared the same way.
    .map((o) => ({ tool: launchToolOf(o), cwd: typeof o.meta.launch.cwd !== 'string' ? null : isAbsolute(o.meta.launch.cwd) ? placeOf(owner, o.meta.launch.cwd) : o.meta.launch.cwd, at: Date.parse(o.meta.launch.at) }))
    .filter((l) => l.cwd != null && Number.isFinite(l.at));
  const ownLink = (r) => {
    const start = Date.parse(r.meta.timestamp), cwd = placeOf(owner, r.meta.cwd);
    const hit = launches.filter((l) => l.cwd === cwd && start - l.at >= 0 && start - l.at <= LINK_WINDOW_MS).sort((a, b) => b.at - a.at || (a.tool < b.tool ? -1 : 1))[0];
    return hit?.tool ?? 'none';
  };
  // A run's effort: the last its own turns state, `mixed` when they differ. A child leaves out the turns it replays from its parents;
  // when that cannot be ruled out (a parent not read, a stated turn with no id) its effort is null, not a guess.
  const effortFor = (r) => {
    const inherited = new Set(), guard = new Set();
    for (let id = r.meta.parent; id; id = found.get(id).meta.parent) {
      if (!found.has(id) || guard.has(id)) return null;
      guard.add(id); for (const [turn] of found.get(id).efforts) if (turn) inherited.add(turn);
    }
    if (r.meta.parent && r.efforts.some(([turn]) => !turn)) return null;
    const own = new Set(r.efforts.filter(([turn]) => !inherited.has(turn)).map(([, e]) => e));
    return own.size > 1 ? 'mixed' : [...own][0] ?? null;
  };
  const linkOf = (r) => {
    const guard = new Set(); let cur = r;
    while (cur.meta.parent) { if (guard.has(cur.meta.id)) return 'none'; guard.add(cur.meta.id); cur = found.get(cur.meta.parent); if (!cur) return 'none'; }
    return ownLink(cur);
  };
  // What the store holds per Codex session: its linked key (any state; one per session), whether a `none` key is live, retracted.
  const store = readDispatches(owner), index = dispatchIndex(store), stored = new Map();
  const entry = (session) => stored.get(session) ?? stored.set(session, { linked: null, none: null }).get(session);
  for (const key of new Set([...index.keys.keys(), ...store.tombstones])) {
    const [host, session, link] = key.split(':'); if (host !== 'codex') continue;
    if (link !== 'none') entry(session).linked ??= link;
    else entry(session).none = store.tombstones.has(key) ? 'retracted' : 'live';
  }
  const unlink = (session) => { if (tombstone(owner, `codex:${session}:none`, 'relinked to its Codex launch', { now }).result === 'tombstoned') out.relinked = (out.relinked ?? 0) + 1; };
  for (const r of found.values()) {
    if (!hasUsage(r)) { out.skipped++; continue; }
    const had = stored.get(r.meta.id);
    // A linked key is kept for good. A `none` key the owner retracted stays retracted. A live `none` key moves to the launch the
    // rollout now matches (its launch reached the ledger after the first import): the linked key is written first, then the `none`
    // key is retracted, so a run cut short between the two is finished by the next import and the run never counts twice.
    const link = had?.linked ?? (had?.none === 'retracted' ? 'none' : linkOf(r));
    const { prompts, ...snapshot } = snapshotFromTranscript({ firstTs: r.meta.timestamp, lastRecordAt: r.lastAt ?? r.meta.timestamp, records: r.records, effort: effortFor(r), complete: !r.torn, torn: r.torn,
      last_uuid: null, branch: r.meta.branch, messages: r.messages, anon: r.anon }, { session: r.meta.id, agent_id: link, agent_type: 'codex', capture: 'codex-import', host: 'codex', repo: owner, now });
    if (ingestDispatch(owner, snapshot, { index }).result === 'ingested') out.imported++; else out.skipped++;
    if (link !== 'none' && had?.none === 'live') unlink(r.meta.id);
  }
  return out;
}
