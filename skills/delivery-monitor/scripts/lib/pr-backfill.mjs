// STDLIB ONLY. PR-mode backfill (spec §6.7): `done` from merged GitHub PRs, no git history needed. Same F14 gates as the git path.
// Accepted PRs: (1) base == source_epoch.integration_ref, head associates to a task or mission item (mission = landing evidence);
// (2) base associates to a MISSION item and head to a TASK item whose parent is that mission (task PR into a mission branch).
// Starts are never inferred; PR creation is time_to_merge's clock (metrics.md), not first_commit.
import { execFileSync } from 'node:child_process';
import { makeObservation } from './events.mjs';
import { associate, campaignOf } from './associate.mjs';
import { cliError } from './paths.mjs';

const FIELDS = 'number,title,headRefName,baseRefName,createdAt,mergedAt,mergeCommit,url';
/** gh's --limit; a list this long may be truncated, so the CLI must not reconcile (retract) against it. */
export const PR_LIMIT = 1000;
const ghExec = (cmd, args, repo) => execFileSync(cmd, args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, timeout: 60000 });
/** Not filtered by --base: task PRs merge into mission branches, so base is judged per PR in acceptPr. `exec` is injectable for tests.
 * `search` (a gh search query such as `merged:>=2026-11-01`) narrows the list; `backfill --pr` passes none. */
export function readMergedPrs(repo, { exec = ghExec, search = null } = {}) {
  let out; try { out = exec('gh', ['pr', 'list', '--state', 'merged', '--limit', String(PR_LIMIT), '--json', FIELDS, ...(search ? ['--search', search] : [])], repo); } catch (e) { throw cliError('USAGE', `gh pr list failed (${String(e.message).split('\n')[0]}); use --from-json <file> offline`); }
  let prs; try { prs = JSON.parse(out); } catch { throw cliError('USAGE', 'gh pr list did not return JSON'); }
  if (!Array.isArray(prs)) throw cliError('USAGE', 'PR list must be a JSON array');
  return prs;
}

/** `{item, landing, how}` | `{stacked: {head, base}, how}` | `{note, how}`. A PR whose head is a mission and whose base is ANOTHER mission's
 * branch is a stacked mission merge (resolved to a landing in derivePrObservations, which sees the whole PR set). `how` is the head's
 * association step (alias, branch_map, title), or on a refusal `ambiguous`, `no-campaign` or null. `known`: every plan's campaign. */
export function acceptPr(run, p, { known = [] } = {}) {
  const integ = run.source_epoch?.integration_ref;
  const label = `PR #${p.number} (${p.headRefName} -> ${p.baseRefName})`;
  const h = associate(run, { head: p.headRefName, title: p.title, known });
  if (p.baseRefName === integ) return h.items.length === 1 ? { item: h.items[0], landing: h.items[0].level === 'mission', how: h.how, note: null } : { item: null, how: h.how, note: `${label}: ${h.note ?? 'no association'}; skipped` };
  const b = associate(run, { head: p.baseRefName, levels: ['mission'] });
  if (b.items.length !== 1) return { item: null, how: null, note: `${label}: base is neither ${integ} nor a plan mission branch; skipped` };
  const t = associate(run, { head: p.headRefName, title: p.title, levels: ['task'], known });
  if (t.items.length === 1) return t.items[0].parent_item_id === b.items[0].item_id ? { item: t.items[0], landing: false, how: t.how, note: null } : { item: null, how: null, note: `${label}: task ${t.items[0].ref} is not a child of mission ${b.items[0].ref}; skipped` };
  const m = associate(run, { head: p.headRefName, title: p.title, levels: ['mission'], known });
  if (m.items.length === 1 && m.items[0].item_id !== b.items[0].item_id) return { item: null, stacked: { head: m.items[0], base: b.items[0] }, how: m.how, note: null };
  const why = t.note ? t : m;
  return { item: null, how: why.how ?? null, note: `${label}: ${why.note ?? 'head does not associate to a task or another mission'}; skipped` };
}

/** A plan takes a PR only when the merge falls in the plan's time: its source_epoch [from, until) and, for a closed plan, before it
 * closed (updated_at, as attribution's runsInScope reads it). Without this a plan from months ago takes any later PR. */
export const ofItsTime = (run, p) => {
  const at = Date.parse(p.mergedAt), from = Date.parse(run.source_epoch?.from ?? ''), until = Date.parse(run.source_epoch?.until ?? ''), closed = run.status === 'closed' ? Date.parse(run.updated_at ?? '') : NaN;
  return !(at < from) && !(at >= until) && !(at >= closed);
};
const EXPLICIT = new Set(['alias', 'branch_map']);
/** The one plan that takes a PR, shared by `report --assess` and `backfill --pr`. Every plan of the PR's time is asked (acceptPr); an
 * explicit association (alias, branch_map) outranks a title one; associations in more than one plan at the same strength link
 * nothing (`cause: 'ambiguous'`). Completion is not checked. `integration` replaces every plan's integration_ref (assess passes
 * the default branch). Returns `{run, item, landing, stacked, how}` or `{run: null, cause, note}` with cause `ambiguous` (plus
 * `plans` when several plans match), `no-campaign` or `no-item`; `results` holds every plan's acceptPr answer. */
export function resolvePr(runs, p, integration = null) {
  const known = [...new Set(runs.map(campaignOf).filter(Boolean))];
  const results = runs.filter((run) => ofItsTime(run, p)).map((run) => ({ run, a: acceptPr(integration ? { ...run, source_epoch: { ...(run.source_epoch ?? {}), integration_ref: integration } } : run, p, { known }) }));
  const hits = results.filter((x) => x.a.item || x.a.stacked), strong = hits.filter((x) => EXPLICIT.has(x.a.how)), pool = strong.length ? strong : hits;
  if (pool.length === 1) return { run: pool[0].run, ...pool[0].a, results };
  if (pool.length > 1) return { run: null, cause: 'ambiguous', plans: pool.map((x) => x.run.run), note: `matches items in ${pool.length} plans: ${pool.map((x) => `${x.run.run} ${(x.a.item ?? x.a.stacked.head).ref}`).join(', ')}`, results };
  const why = (how) => results.filter((x) => x.a.how === how).map((x) => `${x.run.run}: ${x.a.note.replace(/^PR #\d+ \([^)]*\): /, '').replace(/; skipped$/, '')}`);
  for (const cause of ['ambiguous', 'no-campaign']) { const ns = why(cause); if (ns.length) return { run: null, cause, note: ns.join('; '), results }; }
  return { run: null, cause: 'no-item', note: null, results };
}

/** `runs`: every registered plan (listRuns); a PR yields a record only when resolvePr picks `run`. Defaults to `run` alone. */
export function derivePrObservations({ run, runs = [run], prs, since = null, cutoff = null, now = Date.now() }) {
  const notes = [];
  const from = run.source_epoch?.from ? new Date(run.source_epoch.from).toISOString() : null, until = run.source_epoch?.until ? new Date(run.source_epoch.until).toISOString() : null;
  const cut = cutoff ? new Date(cutoff).toISOString() : null, sinceIso = since ? new Date(since).toISOString() : null;
  const ok = (at) => (!from || at >= from) && (!until || at < until) && (!cut || at < cut);
  const afterSince = (at) => !sinceIso || at >= sinceIso;
  const merged = prs.filter((p) => p && p.mergedAt && !Number.isNaN(Date.parse(p.mergedAt))).map((p) => ({ ...p, at: new Date(p.mergedAt).toISOString() })).sort((a, b) => a.at.localeCompare(b.at) || a.number - b.number);
  let skippedOutsideEpoch = 0;
  const eligible = merged.filter((p) => { if (ok(p.at)) return true; skippedOutsideEpoch++; return false; });
  const all = runs.some((r) => r.run === run.run) ? runs.map((r) => (r.run === run.run ? run : r)) : [...runs, run];
  const mine = (p) => {
    const r = resolvePr(all, p), label = `PR #${p.number} (${p.headRefName} -> ${p.baseRefName})`;
    if (r.run?.run === run.run) return r;
    if (r.plans) return { item: null, note: `${label}: ${r.note}; skipped` };
    if (r.run) return { item: null, note: `${label}: linked to ${r.run.run} (${r.how}), not ${run.run}; skipped` };
    return r.results.find((x) => x.run.run === run.run)?.a ?? { item: null, note: `${label}: merged outside the plan's time; skipped` };
  };
  const cls = eligible.map((p) => ({ p, a: mine(p) }));
  const mk = (p, item, at, sha, extra) => makeObservation({ user: null, host: 'git', plan: run.run, item_id: item.item_id, ref: item.ref, level: item.level, event: 'done', at, transition_id: `${item.item_id}/done/episode-1`, source: 'git', source_record_id: `pr:${p.number}`, basis: 'observed', raw: p.title ?? null,
    meta: { pr: p.number, git_sha: sha, version: run.version, head_ref: p.headRefName, base_ref: p.baseRefName, ...extra } }, { now });

  // Stacked missions: PRs that carry a mission's branch onward, keyed by that (head) mission. Main-bound ones have no `stacked`.
  const onward = new Map();
  for (const c of cls) { const head = c.a.stacked ? c.a.stacked.head : c.a.item?.level === 'mission' && c.p.baseRefName === run.source_epoch?.integration_ref ? c.a.item : null; if (head) onward.set(head.item_id, [...(onward.get(head.item_id) ?? []), c]); }
  // Lands at the first onward PR merged AFTER this one (a PR merged into a branch that had already moved on never rode along), followed
  // transitively to a PR into integration_ref. Landing time = max along the chain. `seen` is a cycle guard.
  const landing = (c, seen = new Set()) => {
    const { p, a } = c, B = a.stacked.base, label = `PR #${p.number} (${a.stacked.head.ref} -> ${B.ref})`;
    if (seen.has(p.number)) return { note: `${label}: stacked-mission cycle; no landing` };
    seen.add(p.number);
    const all = onward.get(B.item_id) ?? [], q = all.find((x) => x.p.at > p.at && x.p.number !== p.number);
    if (!q) return { note: all.some((x) => x.p.number !== p.number) ? `${label}: merged after ${B.ref} had already moved on (PR #${all.find((x) => x.p.number !== p.number).p.number}); did not land via that chain` : `${label}: base mission ${B.ref} has no merged PR onward; chain never reaches ${run.source_epoch?.integration_ref}` };
    if (!q.a.stacked) return { at: q.p.at > p.at ? q.p.at : p.at, pr: q.p };
    const r = landing(q, seen); return r.note ? { note: `${label}: ${r.note.replace(/^PR #\d+ \([^)]*\): /, '')}` } : { at: r.at > p.at ? r.at : p.at, pr: r.pr };
  };

  const cand = [];
  for (const c of cls) {
    if (c.a.stacked) {
      const r = landing(c); if (r.note) { notes.push(r.note); continue; }
      if (!ok(r.at)) { skippedOutsideEpoch++; continue; }
      cand.push({ p: c.p, item: c.a.stacked.head, at: r.at, sha: r.pr.mergeCommit?.oid ?? null, extra: { stacked_into: c.a.stacked.base.ref, landing_pr: r.pr.number, landing: true } });
    } else if (c.a.item) cand.push({ p: c.p, item: c.a.item, at: c.p.at, sha: c.p.mergeCommit?.oid ?? null, extra: { landing: c.a.landing } });
    else notes.push(c.a.note);
  }
  cand.sort((x, y) => x.at.localeCompare(y.at) || x.p.number - y.p.number);
  const records = [], done = new Set();
  for (const x of cand) {
    if (done.has(x.item.item_id)) { notes.push(`later merge PR #${x.p.number} for ${x.item.ref} needs explicit reopen evidence (M2); skipped`); continue; }
    done.add(x.item.item_id);
    if (!afterSince(x.at)) { notes.push(`first completion PR #${x.p.number} for ${x.item.ref} is before --since ${sinceIso}; no done record emitted this run`); continue; }
    records.push(mk(x.p, x.item, x.at, x.sha, x.extra));
  }
  return { records, notes, skippedOutsideEpoch };
}
