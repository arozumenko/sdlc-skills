// STDLIB ONLY. Reads one whole Claude agent transcript: times, first message, follow-ups, usage, and whether the agent finished.
import { readFileSync } from 'node:fs';
import { usageRecord } from './transcript-usage.mjs';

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
export function parseTranscript(path, { onRecord = null } = {}) {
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
    onRecord?.(r);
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
