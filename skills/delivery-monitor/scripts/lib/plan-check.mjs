// STDLIB ONLY. `plan check <campaign> [<ref>]`: whether work about to start has an open registered plan, and whether its ref is an
// item of it. Read-only: a board or CI step runs it before a task starts and decides itself whether a missing item blocks.
import { loadRunsChecked } from './attribution.mjs';
import { cliError } from './paths.mjs';

const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.trim().toLowerCase() === b.trim().toLowerCase();

/** `{result: 'ok' | 'no-plan' | 'no-item', campaign, ref, runs}`. A plan belongs to the campaign when it is open and its campaign_id,
 * or its non-cancelled campaign item's ref, equals the campaign. Only each open plan's current items count. Throws RUN-UNREADABLE
 * (exit 2) when any plan file cannot be read, so a damaged catalogue never answers ok. */
export function planCheck(repo, campaign, ref = null) {
  let runs;
  try { ({ runs } = loadRunsChecked(repo)); }
  catch (e) { throw e?.exit ? e : cliError('RUN-UNREADABLE', String(e?.message ?? e).split('\n')[0]); }
  const mine = runs.filter((r) => r.status === 'open' && (same(r.campaign_id, campaign) || r.items.some((i) => i.level === 'campaign' && !i.cancelled && same(i.ref, campaign))))
    .sort((a, b) => a.run.localeCompare(b.run));
  const ids = mine.map((r) => r.run);
  if (!mine.length) return { result: 'no-plan', campaign, ref, runs: [] };
  if (ref == null) return { result: 'ok', campaign, ref, runs: ids };
  const has = mine.filter((r) => r.items.some((i) => (i.level === 'task' || i.level === 'mission') && !i.cancelled && same(i.ref, ref)));
  return has.length ? { result: 'ok', campaign, ref, runs: has.map((r) => r.run) } : { result: 'no-item', campaign, ref, runs: ids };
}
