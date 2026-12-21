---
name: delivery-monitor
description: Delivery monitor for harness work items — the cycle-time and cadence sibling of tokenomics. Registers a plan (campaign → mission → task) with ranged, human-accepted estimates, records dispatch/merge/cancel transitions into a git-committed event ledger (.agents/telemetry/delivery/), captures dispatch usage, backfills history from git or Claude transcripts, and reports cycle time, cadence, estimate accuracy and global spend. Use when the user asks "how fast are we delivering", "register the plan / estimates", "record that TASK-023 merged", "delivery report / status", "delivery spend / unattributed spend", "recover dispatches from transcripts", "enable delivery tracking", or "how good were our estimates". For cost per case use tokenomics; for sizing new work use automation-scoping.
license: Apache-2.0
compatibility: "Requires Node 18+ and git. Automatic dispatch capture on Claude Code only (wired by init by default; init --no-delivery-tracking switches it off); every other host records transitions with the CLI and the git backfill."
metadata:
  authors:
    - Daniel Sallai <daniel_sallai@epam.com>
  version: "0.5.0"
---

# delivery-monitor — cycle time, cadence, estimate vs actual

`tokenomics` answers *what did it cost*; this skill answers *how long did it
take and how did that compare with what we said*. It never guesses a number: an
estimate comes from the planner or from the project's own measured history
(calibration), a missing number is never defaulted, and every proxy is labelled
as a proxy.

## Quick start

```bash
# 1. Register the plan BEFORE the first dispatch (the tech-lead's plan file carries a ```json delivery-plan block). Inside Claude
#    Code this also binds the calling session (subagents included) to the run — prints `SESSION claude:<id> -> <run>`.
node .claude/skills/delivery-monitor/scripts/delivery.mjs plan register --from docs/superpowers/plans/<plan>.md --id reg-1
#    Before a task starts, a board or CI step can ask whether its campaign has an open plan with the task in it (read-only).
#    Exit 0 ok, 3 no open plan for the campaign, 4 plan open but the ref is not an item; the caller decides whether 4 blocks:
node .claude/skills/delivery-monitor/scripts/delivery.mjs plan check <campaign> [<task ref>] [--json]
# 2. Bind before dispatching so tasks receive their cost and cycle time (or use a branch that maps to exactly one item of
#    exactly one open run). Every available child transcript is captured even when unbound. A session that did not register binds itself:
node .claude/skills/delivery-monitor/scripts/delivery.mjs session set sec/run-1     # host/session default to CLAUDE_CODE_SESSION_ID
#    A session that dispatches outside any plan on purpose says so (recorded with its reason; see "Plan link" below):
node .claude/skills/delivery-monitor/scripts/delivery.mjs session set --none --reason "one-off audit"
#    Record transitions as they happen. A hook dispatch credited to the wrong item is withdrawn with `retract`. Its cost cannot be
#    moved (`event` cannot write `dispatch_ended`): the right item's cost then lacks it and is not flagged incomplete. Give that item
#    `event <ref> dispatched --at <iso>` only if it has no dispatched record yet:
node .claude/skills/delivery-monitor/scripts/delivery.mjs retract --agent <agent id> --plan sec/run-1 [--dry-run]   # or --observation <id>
node .claude/skills/delivery-monitor/scripts/delivery.mjs event TASK-023 done --sha <merge-sha> --id done-023
node .claude/skills/delivery-monitor/scripts/delivery.mjs event G12 done --sha <landing-sha> --id land-g12    # mission landing
node .claude/skills/delivery-monitor/scripts/delivery.mjs event INFRA-2 done --id done-infra-2    # landed no commit (infra, QA run, gate): no --sha, stamped now
#    A task cannot proceed until something else happens (another project, a human ruling, a dependency, a technical blocker
#    routed to someone else): blocked, with what it waits on in --note; when it resumes: unblocked
node .claude/skills/delivery-monitor/scripts/delivery.mjs event TASK-023 blocked --id blk-023-1 --note "waits on API team"
node .claude/skills/delivery-monitor/scripts/delivery.mjs event TASK-023 unblocked --id unblk-023-1
#    A bug is filed in your tracker and traced to the plan item that caused it: record it on that item (any id your tracker uses),
#    with the stage where it was found. When the fix lands, record the fix. These feed the task-level proxies for change failure
#    rate and time to restore.
node .claude/skills/delivery-monitor/scripts/delivery.mjs event TASK-023 defect_found --defect BUG-7 --found-stage qa [--severity major] [--found-by <who>] [--at <iso>]
node .claude/skills/delivery-monitor/scripts/delivery.mjs event TASK-023 defect_fixed --defect BUG-7 [--sha <fix merge sha>]
# 3. Fill in history that predates the ledger
node .claude/skills/delivery-monitor/scripts/delivery.mjs backfill --git --plan sec/run-1 --head <sha>
#    GitHub-merged work (squash/merge-commit PRs, task PRs into a mission branch): read merged PRs via gh, or offline from JSON
node .claude/skills/delivery-monitor/scripts/delivery.mjs backfill --pr --plan sec/run-1 [--from-json prs.json] [--since <iso>] [--dry-run]
#    Recover dispatch usage independently of any plan; this does not add task observations
node .claude/skills/delivery-monitor/scripts/delivery.mjs backfill --transcripts [--since <iso>] [--dry-run]
# 4. Claude Code hooks (init wires them; run by hand for the telemetry submodule)
node .claude/skills/delivery-monitor/scripts/install-hooks.mjs            # --remove undoes, --doctor checks
# 5. Read
node .claude/skills/delivery-monitor/scripts/delivery.mjs status
node .claude/skills/delivery-monitor/scripts/delivery.mjs spend [--since <iso>] [--until <iso>] [--by plan] [--json]
node .claude/skills/delivery-monitor/scripts/delivery.mjs doctor
node .claude/skills/delivery-monitor/scripts/delivery.mjs report [--json] [--html] [--out <f>] [--from-json <f>] [--since 2026-09-01] [--level task] [--class M]
#    EPAM Level 4 evidence (R1–R10, A1–A7), period ≤ one month; imports Codex and agy runs first
node .claude/skills/delivery-monitor/scripts/delivery.mjs report --assess --since <iso> --until <iso> [--declared <f>] [--prs-json <f>]
#    One row per sub-agent dispatch, Codex or agy run; imports Codex and agy runs first
node .claude/skills/delivery-monitor/scripts/delivery.mjs report --runs [--since <iso>] [--json] [--out <f>]
# 6. Optional: manually rebuild or inspect calibration (plan register rebuilds it automatically)
node .claude/skills/delivery-monitor/scripts/delivery.mjs calibrate [--dry-run] [--json] [--half-life 42]
# 7. Optional, once after upgrading: log the session and run files as they are now (not idempotent; --dry-run lists them)
node .claude/skills/delivery-monitor/scripts/delivery.mjs history snapshot [--dry-run]
```

**Dispatch capture and spend.** The hook captures every dispatch whose child transcript is available, before checking session
binding, an open plan or the role roster. The separate append-only store,
`.agents/telemetry/delivery/dispatches-<user>.jsonl` (`dispatch.v2`; readers also accept v1), holds usage and evidence keyed by
`claude:<session>:<agent>`. The compact store interns model names and stores five token counters in arrays, keyed by 12 hex characters of the message identity hash. Hook writes append one snapshot without scanning history; reducers deduplicate. Stable message identities are unioned across snapshots and token counters use their maximum,
so repeats and partial transcripts keep captured usage without counting a message twice. Anonymous usage is estimated
separately and marked `identity-uncertain`. Store capture leaves existing task observations, reports and calibration unchanged.

**Runs and effort.** `report --runs` lists each sub-agent dispatch, Codex run and agy run (not the main session): host, role, stage,
task, served model, effort, wall time (last record minus first), tokens, cost and the task's fix rounds at report time. Cost
is the `spend` cost; a run with an unpriced model shows `unpriced`, never $0. Effort is the reasoning effort the run asked
for. A Codex run takes it from its own turns (`mixed` when they differ; a child leaves out the parent turns it replays); an agy run from its
`--model` suffix. A
Claude sub-agent takes the Agent call's `effort`: an allowed call leaves a `.pending-effort-*` note that the stop hook removes
once the run is stored (notes older than a day are swept); a call that sets none ran at the session default, shown `default`.
Older records have no effort. A Codex run's stage comes from its `codex exec` prompt (`unknown` when the prompt is not on the
command line).

**agy runs (Claude Code).** A coordinator that starts a builder or reviewer with `agy --print` gets what `codex exec` gets: the
launch is recorded, plan-checked and budget-checked before the run, and the run's tokens are imported after it under an
`agy:<session>:<tool_use_id>` key. agy keeps no token counts on disk; the only source is the JSON it prints. So start one agy run
per Bash call, in this shape:

```bash
umask 077; agy --print "$(cat brief.md)" --model gemini-helium-high --output-format json > /Users/<you>/.cache/delivery-monitor/agy/<16 to 64 random hex>.json
```

- Only this shape is tracked: optional `umask 077;` (or `umask 077 &&`), then `agy` with words that are flags, flag values or one
  quoted prompt (`"$(cat <file>)"` allowed), and exactly one redirect, ` > /literal/absolute/path.json` (a space before `>`, no
  `.` or `..` segment in the path), as the last word. No other redirect (not even `2>`), no `#`, `$`, `~`, `;`, `&&` or `|` after
  it, no newline outside the quoted prompt. Any other command
  that starts agy with a print flag is not trackable and nothing is read from it: `planLink: "require"` refuses it with the
  shape, `"warn"` adds one line of context, `"off"` lets it run, recorded untracked.
- The output file is in the agy output folder: `$DELIVERY_AGY_DIR`, else `~/.cache/delivery-monitor/agy/`. A folder inside a
  git work tree (checked on its real path, also for `--agy-dir`) is refused in every mode. The hook makes the folder with mode
  0700; an existing folder must be a real directory owned by you with no group or other permissions. The name is opaque: 16 to
  64 hex characters you make up, then `.json`. Files are kept; nothing deletes them. They hold the whole reply, hence
  `umask 077`.
- Folder guard: any other Bash call whose text names the folder as a whole path (as configured, as its real path, or as `~/…`,
  `$HOME/…` or `${HOME}/…` under the home folder) is refused in every mode, bound session or not, `cat` and `ls` included. Read
  a reply with the Read tool, which the hook does not gate. The guard catches mistakes by a cooperating agent, not a deliberate
  attempt to get around it.
- The launch record reserves the name, for good: a launch into a name an earlier launch used (also a retracted one, also after
  the file is deleted), or into a file that already exists, is refused in every `planLink` mode, bound session or not. The
  launch is recorded only when every check allows the call, a subagent's own budget check included; when that budget evidence
  cannot be read, the check fails open on record (`budget-check-unavailable`) and the name is still reserved first. When the
  ledger stays locked or cannot be read, so the name cannot be reserved, the call is refused: run it again. The hook never creates the file, so
  `set -C` shells work.
- A proven breach of a trackable launch (no `--output-format json`, a descriptive name, another folder): `"require"` refuses
  with the shape, `"warn"` adds one line of context, `"off"` says nothing. A folder that fails its check (not a real directory,
  wrong owner or mode) writes one `agy-output-unchecked` diagnostic and the call proceeds. Such runs are recorded with no file
  and counted `untracked`, never priced. Two launches in one Bash call (any mix of Codex and agy) record nothing and write
  `builder-launch-ambiguous`; `"require"` refuses them. A budget refusal records no launch and reserves no name.
- `backfill --agy [--agy-dir <dir>]`, `report --assess` and `report --runs` import each launch's file: usage counters and turns
  only, never the reply. input = `input_tokens` (excludes cache reads), cache read = `cache_read_tokens`, output =
  `output_tokens`; thinking tokens are kept as a count, not priced. The run starts at its launch and takes its effort from the
  `--model` suffix (`-low`, `-medium`, `-high`), and its stage from the `--print` prompt (`unknown` when the prompt is read from
  a file). A file larger than 8 MiB is never read. Counts, each with its `agy-output-<count>` diagnostic once per launch:
  `missing` (no file or empty), `unreadable` (not exactly one JSON object, a bad counter, over 8 MiB, not a regular file in the
  folder, a folder that fails its check), `conflict` (the file changed after its first import; the first import stands),
  `untracked`.
- agy runs are in spend totals, `status` coverage (`agy unbudgeted=`, also per plan, by the launch's plan) and `report --runs`,
  never in a task's cost. They join their
  launch's plan and task, and the per-run default (`budgetDefaultUsd`) applies to each.
- Unpriced until verified: the price table has no Gemini entry until Google's billing confirms what each agy model id bills at;
  until then agy runs show `unpriced`. A project can add exact entries (`gemini-helium-high`, …) in its own `prices.json`.
- Not prevented: a process outside the hook (or a tool other than Bash) writing into a reserved file. A later change shows as `agy-output-conflict`; a write before the first import does not.

**Write history.** Every session binding write and run file write also appends one line to
`.agents/telemetry/delivery/history-<user>.jsonl` (`history.v1`). A line holds the file's kind and key, what wrote it, the time,
a short summary of the file as it was just before, and a short summary of the file as written. It is evidence, not a complete
record: a crash, two writers at the same time, or an older installed copy can leave a write unlogged. A history failure never
changes what a command or hook does. A command prints one `WARN history not recorded: <reason>` line on stderr. Nothing reads
the file yet. After upgrading, run `history snapshot` once to log the files as they are now.

`spend` works without a plan. Totals cover sub-agents, the main session (`main.*`), Codex runs (`codex:*`) and agy runs (`agy:*`); task costs,
budgets and calibration omit all three, as `spend`, `status` and the report say. It counts each dispatch once, using
the greater of captured usage cost and active legacy `dispatch_ended` usage cost, repriced with the current price table. Its classes are `item` (allocated to a task or other item),
`plan` (allocated without an item), and `not-in-ledger` (captured with no active allocation). Withdrawing an observation
removes that allocation; captured spend remains visible as unattributed. Output includes unpriced dispatches (including partly
priced ones), store/legacy discrepancies, inconsistent legacy allocations, observation conflicts and legacy starts without an end.
Anonymous estimates are shown apart from exact spend. Inputs include file hashes. The unattributed share is `(plan + not-in-ledger)
/ total` of subagent spend, null when zero; above 10% it prints `FLAG`.

`spend` appends an `ATTRIBUTION` block for dispatches outside the ledger. Exact task or mission refs in the description
win. The first brief is used only when the description has no matching refs. A standalone campaign code can restrict
matches to that campaign. Branch evidence can confirm text (`text+branch`) or resolve repeated refs (`branch-resolves-text`).
Several matching items in one run can yield `text-plan`. A branch match without text is `branch-only`, a heuristic.
`branch-plan` is also a heuristic. Refs found only in the first brief give `brief-only` or `brief-plan`, also heuristics,
unless the branch confirms them. Ambiguous or conflicting evidence stays unresolved. Retracted allocations stay
`legacy-withdrawn`, and conflicting allocations stay `legacy-conflict`. Active legacy keys keep their class without an invented owner.

Attribution uses the current catalogue, including today's names and task cuts. Cancelled items are excluded.
Work before `observation_start` is excluded. A closed run uses `updated_at` as an approximate end. Closing it again moves that end.
Incomplete captured refs cannot yield text attribution. A conflicting captured branch cannot yield branch attribution.
The `crossed` flag means a follow-up names another item in the same run. It does not split the spend.

`attributed_share` excludes the branch and brief heuristics. `attributed_share_incl_heuristic` includes them. Both use subagent spend; null if zero.
Use `--by plan` for recovered item and plan totals per run, plus project totals for legacy and unresolved spend.
JSON adds `attribution` and per-key decisions. If a run file cannot be read or fails validation, attribution is unavailable.
The base spend report still succeeds. Recovered spend is shown in `spend`, and `report` and calibration count it in task costs (see below).

The spend window selects **dispatches started in `[since, until)`** and includes their lifetime usage. Start time is the
earliest resolved legacy `dispatched` time, else the store's start. `unknown-start` keys are included only without a window.
`status` adds the same for dispatches started in the last seven days, even on `NO-PLAN` or `NO-EVENTS`.

`backfill --transcripts` scans the main checkout's Claude project transcripts (`$CLAUDE_CONFIG_DIR/projects`, else
`~/.claude/projects`), children first, then parents for enrichment and coverage. A failed child is isolated and counted as `failed=N`. It captures orphan children when their identity is corroborated by parent results, metadata, or their own records. Uncorroborated files count as unidentified. `--since`
selects children whose last record is at or after that time; `--dry-run` counts without writing. Repeating it is safe.
`doctor` reads coverage without writing: identifiable dispatches, in/missing from store, resolved/unresolved capture gaps (recorded by older versions),
interrupted calls, unreadable children, oldest transcript date. Missing transcripts remain unresolved gaps until captured.

To exclude a dispatch from all spend totals permanently, run
`delivery.mjs retract --dispatch claude|codex|agy:<session>:<id> --reason "<why>" [--dry-run]`. It appends a tombstone; later
captures of the key are ignored. Use the existing `--agent` or `--observation` mode to withdraw task allocations instead.
The profile (`.agents/telemetry/delivery/profile.json`) lives in the main checkout and is shared by every worktree, like the
ledger: `profile set` changes the live settings at once, even when it runs from a branch's worktree. To review a change first,
review the file you pass to `--from`.

Profile `captureRefs: false` disables identifier refs and follow-up refs; `captureBranch: false` disables branch evidence.
Both default to true. The capped identifier grammar can still capture sensitive identifiers.
Description text is stored only with the existing `capturePrompts: true` switch (default false).

**Plan link (Claude Code).** An unlinked session leaves its dispatches out of the cycle-time and cost reports. The budget hook
(the same PreToolUse hook, nothing more to install) checks every top-level Agent/Task dispatch and every Codex or agy launch through
Bash when the project has at least one open plan. The session is linked if it is bound to an open run, or if its branch maps to
exactly one item of exactly one open run (the rule `associate()` applies, and the hook binds the session by it). A subagent's own
tool calls are never checked: they inherit the binding. Profile setting `planLink` (default `"warn"`, written once as
`PLAN_LINK_DEFAULT` in `scripts/lib/plan-link.mjs`; `profile set` rejects any other value):

- `"off"`: nothing.
- `"warn"`: the call proceeds and the agent gets one line of context that lists the open plans and the command to link.
- `"require"`: the call is refused with the same list, the command, and the escape.

Link a session with `delivery.mjs session set <campaign>/<run>`, or register the plan first with `plan register`. A session that
dispatches outside any plan on purpose runs `delivery.mjs session set --none --reason "<why>"`: the session file and the write
history keep the reason, the session counts as deliberately unlinked, and neither the warning nor the refusal applies to it. The
check fails open: with an unreadable profile, session file or `planLink` value it lets the call proceed and writes one
`plan-link-unavailable` diagnostic per session. `install-hooks.mjs --doctor` prints `plan link: <mode>`.

**Task USD budget guard (Claude Code, best effort).** The budget is a best-effort guard, not a ceiling and not a spending
limit. It refuses tool calls when it can show that a task's recorded cost is over a threshold. Its limits:

- It fails open. When it cannot read its evidence (run files, events ledger, profile, price table, a live transcript), the
  work proceeds.
- It charges a task for its subagent dispatches only, never the orchestrating session.
- Two subagents working on the same task at the same time do not see each other's live spend. Each adds only its own live
  usage to the task cost recorded at its first tool call.
- A refused tool call is not verified on a real host to end all spending. The refused subagent still writes a final message,
  and the orchestrator continues.
- It judges the task's sub-agent cost. A `codex:` key (a Codex run imported by `backfill --codex [--codex-dir <dir>]` or `report --assess`)
  counts toward no task's cost. A `codex exec` launch that names a budgeted task is checked before it starts.
- It is not a security control. A subagent's transcript is the evidence for its own live usage, so a subagent that writes
  usage lines into its transcript raises its own task's cost. That can only refuse later work on that task, and a
  retraction removes it.

Leave task estimates empty in the plan block so `plan register` fills calibrated
USD ranges. Keep human effort in the board's `tokenomics.effort_days`. A missing calibration cell is a planning gap;
check `CALIBRATED ... no-cell=0` before dispatching. In-flight hours estimates remain valid and unbudgeted.

`init` wires the hooks; `install-hooks.mjs` re-wires them (only in a consumer project you may configure).
A settings file that does not parse is never replaced: install and `--remove` stop with `USAGE` (exit 2) and write nothing.
`--repo <root>` wins over the current folder and `CLAUDE_PROJECT_DIR`, and must name a repository root (a folder inside a
repository is refused). The hooks are always wired to the target's own copy of the skill; a target without one is refused.
PreToolUse checks Agent/Task dispatches before they start and subagents before each tool call. SubagentStop captures and
records crossings; it never refuses work. Task cost comes from `taskCosts`, including prior dispatches, fix rounds and
recovered attribution. In-run checks cache prior task cost once per agent and add incremental child-transcript usage.
The hook reads the events ledger, the profile and the prices only for a call that is budgeted. A subagent found unbudgeted
(a role outside the roster, a task without a USD range, a description that names no task) is remembered until it stops, so
its later tool calls cost one small file read; a change to the plan or to the dispatch's metadata makes the hook evaluate
it again.
At strictly more than the range's high end, `budget_exceeded` flags the task. At strictly more than three times high,
`budget_stopped` is recorded and the guard refuses the dispatch, or every later tool call of that running subagent that it
can evaluate, except its `SubagentHandback`: that call ends the run and carries the report, so the caller still learns what
ran and what was refused. The denial names the task, its cost and the threshold. The orchestrator treats the task as blocked and decides
the next action.

Profile settings `budgetSoftMultiplier` (default 1) and `budgetHardMultiplier` (default 3) are finite positive numbers;
hard must be at least soft. Crossings are recorded once per task/threshold, including across `supersedes.item_map`
renames. The first writer's `cost_at_crossing` stays unchanged. Details: `references/event-model.md`, "Budget events".
Unreadable evidence lets work proceed and writes one `budget-check-unavailable` diagnostic a session.
While the latest such diagnostic is at most 7 days old, `status` prints `BUDGET check: OFF since <time> — <reason>` and
`doctor` prints `budget check: OFF …` as a warning; otherwise both print `ok`. It clears 7 days after the last failure,
not on repair.

`status` adds BUDGET lines and `report --json` adds `budget`: resolved exceeded/stopped counts per open plan, and
lifetime coverage as dispatch counts and USD (`budgeted`, `all`, `unbudgeted`, `codex`). `status` also prints
`BUDGET guard: best effort, not a ceiling: …` with the limits above (`budget.guard` in JSON). Profile limits for steps with no plan range: `budgetDefaultUsd` (10) per sub-agent or Codex run,
`budgetSessionUsd` (250) per main-session segment. `report --assess` checks them; nothing at runtime does (the guard refuses only on a plan task range). The project total includes ownerless
work; a plan's coverage includes work allocated or attributed to that plan. Coverage ignores report window/item filters.
`report --assess` leaves housekeeping PRs out of R1 and R9: a title starting with `chore`, `docs` or `ci` (then `:` or `(`) that no done event names. A project adds its own title types with `housekeepingTypes` in the profile, for example `["board"]`.
`report --assess` links a PR to at most one plan (`resolvePr` in `scripts/lib/pr-backfill.mjs`, shared with `backfill --pr`). A ref in the PR title links only when the head or title also names the plan's campaign (the first segment of the run id); a branch alias or `branch_map` match needs no campaign and outranks a title match; matches in several plans link nothing. Each R1/R9 miss has a `cause`: `unpriced`, `plan-level`, `unbound`, `elsewhere` or `none` for a linked PR with no priced step on its item (the last four from stored steps whose recorded branch is the PR head: a hint to check, never a credit), and `ambiguous`, `not-done`, `no-campaign` or `no-item` for a PR not linked. R2 lists the period's steps bound to no plan by session (`unbound_sessions`).
Transient per-agent cursors are `.pending-budget-*.json` (ignored by the transient patterns), replaced
only by a rename; one that does not parse is treated as absent and the dispatch is evaluated again.

**Effort calibration (estimate → actual → calibrate).** On Claude Code the dispatch hook prices every finished subagent's tokens
per model (`references/prices.json`; a project `.agents/telemetry/delivery/prices.json` overrides it) and records the dollar cost
on `dispatch_ended`. A task's effort is its share of all its dispatches, fix rounds included. A task is left out of calibration and
of cost accuracy when the ledger shows a gap in its cost: one of its dispatches has no cost or an unpriced model; one of its
hooked dispatches never ended; a resumed agent's follow-up message named another task (the task of the first brief and every
task named are left out); or its earliest hooked dispatch is classified `review` or `fix` (the build is assumed to have run
where the hook did not record it). These checks catch only gaps the ledger shows: work that ran outside the hook after a hooked
build is not seen. `calibrate` prints how many landed tasks it left out and why (`LEFT-OUT …`); the full list of reasons is
in `references/plan-block.md`, "Calibrated estimates". `plan register` rebuilds the calibration from the ledger
for every new registration, before filling estimates. It turns the remaining landed tasks into
`.agents/telemetry/delivery/calibration.json`: per cell (`role|type|novel`, then coarser, then `all`) the p20/p50/p80 cost, the
return rate (rework, review returned, reopened) and per-model figures, recency-weighted (half-life 42 days), with effort
classes E1–E4 learned from the cost quartiles. `plan register` fills every task the plan leaves unestimated with the cell's
p20–p80 as a `usd` range with the p50 as `mid` (`tier: calibrated`, auto-accepted by `calibrate (auto)`) and its effort class.
The budget reads `high`, the p80. A table built before p20 existed gives p50–p80. `--no-calibrate` stops
the rebuild and new fills (a re-cut keeps earlier ones). Identical retries and `--dry-run` never rebuild.
With no samples, registration prints `CALIBRATION none:` and keeps any existing table.
`plan register` stops with `CALIBRATION-INVALID` (exit 2) if rebuilding cannot replace a broken existing table.
A table is broken if it cannot be read or parsed, has a malformed cell, or has a wrong `v`, `unit` or `min_n`.
`calibrate` stops with `PRICES-INVALID` (exit 2) when a price table cannot be read or has
an invalid model entry. `plan register` warns with `WARN PRICES-INVALID` and uses the existing table if available.
While prices are broken, the hook marks each dispatch unpriced (`<prices-unreadable>`), and `report` falls back to the
hook-time task costs (see "Task cost in the report"). An override entry replaces a
built-in model whole, so it needs all four rates (`input`, `output`, `cache_write`, `cache_read`); it may price a
`<model>#fast` id itself, otherwise fast mode is the base model at double every rate. A model id missing from the table is
unpriced, and its tasks are left out of calibration. When the table's `as_of` date (the override's when it has one, else the
built-in one) is more than 45 days old, `status` prints `PRICES stale: …` and `doctor` a `prices: stale` warning, with the date
and the file to update. `calibrate` says `NO-EVENTS` until a
landed task has a complete measured cost, and says how many it left out. Use `calibrate` for an optional manual rebuild
or `calibrate --dry-run` to inspect the table and `OUTLIER` lines. `status` shows sample count and age; `doctor` warns
about missing or stale calibration. `report` scores those ranges against measured cost in `usd:` strata.
Cells need 5 samples, classes 12.

Calibration also counts attributed dispatches the hook missed. It takes every dispatch that `spend` attributes to a task,
each dispatch once, at current prices. A dispatch shared by several tasks is split equally. The completeness rules are the same
as above, applied to all of a task's dispatches. Two reasons are new: `text-incomplete` and `attribution-unstable` (the
description or brief names a cancelled task or mission, or a campaign prefix that is not a qualifier). `calibrate` stops with
`ATTRIBUTION-UNAVAILABLE` (exit 2) when attribution cannot be computed; `plan register` then warns and keeps the saved table.
`calibration.json` gains `samples_by_source` (`ledger`, `recovered`, `both`). So sample
costs, models and counts, and the cells and classes built from them, can change.

**Task cost in the report.** `report` uses the same task cost: every dispatch attributed to the task, counted once, at
current prices. It counts a dispatch only when its start is known and before the report's effective end
(`min(--until, --cutoff or now)`), and then at its current lifetime cost, so a past report can change when such a dispatch
grows or is re-attributed (`policy.task_cost` says so). Shares are computed over all runs before `--plan`. Each item carries
`cost_usd`, `cost_source` (`ledger`, `recovered`, `both` or null), `cost_gaps` and `cost_band`; the envelope carries
`cost_basis` (`c1`), `prices_as_of` and `estimate_bands`. When attribution is unavailable or prices are invalid, the report
keeps the hook-time costs: `cost_basis: "hook"`, `cost_fallback: {code, reason}`, one caveat, exit 0. Any other error is
`INTERNAL` (exit 1), in `calibrate` and `status` too. Dollar estimates are judged as effort bands against the current
calibration's `class_bounds_usd`: an estimate's band is its `mid` (the calibrated p50; `low` for a calibrated range without `mid`), another range's midpoint or a point's
value; the actual's band is the task cost (bounds inclusive). The headline is same / one off / two or more off, with an
estimated × actual table; the dollar ratio, MdMRE and "within dollar range" stay as detail under `## Cost`. Bands are
suppressed, with one reason, on `fallback`, `no-calibration`, `unreadable`, `too-few-samples` or `invalid-bounds`; a
calibration priced on another date adds a caveat. The Cost section also shows planner size × actual band (from 5 done tasks
with a size and a usable cost) and per plan: cost of tasks done in the window, done tasks without a usable cost, and the
cost of all the plan's tasks. `spend` and every other output keep their numbers.

**Who does what.** The ledger is the record of mission state; neither memory layer (per-role memory, shared knowledge) nor a
work board replaces it. The project manager records every merge, landing, cancellation, block/unblock and defect/fix at the
moment it happens, or the orchestrating session when no project manager runs; pass `--at` when recording later (a defect's
found time defaults to now and decides whether it escaped and how long it took to fix). Work that landed no commit is recorded without `--sha`, never with
another commit's sha. Read `delivery.mjs report` at mission close, before the next mission is planned.
A defect goes on the item that caused it (a mission, campaign or case ref when the cause is not traced to a task), with
`--found-stage build|review|qa|gate|demo|user`; the report's DORA-style block reads these pairs. Its figures are task-level
proxies, and the report labels them so: change failure rate is computed from defects found after a task was done, and time to
restore from defect repair time (`references/metrics.md`, "DORA (task-level proxies)").

**Lifecycle rules.** Bind before dispatching to record task cycle time. Transcript recovery preserves usage and start evidence
in the dispatch store; it does not create task observations. Git/PR backfill gives created/first-commit/done only.
At campaign close, after the last landing, run
`delivery.mjs plan close <run>`; an open plan keeps admitting hook dispatches and makes every unpinned command ambiguous.
`status`/`report` say so when every item of an open plan is done or cancelled. `install-hooks.mjs --doctor` prints
`this session: … unbound` when the session will not attribute dispatches to the plan; available transcripts are still captured.

**One task per subagent.** The hook attributes a subagent to the task named in its first brief. An agent that is messaged its
next task keeps billing that task's time to the first one; the hook flags it as a `task-crossing` diagnostic and does not
re-attribute it. The agent's `dispatch_ended` record lists the other tasks (`meta.agent.crossed`, their item ids), and the
task of the first brief and every listed task are left out of calibration and cost accuracy. Not caught: a follow-up that does
not name the task's ref, a task owned by another role when the agent's role owns tasks, and an agent whose transcript never
completed. The report's `agents:` line (`coverage.dispatch_agents`) shows how many agents were resumed or compacted and the
share of their turns above 500k context.

Plans may carry `branch_prefix` and `branch_map` (`[{pattern, ref}]`, regex with named groups → ref template, e.g.
`{"pattern": "-m(?<m>\\d+)-t(?<t>\\d+)$", "ref": "T{m}.{t}"}`) so branches like `feat/x-m1-t4` map to items without per-task aliases
(`references/plan-block.md`). Use **one** backfill mode per run: `--git` and `--pr` stamp the same merge with different clocks.

Contracts: `references/event-model.md`, `references/plan-block.md`, `references/metrics.md`, `references/spike-1.md`.
