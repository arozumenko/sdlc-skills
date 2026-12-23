# Changelog

All notable changes to this repository are listed here, newest first.
Each line is one merged pull request.

The version in `package.json` and the plugin manifests is `0.3.12`, tagged `v0.3.12`.
Earlier states are pinned by commit, as `MAINTENANCE.md` describes.

## 0.3.12 - 2026-12-23

Install it with `npx --allow-git=all github:arozumenko/sdlc-skills#v0.3.12 init …`.

### Changes that need attention when you update

- `delivery-monitor`: cost warnings are on by default in Claude Code. The user sees them at the end of a turn as `Stop says: Cost
  warning from the delivery monitor`. "Stop" is Claude Code's name for the end of a turn; the warning does not stop work.
  `"stepBudget": "off"` in the profile silences them.
- `delivery-monitor`: work on Opus 5.6 and Sonnet 5.6 counted as USD 0. It now has a price, also in reports about past work, so a
  planned task on these models can reach its warning or its stop.
- `delivery-monitor`: since 0.3.11 a report no longer imports Codex runs, which `report --assess` did in 0.3.10. A project that uses
  Codex runs `delivery.mjs backfill --codex` itself, for example before each report. That brings in the cost. Which change the run
  worked on is a declaration of its own: `link`.

### Added

- `delivery-monitor`: one warning when an agent run, a main session or a planned task passes its limit. The limits are
  `budgetDefaultUsd` (10) for an agent run, `budgetSessionUsd` (250) for a main session on one plan, and the upper end of the
  planned range for a task (times `budgetSoftMultiplier`). The agent hears it at its next tool call, the main session at its next
  launch of an agent, and the user at the end of the next turn, each once. `status` shows a warning that neither of the last two has
  seen, for seven days. The refusal of a task far over its range stays as it was.
- `delivery-monitor`: a plan accepts any factory the project has installed or named in its profile, and records and budgets its
  agents. Before, it accepted five fixed names and left out the agents of `product-management` and `security-testing`. An existing
  plan changes only when someone runs `plan roster` or registers a new version of it; name all its factories again with
  `--factories` then. Agents given with `--roster` or `--agents` must match the longer list. 0.3.11 can share such a plan and keeps
  the agents it knows.
- `delivery-monitor`: `status`, `doctor` and the plan commands say when an agent is claimed by two factories or an install record
  cannot be read, and `plan roster` names the agents it removes. `WARN ROSTER-UNMAPPED` is gone.
- `delivery-monitor`: prices of `claude-opus-5-6` and `claude-sonnet-5-6`.

## 0.3.11 - 2026-12-23

Install it with `npx --allow-git=all github:arozumenko/sdlc-skills#v0.3.11 init …`.

### Changes that need attention when you update

- `delivery-monitor`: it no longer commits, pushes or sets up a telemetry repository. A project that relied on the automatic push
  commits the files itself. On a new install git ignores the step and diagnostic files; `install-hooks.mjs --records shared`
  makes them committable. In existing installs they stay committable. This holds on every host, and with tracking off.
- `delivery-monitor`: `report --trace` replaces `report --assess`. For one release `--assess` takes its old flags and prints the new
  report. A script that reads the old rows has to change.
- After the update, run `delivery.mjs backfill --links` once. It links older work from the transcripts and git logs that are still on
  disk. Both expire, and what is gone cannot be linked later.

### Added

- `delivery-monitor`: each step records which commits and pull requests it worked on, with the proof, its role and its factory, also
  without a plan. `links --list` shows them by change; `backfill --links` does the same for transcripts still on disk.
- `delivery-monitor`: `report --trace` shows which factory wrote or took part in each merged change, what all steps cost by factory and phase,
  and what the records cannot show. It gives facts and no verdict. `link` lets a project's own script record work the monitor cannot see.
- `delivery-monitor`: price of `gpt-6.3-astra`.
- Installer: `.agents/sdlc-skills.lock.json` names the factory and version of each role it writes, per host. A role file a run
  leaves alone keeps what was recorded before, so an older install is complete after `init --update`.
- Installer: an install with scout ends with "Next: ask the scout agent to map this project" until `.agents/profile.md` exists. `--all`
  names the external skills it does not fetch and prints the command that adds them.

### Changed

- Installer: `init delivery-tracking on|off` changes delivery tracking and installs nothing. Hooks removed by hand stay removed,
  an unrelated install does not touch them, and the installer no longer runs the project's copy of the hook installer. A factory can
  set `deliveryTracking: false`; `test-automation` does, so installed alone it does not track.
- `feature-development`: the project manager and tech lead use the monitor only when delivery tracking is on.
- `feature-development`: developer roles follow the project's own docs on stack, libraries and build commands. These never lift the
  role's device or simulator rules.
- Scout creates a tracker entry only after a yes. Mapping a project again keeps the answers already recorded.

### Fixed

- `delivery-monitor`: a task renamed more than once keeps its cost, budget, calibration and done events.
- `delivery-monitor`: a task that is reopened and finished again counts as finished, with its first and last completion. It fell back
  to planned.
- `delivery-monitor`: a session set to run outside any plan is no longer bound to a plan by its branch.
- Scout: its guide is installed on every host, and it recognises Copilot and Codex teams, whose agents are single files.
- Installer: `init fix-copilot` runs as documented and keeps the user's own files. Each Copilot agent names its own persona file.
- The four Appium skills follow their new folders upstream.

## 0.3.10 - 2026-12-19

Install it with `npx --allow-git=all github:arozumenko/sdlc-skills#v0.3.10 init …`.

### Added

- `feature-development`: team rule "Fixing a bug: check the siblings". Before finishing a fix, look for other places with the same
  defect; fix them if the brief allows it, otherwise list each one in the reply so it can be filed. Eval case `E18-sweep-siblings`.
- `feature-development`: team rule "A check that saw nothing must not pass". A check, guard, audit or test filter fails when its
  input is empty and says what was empty. Eval case `E19-empty-check`.
- `feature-development`: team rule "A failed read must show on every view". A view never stays on Loading when its read failed or
  hangs, every view reading the same state is checked, and a later successful read clears the failure. Eval case `E21-stale-state`.
- `evals`: `--builder claude|codex` and `--effort`; a case can set `"builder": "codex"` to run its brief through `codex exec`.

## 0.3.9 - 2026-12-18

Install it with `npx --allow-git=all github:arozumenko/sdlc-skills#v0.3.9 init …`.

### Added

- `delivery-monitor`: `delivery.mjs plan check <campaign> [<ref>] [--json]`, a read-only check that a board or CI step can run
  before a task starts. Exit 0 when an open plan of the campaign has the ref as an item, 3 when the campaign has no open plan,
  4 when the plan is open but the ref is not an item. The caller decides whether 4 blocks.
- `delivery-monitor`: `report --assess` shows a by-cause total for the R1 and R9 miss lists and a by-reason total for R2.

### Docs

- `delivery-monitor`: the profile is shared by every worktree, so `profile set` changes the live settings even when it runs from a
  branch's worktree.

## 0.3.8 - 2026-12-18

Install it with `npx --allow-git=all github:arozumenko/sdlc-skills#v0.3.8 init …`.

### Changes that need attention when you update

- `delivery-monitor`: a PR linked only by an item ref in its title (such as `M1` or `T1.4`) now also needs its plan's campaign in
  the PR branch or title. A PR whose branch or title matches items in more than one plan is not linked. Done events that
  `backfill --pr` inferred earlier count only if the same rules still pick their plan and item. R1 and R9 can fall in a project
  whose PR titles carry short refs only. Each PR that no longer links shows cause `no-campaign` or `ambiguous`.

### Added

- `delivery-monitor`: `report --assess` gives each R1/R9 miss a `cause` and a reason that reports what the store shows. That is an
  unpriced step on the item, or recorded steps sharing the PR's branch that are bound to no plan, bound to the plan but on no item,
  or on other items. The R2 section lists the sessions bound to no plan.

## 0.3.7 - 2026-12-18

Install it with `npx --allow-git=all github:arozumenko/sdlc-skills#v0.3.7 init …`.

### Fixes

- `delivery-monitor`: run from a linked worktree that sits inside the main checkout's folder (such as
  `.claude/worktrees/<name>`), `install-hooks.mjs --doctor` no longer reports wired hooks as missing, and install no longer
  wires the hooks into the worktree's copy. A project that installed from such a worktree should check its
  `.claude/settings.json`: hook commands must not point under the worktree.

## 0.3.6 - 2026-12-18

Install it with `npx --allow-git=all github:arozumenko/sdlc-skills#v0.3.6 init …`.

### Changes that need attention when you update

- `delivery-monitor`: when a project has an open plan, a session not linked to one now gets a one-line warning on each agent
  start or Codex launch, with the open plans and the command to link (`delivery.mjs session set <campaign>/<run>`). Nothing is
  blocked. Set `planLink` in the profile to `"off"` to silence it, or to `"require"` to refuse such dispatches.

### Added

- `delivery-monitor`: the `planLink` profile setting (`off`, `warn` by default, `require`), checked by the existing budget hook.
  `session set --none --reason "<why>"` marks a session that dispatches outside any plan on purpose and keeps the reason.
  `install-hooks.mjs --doctor` prints the mode.

## 0.3.5 - 2026-12-16

Install it with `npx --allow-git=all github:arozumenko/sdlc-skills#v0.3.5 init …`.

### Fixes

- `delivery-monitor`: Codex runs on `gpt-6.2-sol` and `gpt-6.2-astra` now have a price. Before, `report --assess`
  counted their steps as untraced in R7.

## 0.3.4 - 2026-12-13

Install it with `npx --allow-git=all github:arozumenko/sdlc-skills#v0.3.4 init …`.

### Fixes

- `delivery-monitor`: `doctor` and `report --assess` no longer run out of memory on a project with a long sub-agent
  transcript history. They keep only the agent ids from each transcript, not its contents, and now finish on a
  3.9 GB history under a 1 GB heap. The `NODE_OPTIONS=--max-old-space-size` workaround is no longer needed.

## 0.3.3 - 2026-12-13

Install it with `npx --allow-git=all github:arozumenko/sdlc-skills#v0.3.3 init …`.

### Changes that need attention when you update

- `delivery-monitor report --assess` now treats only `chore`, `docs` and `ci` PR titles as housekeeping by default.
  A project that also relied on `board`, `ledgers` or `tokenomics` adds them with `housekeepingTypes` in its profile
  (`delivery.mjs profile set --from <file>`). Without that, those PRs count in R1 and R9.
- `--target codex`: agent files now use `_` in the agent name (Codex no longer accepts `-`) and carry no `model` line,
  so they run on the caller's model. Reinstall the Codex target to pick this up.

### Added

- `delivery-monitor`: the `housekeepingTypes` profile setting, a list of extra PR title types left out of R1 and R9.
- `init doctor`: when the Codex target is installed, a warning if Codex does not trust the project folder (it then
  ignores `.codex/`) or if `AGENTS.md` is over Codex's read limit.

### Fixes

- `--target codex`: agents spawn on current Codex. Agent instructions defer to the project's `AGENTS.md`, `CLAUDE.md`
  and task brief, and the agent-start hook runs in the project folder.
- `--target codex` with the Claude target also installed: Codex agents read the Claude copy of each skill instead of
  installing a second copy.

## 0.3.2 - 2026-12-03

Install it with `npx --allow-git=all github:arozumenko/sdlc-skills#v0.3.2 init …`. `delivery-monitor` records every
agent step with its cost and time, and reports the evidence for EPAM Level 4 and Advanced over a period.

### Changes that need attention when you update

- `init` and `init --update` now wire the `delivery-monitor` tracking hooks by default for a Claude target that has
  the skill, and print one notice line. Opt out with `--no-delivery-tracking`; the choice is remembered.
- In a linked git worktree, `init` does not wire the `delivery-monitor` hooks, because that would edit the main
  checkout's settings. It prints the command to run in the main checkout instead.
- `delivery-monitor` now records the main Claude session, and the Codex runs that Claude starts (read by
  `backfill --codex`), so `spend` totals rise. Task costs, budget checks and calibration still count sub-agent dispatches only.
- The installer writes `.agents/sdlc-skills.lock.json`: the installed version, the `--exclude` list and the
  delivery tracking choice.
- `--exclude <ids>` skips agents or skills on this and later runs. It never deletes what is already installed.

### Added

- `delivery-monitor`: each main-session step also stores when a person typed and when the agent worked, as time
  intervals only (no text, no name); `report --assess` sums them into the human share of active time at 2, 5 and
  15 minute caps.
- `delivery-monitor`: two default USD limits for steps without a plan range, `budgetDefaultUsd` (10) and
  `budgetSessionUsd` (250) in the profile. They are reported, never enforced at runtime.
- `delivery-monitor report --assess --since <iso> --until <iso>`: a Markdown evidence report for EPAM Level 4 and Advanced over
  a period of at most one month. It imports Codex runs first.
- `delivery-monitor report --assess` leaves merged PRs out of R1 and R9 when their title starts with `board`, `chore`,
  `ledgers`, `tokenomics`, `docs` or `ci` (then `:` or `(`) and no done event names them, and lists them. A mission
  counts as done only when it has its own done event or all its non-cancelled tasks are done.

### Fixes

- `delivery-monitor`: a sub-agent stop with no transcript is a once-per-agent diagnostic, not a `gap` record.
- `delivery-monitor`: a folder inside a git submodule (such as `.agents/telemetry`) now counts as the project that
  contains it. Before, a hook run from there looked for its plan in the submodule's git directory, found none, and
  could write a stray ledger under `.git/modules`.
- `delivery-monitor`: the Codex launch detector follows the command's shell structure: `codex exec` inside a subshell or
  after other commands, a `cd` on an earlier line, `$VAR` folders set in the command and `$PWD`. Heredoc text is not a
  launch. A folder it cannot work out is recorded as unknown instead of as a wrong path.
- `delivery-monitor`: a run counts once in every total: a main-session message replayed under a second plan key, and a
  Codex run left under both its `none` and its linked key, are counted on one key only.
- `delivery-monitor`: install-hooks refuses an explicit `--repo` whose ledger belongs to another checkout (a linked
  worktree or a submodule), instead of writing that checkout's settings.

### Known limits

- A Codex child imported while its parent rollout was unreadable keeps the parent's replayed responses (rare).
- Hooks in a linked worktree of a `--separate-git-dir` repository are not supported.

## 0.3.1 - 2026-11-23

Install it with `npx github:arozumenko/sdlc-skills#v0.3.1 init …`. Three fixes found while the first tagged version
was rolled out to two projects.

### Changes that need attention when you update

- npm 12 (it ships with Node 26) refuses a package fetched from git, so `npx github:arozumenko/sdlc-skills …`
  stops with `EALLOWGIT` under npm's default setting. Add `--allow-git=all` after `npx`. The fix hints of
  `init doctor` and the commands in `init --help` now carry the flag; `README.md`, `MAINTENANCE.md` and
  `AGENTS.md` have a note. npm 11 accepts the flag too.
- `install-hooks.mjs --help` of `delivery-monitor` and `tokenomics` prints the usage. Before, it ran an install.
  An unknown argument is refused (#135).
- The `delivery-monitor` price table had Fable 5.1 cache reads at four times the published price (#136). The
  spend report, task costs, the budget check and calibration price the recorded token usage with the current
  table, so after the update their figures for past Fable 5.1 dispatches are lower by the cache-read part, and
  the next `calibrate` moves the cells built from them. The cost stored in each ledger event is not rewritten.

### Known limits

The limits of 0.3.0 below still hold. New or changed:

- The install commands in the factory, agent and skill READMEs and in `docs/onboarding/` still show the form
  without `--allow-git=all`.
- The `delivery-monitor` price table does not model the higher Claude Haiku 5.5 rates for a prompt over 100,000
  tokens, so such a request is under-priced.
- A nested `Agent` call made by a subagent that `delivery-monitor` found unbudgeted is not checked against the
  budget.

### November 2026

- Release 0.3.1: version, changelog, npm 12 install note (#137, 2026-11-23)
- delivery-monitor: price table matches the published list (Fable 5.1 cache reads, two missing models) (#136, 2026-11-23)
- Hook installers honour --help, tech-lead leaves task estimates out, budget hook reads the ledger only when it must (#135, 2026-11-23)

## 0.3.0 - 2026-11-23

The first tagged version. Install it with `npx github:arozumenko/sdlc-skills#v0.3.0 init …`.

118 merged pull requests since `0.2.0`, 2026-04-23 to 2026-11-22, plus this release.

### Changes that need attention when you update

- `init --update` keeps local work (#131). In a git project, an installed agent or skill that git reports as
  changed is kept and listed under "NOT updated". That includes one that was installed and never committed, unless
  it is identical to a copy this installer ships. Commit first, or pass `--force`, which replaces without a backup.
  An item git cannot restore (no git, or an ignored path) is copied to a backup folder and then replaced. Two
  exceptions: a symbolic link there is kept, unless it is the link a `--symlink` install made into the
  installer's cache, which is replaced; and content identical to a copy this installer ships is replaced
  without a backup.
  Seeded folders are create-only: files are added, never removed or overwritten.
- The installer refuses to run with the home directory or the package itself as the project root (#127).
- The hook installers of `delivery-monitor` and `tokenomics` stop with an error on a settings file that does not
  parse, and write nothing (#128, #129). Before, they replaced the file.
- `delivery-monitor` reports: the heading `## DORA` is now `## DORA (task-level proxies)`, and the budget denial
  says "budget guard threshold" where it said "budget cap" (#129).
- `delivery-monitor plan register` prints `WARN ROSTER-EMPTY` on stderr when no agent of a mapped factory is
  installed (#133).
- The generated Cursor, Codex and Copilot marketplaces no longer list the 30 external skills (#130). Those entries
  pointed at folders that do not exist in this repository. The installer still fetches the external skills.

### Known limits

Installer

- The 30 external skills are not pinned. The installer fetches each one from the branch `skills.json` names for it
  (a moving branch such as `main`) at install time, so two installs of `v0.3.0` on different days can differ in
  those skills.
- A failed fetch of an external skill does not fail the install. The run prints `! skill <id> (external fetch
  failed)`, still ends with `Done`, and exits 0, so the install can be incomplete. Read the output.
- The installer keeps no record of what it installed. `--update` uses git as its baseline, and only the project's
  own repository: an item inside a nested repository counts as changed and is kept until `--force`.
- When git cannot restore an item (a project without git, or an ignored path), an update that replaces a changed
  item first copies it to `.sdlc-skills-backup/<date-time>/`. Nothing prunes these folders. `--force` skips the
  backup. A symbolic link in that position is kept, not replaced, except the link a `--symlink` install made
  into the installer's cache.
- An installed skill includes its tests and fixtures.
- CI runs the tests on one current Node release. `engines.node` says `>=18`; versions 18 to 22 are not tested.

Telemetry

- `delivery-monitor` captures dispatches and enforces the budget on Claude Code only. A dispatch from another
  host is never refused.
- The `delivery-monitor` budget is a best-effort guard, not a ceiling and not a security control. It counts
  subagent dispatches only and it fails open: when it cannot evaluate, the call goes through. Most such failures
  show as `BUDGET check: OFF` in `status`, but not all leave a trace, and the `OFF` line clears by age (7 days),
  not by repair. The skill's `SKILL.md` lists the full limits.
- The DORA figures of `delivery-monitor` are task-level proxies, and every spend total covers subagent
  dispatches only.
- `delivery-monitor` has a role map for three of the five factories. `product-management` and
  `security-testing` register with `WARN ROSTER-UNMAPPED`: the dispatch hook records no task transitions for
  their agents and the budget guard does not check them. Their usage is still captured for spend. Record their
  transitions with the CLI.
- `tokenomics` meters cost with one pinned version of `ccusage`, downloaded through `npx` at capture time unless a
  binary is configured. It syncs only where `.agents/telemetry` is an initialised submodule, so a capture in a
  linked git worktree without one stays in that worktree. Its `SKILL.md` lists the limits of the sync lock.
- Two other scripts fall back to an unpinned `@latest` download when no local binary is given:
  `efficiency-audit/scripts/usage-rollup.mjs` (`ccusage`) and `visual-testing/scripts/visual-diff.mjs`
  (`reg-cli`).

### November 2026

- delivery-monitor: budget cache written by rename and rebuilt when torn; warn on an empty roster (#133, 2026-11-22)
- evals: the E16 grader runs the agent's tests on every Node version (#132, 2026-11-22)
- installer: --update keeps local work (create-only seeds, git-aware replace, backups) (#131, 2026-11-22)
- ci: run tests on every pull request; marketplaces list only sources that exist (#130, 2026-11-22)
- delivery-monitor: honest budget guard, visible check state, safer hook install (#129, 2026-11-22)
- tokenomics: never commit a conflicted merge, never replace an unparseable settings file, pin ccusage (#128, 2026-11-22)
- installer: refuse unsafe roots, warn on inferred targets, complete Codex installs (#127, 2026-11-22)
- delivery-monitor: install-hooks never writes or wires outside its target (#126, 2026-11-22)
- delivery-monitor: per-task USD budget check with in-run subagent stop (#125, 2026-11-20)
- delivery-monitor: report shows task costs and judges estimates by effort band (#124, 2026-11-19)
- delivery-monitor: calibration learns from every attributed dispatch, counted once (#123, 2026-11-19)
- docs: stop tracking four working notes that hold private paths and project names (#122, 2026-11-18)
- delivery-monitor: generic wording for consumer names in comments and tests (#121, 2026-11-18)
- delivery-monitor: keep a log of session binding and plan file writes (#120, 2026-11-18)
- delivery-monitor: spend attributes dispatches the ledger never saw (#119, 2026-11-18)
- delivery-monitor: spend counts a dispatch unpriced only when no side prices it (#118, 2026-11-18)
- delivery-monitor: tests pass in an installed copy and under load (#117, 2026-11-18)
- delivery-monitor: capture every dispatch and count spend once (#116, 2026-11-18)
- delivery-monitor: plan register rebuilds the effort calibration itself (#115, 2026-11-17)
- manual-qa: test-run-lead keeps runners in the foreground and flags case drift (#114, 2026-11-17)
- manual-qa: native Android through plain adb; agents stop assuming a web app (#113, 2026-11-17)
- delivery-monitor: DORA change failure rate and time to restore, flow efficiency, time blocked (#112, 2026-11-14)
- delivery-monitor: credit a dispatch to the task its description names, not the role's own task (#111, 2026-11-14)
- Installer: unclosed factory block no longer eats project text; stray START reported on every run (#110, 2026-11-14)
- Cost estimates learn only from fully measured tasks (delivery-monitor) (#109, 2026-11-13)
- init --update: add the factory block that CLAUDE.md is missing (#108, 2026-11-13)
- Revert #106 (learning loops spec + increment 1) (#107, 2026-11-13)
- Learning loops: spec + increment 1 (publish policy, text policy, calibration contract) (#106, 2026-11-13)
- Learn task cost estimates from past work (delivery-monitor calibration) (#105, 2026-11-12)
- Stop repeating the same instructions in CLAUDE.md and AGENTS.md (#104, 2026-11-11)
- Show agents the lessons that match their task, not just the newest ones (#103, 2026-11-10)
- factory blocks: role-filtered stack sections; delivery ownership in the skill; tracker wording (#102, 2026-11-10)
- product-management: fix the security-scan findings (W008, W011) (#101, 2026-11-09)
- feature-development: add release-engineer (Dora) with release and recovery skills (#100, 2026-11-07)

### October 2026

- init doctor: re-land #90 on main (it merged into its stacked base, not main) (#97, 2026-10-27)
- feature-development: review strategy (blocking call, fix-round cap, risk-routed lineup); E10R round-cap eval (#96, 2026-10-26)
- feature-development: wait on slow steps in one bounded call; E17-slow-step eval (#95, 2026-10-26)
- feature-development: one task per subagent; delivery-monitor flags resumed agents that cross tasks (#94, 2026-10-26)
- Correct eval measurement and clarify evidence/contract grading (#93, 2026-10-25)
- Extend evals for evidence, contract context and async failures (#92, 2026-10-24)
- Fix false retry counts for long commands and paths (#91, 2026-10-24)
- init doctor: read-only, offline install health check (#90, 2026-10-19)
- init: warn when a non-interactive factory install selects every dev role; accept --agents all (#89, 2026-10-19)
- evals: land E13 untraced claims on main (#87 merged into its stacked base) (#88, 2026-10-12)
- evals: E13 untraced claims (QA verdicts that state more than the evidence shows) (#87, 2026-10-12)
- hooks: keep the newest MEMORY.md entries when the index is over budget (#86, 2026-10-12)
- evals: canary on answer-key files, pass^k, pinned tool versions, private held-out suites (#85, 2026-10-12)
- ci: validate bundle skills and fix Claude marketplace paths after the factories/ rename (#84, 2026-10-12)
- evals: behaviour and cost evals for feature-development against the real installed factory (#83, 2026-10-11)
- feature-development: preload only what qa-engineer and js-dev use on every task (#82, 2026-10-11)
- hooks: cap Claude Code hook context under its 10,000-character limit (#81, 2026-10-11)
- delivery-monitor: attribute hook dispatches by owning role first; add retract (#80, 2026-10-09)
- delivery-monitor: reject a done sha that predates the item's dispatch; document no-commit done (#79, 2026-10-08)
- Let the project decide whether role memory is committed; skip installed.test outside the source repo (#78, 2026-10-08)
- delivery-monitor: bind the registering session, flag finished open plans, positional run args (#77, 2026-10-08)
- delivery-monitor: stop diagnostics-only commits, bind sessions by branch, add PR-mode backfill (#76, 2026-10-06)

### September 2026

- fix(init): --update refreshes every installed factory block in AGENTS.md/CLAUDE.md (#75, 2026-09-25)
- docs(security-testing): onboarding guide and persona names (Rasmus, Ilse, Vera) (#74, 2026-09-25)
- delivery-monitor: cycle time, cadence and estimate-vs-actual for harness delivery (M1 + HTML report) (#73, 2026-09-18)
- feat: security-testing bundle (minimal) — threat-led, evidence-first security testing team (#72, 2026-09-18)
- feat(manual-qa): quality-evals skill — self-benchmark test-runner/test-author against your own app (#70, 2026-09-12)

### August 2026

- fix(manual-qa): test-author defers to spec on acceptance-criteria input (#69, 2026-08-27)
- docs: manual-qa audit capability + designer design-skill uplift (#67, 2026-08-21)
- feat(test-automation): TA v2 — three-agent roster, coverage contract, manual-qa composition (on the factories layout) (#66, 2026-08-21)
- refactor: rename bundles → factories + adopt FACTORY.md catalog schema (#65, 2026-08-21)
- fix(manual-qa hooks): stop publishing a floor as the bill (#63, 2026-08-20)
- feat(designer): adopt impeccable quality gate + design-story presentation uplift (#62, 2026-08-17)
- feat(designer): UI/UX designer role + screen-specs web target + visual-testing skill (#61, 2026-08-16)
- fix(hooks): deliver SOUL.md on every host — it never reached Claude or Codex (#60, 2026-08-16)
- feat(agents): make independent tool calls go out in parallel (#59, 2026-08-16)
- fix(product-management): repair the hypothesis contract and reconcile the pipeline docs (#58, 2026-08-14)
- fix(product-management): enforce artifact production + discovery mechanics (#57, 2026-08-13)
- fix(manual-qa): fall back to `npx -y ccusage` when ccusage isn't installed (#56, 2026-08-13)
- feat(manual-qa): add Orchestrator composition section to tokenomics HTML report (#55, 2026-08-11)
- feat(test-automation): batch pipeline hardening + scoping and cost skills (#54, 2026-08-10)
- Shared memory + knowledge-curation skills; seed a cross-role knowledge layer (#52, 2026-08-09)
- feat(feature-development): add android-dev ("Dan") persona + external-skill registry guard (#51, 2026-08-06)
- Add product-management bundle — Product Owner discovery pipeline (#50, 2026-08-06)

### July 2026

- fix(manual-qa): async-dispatch metrics fixes + full tokenomics parity in bundle (#49, 2026-07-31)
- feat(manual-qa): metrics-collection hooks + tokenomics export/HTML report (#48, 2026-07-22)
- feat(test-automation): universalize bundle, add efficiency-audit skill, harden onboarding docs (#47, 2026-07-13)

### June 2026

- fix(microsoft-365): default to browser auth-code flow to pass Conditi… (#46, 2026-06-19)
- Bundles-as-source: bundles own their agents/skills (remove canonical mirror + sync) (#45, 2026-06-11)
- Merge team-web + team-ios into one feature-development bundle (#44, 2026-06-11)
- refactor(bundles): rename web-qa → manual-qa (#43, 2026-06-11)
- feat(web-qa): mobile testing as a skill — session grouping, Appium & device-farm validated (#40, 2026-06-11)
- Interactive installer + per-host MCP setup (from onetest-ai/qa-agent) (#42, 2026-06-10)
- Copilot/VS Code context injection via hooks + Codex installer fixes (#41, 2026-06-10)

### May 2026

- feat(bundles): materialize bundle mirrors as real copies via sync script (#38, 2026-05-28)
- feat(bundles): bundle-local skills + symlink pattern for complete bun… (#37, 2026-05-28)
- chore(web-qa): de-enumerate Playwright tool names in agent bodies (#36, 2026-05-27)
- TA orchestrator-slot migration: move playbook to skill (#35, 2026-05-27)
- Add BUNDLE.md catalog descriptors + make web-qa lead orchestrate (#33, 2026-05-27)
- Test Automation process hardening (#30, 2026-05-27)
- docs(bundles): restore missing Quick start heading (#29, 2026-05-27)
- Add session-retrospective skill — assisted reinforcement from past sessions (#28, 2026-05-27)
- Hook-based memory/context injection + multi-runtime plugin & install support (#26, 2026-05-27)
- Cleanup batch a (#25, 2026-05-27)
- Add web-qa test-sizer agent + size analytics (#24, 2026-05-27)
- Cleanup Batch A — mechanical agent/skill review fixes (#23, 2026-05-26)
- Remove Octobots integration — collapse to single host-native mode (#22, 2026-05-26)
- Retitle web-qa roster: orchestrator → test-run-lead + consistent role names (#21, 2026-05-26)
- Add explicit metadata.author to all agents and skills (#19, 2026-05-26)
- Add test-automation bundle — salvage Tal (PM+tech-lead orchestrator) from PR #15 (#18, 2026-05-26)
- docs(README): document web-qa bundle, new skills, and externals (#17, 2026-05-26)
- Team bundles + stack-matched agents/skills (#16, 2026-05-26)
- Add vividus skill — JBehave-based BDD framework (#12, 2026-05-16)
- atlassian-content: add Jira Server/DC and Confluence Server support (#11, 2026-05-16)
- Add microsoft/playwright-cli external skill (#10, 2026-05-16)
- Fix tdd external-skill fetch path (#9, 2026-05-11)

### April 2026

- xray-testing: smoother creds onboarding (.env auto-load, `config set`, --issue-id bypass) (#8, 2026-04-30)
- Add tosca-automation skill — TOSCA Cloud full lifecycle (#7, 2026-04-24)
- Add test-automation pipeline — agents, skills, routing, escalation, onboarding (#6, 2026-04-24)
- Scout + project-seeder overhaul — PR sampling, project-systems, tool wiring, role overrides, deployment-mode, SOUL rollout (#5, 2026-04-24)
- Add xray-testing skill — Cloud GraphQL + Server REST + stdlib Python CLI (#4, 2026-04-24)
- Add atlassian-content skill — Jira ADF + Confluence storage format authoring (#3, 2026-04-24)
- Installer: Copilot CLI flatten + fix-copilot + external skills + conditional skills-inventory injection (#2, 2026-04-24)
- feat: ship RULES.md with each dev agent for octobots dispatch rules (#1, 2026-04-23)

## 0.2.0 - 2026-04-14

- Version set to `0.2.0` in `package.json` and the plugin manifests (commit `3886f29`).
