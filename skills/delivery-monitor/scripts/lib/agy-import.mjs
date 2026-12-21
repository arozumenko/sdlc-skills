// STDLIB ONLY. agy runs that Claude starts with `agy --print … --output-format json > <agy dir>/<hex>.json`. Before the run, the
// PreToolUse hook records the launch (`recordLaunch`, cli `agy`) with the bare name of its output file; the name is reserved by that
// record. After the run, `importAgy` reads each launch's file and writes one `agy:<claude session>:<launch tool_use_id>` snapshot.
// Run by `backfill --agy`, `report --assess` and `report --runs`; not on every Stop.
//
// WHITELIST: usage.input_tokens, usage.output_tokens, usage.cache_read_tokens, usage.thinking_tokens and num_turns, each a
// non-negative safe integer. The reply (`response`) is parsed with the rest of the object and never copied.
// Units. agy's `input_tokens` excludes cache reads: input = input_tokens; cache_read = cache_read_tokens; cache_write = 0;
// output = output_tokens. Thinking tokens are not added (no billing evidence); the count is kept in the snapshot's `agy` facts.
import { appendFileSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { readRaw, resolveObservations } from './events.mjs';
import { effortOf, ingestDispatch, readDispatches, snapshotFromTranscript } from './dispatches.mjs';
import { deliveryDir, nowIso, resolveOwnerRepo, retryBusy, sha256, whoAmI, withLock } from './paths.mjs';

/** The opaque name of an output file: the coordinator makes up 16 to 64 hex characters. */
export const AGY_NAME = /^[0-9a-f]{16,64}\.json$/;
export const AGY_MAX_BYTES = 8 * 1024 * 1024;
/** One folder for every repo on the machine, outside all of them, as Codex and Claude keep their session files. */
export const defaultAgyDir = (env = process.env) => (env.DELIVERY_AGY_DIR ? resolve(env.DELIVERY_AGY_DIR) : join(homedir(), '.cache', 'delivery-monitor', 'agy'));
const LAUNCH = /^agy-launch:([^\s:/\\]+):([^\s:/\\]+)$/;
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** An agy launch: a hook `dispatched` observation with `meta.launch` and an `agy-launch:` id. */
export const isAgyLaunch = (o) => o?.event === 'dispatched' && o.source === 'hook' && object(o.meta?.launch) && LAUNCH.test(String(o.source_record_id));
/** The effort an agy model id states as its suffix (`gemini-helium-high` → `high`), else null. */
export const agyEffort = (model) => /-(low|medium|high)$/.exec(String(model ?? ''))?.[1] ?? null;
/** A `--model` value as it may reach the ledger: an id, nothing else. */
export const agyModel = (v) => (typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(v) ? v : null);

/** A path as the file system spells it: the deepest part that exists is resolved. */
const physical = (p) => {
  let head = resolve(p), tail = '';
  for (;;) {
    try { return join(realpathSync(head), tail); } catch { /* resolve the parent */ }
    const up = dirname(head); if (up === head) return resolve(p);
    tail = join(basename(head), tail); head = up;
  }
};
/** The git work tree a path is in (a folder on its physical path holding `.git`), else null. */
const workTreeOf = (p) => { for (let d = physical(p); ; d = dirname(d)) { if (existsSync(join(d, '.git'))) return d; if (dirname(d) === d) return null; } };
/** Why the folder cannot hold agy output, or null: it must be outside every git work tree (checked on its physical path, before
 * anything is made), a real directory (not a symlink) owned by the current user with no group or other permissions. `create`: an
 * absent folder is made with mode 0700. */
export const IN_WORK_TREE = 'folder inside a git work tree';
export function agyDirProblem(dir, { create = false } = {}) {
  if (workTreeOf(dir)) return IN_WORK_TREE;
  let st;
  try { st = lstatSync(dir); } catch (e) {
    if (e.code !== 'ENOENT') return `folder unreadable (${e.code})`;
    if (!create) return 'folder missing';
    mkdirSync(dir, { recursive: true, mode: 0o700 }); st = lstatSync(dir);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return 'folder is not a real directory';
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return 'folder not owned by the current user';
  if (st.mode & 0o077) return 'folder open to group or others (needs mode 0700)';
  return null;
}
/** The output names every agy launch in the ledger reserves, active or retracted. */
export const reservedAgyNames = (repo) => new Set(readRaw(repo).lines.map(({ rec }) => rec).filter((r) => LAUNCH.test(String(r.source_record_id)) && typeof r.meta?.launch?.out === 'string').map((r) => r.meta.launch.out));

/** One output file → `{ hash, usage, thinking, turns, mtime }`, or `{ state: 'missing' | 'unreadable', why }`. A regular file (no
 * symlink) inside the folder, at most 8 MiB, holding exactly one complete JSON object. */
export function readAgyOutput(dir, name) {
  if (!AGY_NAME.test(name)) return { state: 'unreadable', why: 'not an opaque output name' };
  try { return readOpen(dir, name); } catch (e) { return e.code === 'ENOENT' ? { state: 'missing', why: 'no output file' } : { state: 'unreadable', why: `output file unreadable (${e.code ?? 'error'})` }; }
}
function readOpen(dir, name) {
  // Non-blocking, so a FIFO in the folder cannot hold the import; no symlink is followed.
  const fd = openSync(join(dir, name), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  let buf, st;
  try {
    st = fstatSync(fd);
    if (!st.isFile()) return { state: 'unreadable', why: 'not a regular file' };
    if (st.size > AGY_MAX_BYTES) return { state: 'unreadable', why: 'larger than 8 MiB' };
    if (dirname(realpathSync(join(dir, name))) !== realpathSync(dir)) return { state: 'unreadable', why: 'outside the agy output folder' };
    buf = Buffer.alloc(st.size); let n = 0, k;
    while (n < buf.length && (k = readSync(fd, buf, n, buf.length - n, n))) n += k;
    buf = buf.subarray(0, n);
  } finally { closeSync(fd); }
  if (!buf.length) return { state: 'missing', why: 'empty output file' };
  let j; try { j = JSON.parse(buf.toString('utf8')); } catch { return { state: 'unreadable', why: 'not one complete JSON object' }; }
  if (!object(j) || !object(j.usage)) return { state: 'unreadable', why: 'no usage object' };
  const n = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null), u = j.usage;
  const got = { input: n(u.input_tokens), output: n(u.output_tokens), cache_read: n(u.cache_read_tokens), thinking: n(u.thinking_tokens), turns: n(j.num_turns) };
  if (Object.values(got).some((v) => v === null)) return { state: 'unreadable', why: 'a usage counter is not a non-negative integer' };
  return { hash: sha256(buf), usage: { input: got.input, output: got.output, cache_write: 0, cache_write_1h: 0, cache_read: got.cache_read }, thinking: got.thinking, turns: got.turns, mtime: st.mtimeMs };
}

/** A diagnostic once per launch and state, in the hook's diagnostics file shape; checked and written under the ledger lock, so two
 * importers write it once. */
function noteOnce(repo, slug, kind, session, tool, detail, now) {
  const dir = deliveryDir(repo);
  try { retryBusy(() => withLock(repo, () => {
    for (const f of existsSync(dir) ? readdirSync(dir).filter((x) => /^diagnostics-.*\.jsonl$/.test(x)) : []) {
      for (const line of readFileSync(join(dir, f), 'utf8').split('\n')) { try { const d = JSON.parse(line); if (d.kind === kind && d.session === session && d.agent_id === tool) return; } catch { /* not a record */ } }
    }
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, `diagnostics-${slug}.jsonl`), `${JSON.stringify({ at: nowIso(now), kind, session, agent_id: tool, detail })}\n`);
  })); } catch { /* best effort */ }
}

/** Imports the output file of every active agy launch that has one. The snapshot starts at the launch (a report period follows
 * launch time) and ends at the file's last write. The file's sha256 is compared and the snapshot inserted under the store lock: the
 * same content is `skipped`, a different one is a `conflict` (diagnostic `agy-output-conflict`; the first import stands). Present
 * only when not zero: `missing` (no file, or empty), `unreadable` (see `readAgyOutput`, or an unusable folder), `conflict`, and
 * `untracked` (launches recorded with no output file to read); each has its `agy-output-<state>` diagnostic. A retracted key stays retracted. Each run retries every launch. */
export function importAgy(repo, { agyDir = defaultAgyDir(), now = Date.now() } = {}) {
  const owner = resolveOwnerRepo(repo), out = { imported: 0, skipped: 0 }, tally = (k) => { out[k] = (out[k] ?? 0) + 1; };
  const launches = resolveObservations(owner).active.filter(isAgyLaunch);
  if (!launches.length) return out;
  const folder = agyDirProblem(agyDir), tombstones = readDispatches(owner).tombstones;
  let slug = null; const note = (state, session, tool, why) => noteOnce(owner, slug ??= whoAmI(owner).slug, `agy-output-${state}`, session, tool, why, now);
  for (const o of launches) {
    const [, session, tool] = LAUNCH.exec(o.source_record_id), name = o.meta.launch.out, key = `agy:${session}:${tool}`;
    if (typeof name !== 'string') { tally('untracked'); note('untracked', session, tool, 'launched with no verified output file'); continue; }
    if (tombstones.has(key)) { out.skipped++; continue; }
    const got = folder ? { state: folder === 'folder missing' ? 'missing' : 'unreadable', why: folder } : readAgyOutput(agyDir, name);
    if (got.state) { tally(got.state); note(got.state, session, tool, got.why); continue; }
    const model = agyModel(o.meta.launch.model), start = Date.parse(o.meta.launch.at);
    const { prompts, ...snapshot } = snapshotFromTranscript({ firstTs: o.meta.launch.at, lastRecordAt: nowIso(Math.max(start, got.mtime)), records: 1, effort: effortOf(agyEffort(model)), complete: true, torn: false,
      last_uuid: null, branch: null, messages: { [`agy:${tool}`]: { model: model ?? '(unknown)', ...got.usage } }, anon: { records: 0, usage: {} } }, { session, agent_id: tool, agent_type: 'agy', capture: 'agy-import', host: 'agy', repo: owner, now });
    const r = ingestDispatch(owner, { ...snapshot, agy: { content_sha256: got.hash, thinking_tokens: got.thinking, num_turns: got.turns, model } }, { expectHash: got.hash });
    if (r.result === 'ingested') out.imported++;
    else if (r.result === 'conflict') { tally('conflict'); note('conflict', session, tool, 'the output file changed after its first import; the first import stands'); }
    else out.skipped++;
  }
  return out;
}
