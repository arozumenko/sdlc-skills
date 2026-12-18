// STDLIB ONLY. The plan-link check: what a top-level Agent/Task dispatch or Codex launch from a session that is linked to no open
// plan gets, by the profile setting `planLink`. The budget hook calls it (hooks/budget-hook.mjs); "linked" is decided there, with
// the same readers it uses for the budget (`sessionRun`, then `bindByBranch`, which applies lib/associate.mjs).
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { profilePath, sessionPath } from './paths.mjs';

export const PLAN_LINK_MODES = ['off', 'warn', 'require'];
/** The mode of a project whose profile does not set one. The only place the default is written. */
export const PLAN_LINK_DEFAULT = 'warn';
/** `session set --none` writes this `bound_by`: the session dispatches outside any plan on purpose. */
export const NONE_BOUND_BY = 'none';
const LIST_CAP = 15;
const DEFAULT_CLI = '.claude/skills/delivery-monitor/scripts/delivery.mjs';

/** The profile's mode, or the default when there is no profile or it sets none. Throws when the profile cannot be read or the
 * value is not one of PLAN_LINK_MODES: the caller fails open and says why. */
export function planLinkMode(repo) {
  let profile;
  try { profile = JSON.parse(readFileSync(profilePath(repo), 'utf8')) ?? {}; } catch (e) { if (e.code === 'ENOENT') return PLAN_LINK_DEFAULT; throw new Error(`profile unreadable: ${String(e.message).split('\n')[0]}`); }
  const v = profile.planLink;
  if (v === undefined) return PLAN_LINK_DEFAULT;
  if (!PLAN_LINK_MODES.includes(v)) throw new Error(`profile planLink must be one of ${PLAN_LINK_MODES.join(', ')}`);
  return v;
}

/** The profile problem with a planLink value, or null (used by `profile set`). */
export const planLinkProblem = (v) => (PLAN_LINK_MODES.includes(v) ? null : `profile.planLink must be one of ${PLAN_LINK_MODES.map((m) => `"${m}"`).join(', ')}`);

/** True when the session was told to dispatch outside any plan (`session set --none`). Throws when its file is unreadable. */
export function deliberatelyUnlinked(repo, host, session) {
  const file = sessionPath(repo, host, session);
  if (!existsSync(file)) return false;
  return JSON.parse(readFileSync(file, 'utf8'))?.bound_by === NONE_BOUND_BY;
}

/** This skill's CLI as the project can run it: its own copy when it lives inside the repo, else the default install place. */
export function cliPath(repo) {
  const rel = relative(repo, fileURLToPath(new URL('../delivery.mjs', import.meta.url))).split('\\').join('/');
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : DEFAULT_CLI;
}

/** The text a warning (one line) or a refusal (several lines) carries: the open plans, the command that links the session, and the
 * escape. */
export function planLinkMessage(repo, mode, open) {
  const cli = cliPath(repo), runs = open.map((r) => r.run);
  const shown = runs.slice(0, LIST_CAP).join(', ') + (runs.length > LIST_CAP ? `, … and ${runs.length - LIST_CAP} more (delivery.mjs plan list)` : '');
  const link = `node ${cli} session set <campaign>/<run>`;
  const escape = `node ${cli} session set --none --reason "<why>"`;
  if (mode === 'warn') return `plan-link: this session is linked to no open delivery plan, so its dispatches are not attributed. Open plans: ${shown}. Link it: ${link}. Dispatching outside any plan on purpose: ${escape}.`;
  return [`plan-link: this session is linked to no open delivery plan, so it may not start agents (profile planLink is "require").`,
    `Open plans (${runs.length}): ${shown}`, `Link it: ${link}`, `A plan not registered yet: node ${cli} plan register --from <plan.md> --id <token>, then link.`,
    `Dispatching outside any plan on purpose: ${escape} (the reason is recorded).`].join('\n');
}
