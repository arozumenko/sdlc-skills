// STDLIB ONLY. Links for steps that ran before links were recorded, from the transcripts still on disk.
import { statSync } from 'node:fs';
import { eachRecord } from './transcripts.mjs';
import { appendLinks, linksOn, readLinks, sameEvidence, storedLinks } from './links.mjs';
import { cliError } from './paths.mjs';
import { ShellRuns } from './shell-runs.mjs';
import { stepEvidence, worktreesOf } from './step-links.mjs';
import { transcriptFiles } from './transcript-backfill.mjs';

/** Runs the collector of the stop hook over every transcript, a session at a time. A worktree one agent of a session made is known
 * to the others. The factory of an old step is not guessed here: today's install record does not say what was installed then. */
export function backfillLinks(repo, { since = null, dryRun = false, env = process.env, now = Date.now() } = {}) {
  if (!linksOn(repo)) throw cliError('USAGE', 'links are switched off in this project (captureBranch is false in profile.json)');
  const { owner, sessions, unidentified, unreadable } = transcriptFiles(repo, env), counts = { steps: 0, added: 0, commits: 0, unidentified, unreadable, failed: 0 }, recorded = readLinks(owner).steps, stored = storedLinks(owner), cache = {};
  const from = since == null ? null : Date.parse(since);
  for (const { session, main, children } of sessions) {
    if (from != null && [main, ...children.map((c) => c.path)].every((p) => !p || !(statSync(p, { throwIfNoEntry: false })?.mtimeMs >= from))) continue;
    const read = (path, own = () => true) => { const shell = new ShellRuns(); let last = NaN; eachRecord(path, (r) => { if (own(r)) shell.add(r); const at = Date.parse(r.timestamp ?? ''); if (at > last || Number.isNaN(last)) last = at; }); if (shell.failed) counts.failed++; return { runs: shell.runs, last }; };
    const steps = [];
    for (const c of children) { try { steps.push({ step: c.key, role: c.role, ...read(c.path) }); } catch { counts.failed++; } }
    const ofMain = [...recorded.values()].filter((s) => s.step.startsWith(`claude:${session}:main.`));
    // The plan a session worked on is not known now: only what its hook recorded under one is there.
    if (main) try { steps.push({ step: `claude:${session}:main.unbound`, role: null, ...read(main, (r) => r.isSidechain !== true) }); } catch { counts.failed++; }
    const worktrees = steps.flatMap((s) => worktreesOf(s.runs)).sort((a, b) => a.at - b.at);
    for (const s of steps) {
      if (from != null && !(s.last >= from)) continue;
      try {
        let evidence = stepEvidence({ repo: owner, runs: s.runs, worktrees, cache, now, onPartial: () => { counts.failed++; } });
        if (s.role == null && s.step.includes(':main.')) { evidence = evidence.filter((e) => !ofMain.some((m) => m.step !== s.step && m.evidence.some((x) => sameEvidence(x, e)))); if (!evidence.length) continue; }
        counts.steps++; counts.commits += evidence.filter((e) => e.t === 'commit' && e.sha).length;
        if (appendLinks(owner, { step: s.step, role: s.role, capture: 'recovered', evidence }, { now, dryRun, stored })) counts.added++;
      } catch { counts.failed++; }
    }
  }
  return counts;
}
