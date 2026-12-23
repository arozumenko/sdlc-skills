// STDLIB ONLY. Git's own local log of a folder: the commits made there and the branch switches, each with its time. It is the
// evidence for what a command did; what a command printed is not.
import { existsSync } from 'node:fs';
import { git, gitOrThrow } from './git.mjs';

const MADE = { commit: 'commit', 'commit (initial)': 'commit', 'commit (amend)': 'amend', 'commit (merge)': 'merge', revert: 'commit' };

/** The log of the folder's HEAD, oldest first, or of `branch` when its folder is gone (from any folder of the repository):
 * `[{sha, at, action, subject, made, branch}]`. `made` is set for an entry that created a commit ("commit", "amend", "merge");
 * `branch` is the one checked out then, null when there was none. Null when there is no log to read. */
export function folderLog(dir, branch = null) {
  if (!dir || !existsSync(dir)) return null;
  const text = gitOrThrow(dir, ['reflog', 'show', '--date=unix', '--format=%H%x1f%gd%x1f%gs%x1f%s', branch ? `refs/heads/${branch}` : 'HEAD', '--']);
  if (text == null) return null;
  const entries = text.split('\n').filter(Boolean).map((line) => {
    const [sha, when, message = '', subject = ''] = line.split('\x1f'), cut = message.indexOf(': '), action = cut < 0 ? message : message.slice(0, cut);
    const made = MADE[action] ?? (/^merge /.test(action) && !/: Fast-forward/.test(message) ? 'merge' : null);
    return { sha, at: Number(/@\{(\d+)\}$/.exec(when)?.[1]) * 1000, action, subject, made, detail: cut < 0 ? '' : message.slice(cut + 2) };
  }).filter((e) => Number.isFinite(e.at)).reverse();
  if (branch) return entries.map((e) => ({ ...e, branch }));
  // Newest to oldest: the branch checked out now, then each switch says which one was left.
  let current = git(dir, ['symbolic-ref', '-q', '--short', 'HEAD']);
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i], move = /^moving from (\S+) to (\S+)$/.exec(e.detail);
    e.branch = current;
    if (e.action === 'checkout' && move) current = /^[0-9a-f]{40}$/.test(move[1]) ? null : move[1];
  }
  return entries;
}

const listed = (dir, ...range) => (git(dir, ['log', '--no-merges', '--max-count=500', '--format=%H%x1f%at%x1f%s', ...range, '--']) ?? '').split('\n').filter(Boolean).map((l) => { const [sha, ...rest] = l.split('\x1f'); return { sha, key: rest.join('\x1f') }; });
/** Pairs commits by author time and subject, which a rebase or a pick keeps. One that fits several is left out. */
function paired(from, to) {
  const once = (list) => { const m = new Map(); for (const c of list) m.set(c.key, m.has(c.key) ? null : c.sha); return m; };
  const a = once(from), b = once(to);
  return [...a].filter(([key, sha]) => sha && b.get(key) && b.get(key) !== sha).map(([key, sha]) => [sha, b.get(key)]);
}

/** `[[old, new]]`: which commit replaced which, by an amend or a rebase in `log` (folderLog), or by a cherry-pick of one of
 * `known`. */
export function replacedCommits(dir, log, known = []) {
  const pairs = [], picks = [];
  for (let i = 0; i < log.length; i++) {
    const e = log[i];
    if (e.made === 'amend' && i > 0) pairs.push([log[i - 1].sha, e.sha]);
    else if (e.action === 'cherry-pick') picks.push(e.sha);
    else if (/^(?:rebase|pull\b.*rebase|pull --rebase).*\(start\)/.test(e.action) && i > 0) {
      let j = i; while (j + 1 < log.length && /^(?:rebase|pull)/.test(log[j].action) && !/\((?:finish|abort)\)/.test(log[j].action)) j++;
      if (/\(finish\)/.test(log[j].action)) pairs.push(...paired(listed(dir, log[i - 1].sha, `^${e.sha}`), listed(dir, log[j].sha, `^${e.sha}`)));
      i = j;
    }
  }
  if (picks.length && known.length) pairs.push(...paired(listed(dir, '--no-walk', ...known.slice(0, 200)), listed(dir, '--no-walk', ...picks.slice(0, 200))));
  return pairs;
}
