# Event model

One append-only line per observation, `.agents/telemetry/delivery/events-<user>.jsonl`
(spec §6.1/§6.2). This document describes the contract as it actually landed in
`scripts/lib/events.mjs` — the field table below, the event vocabulary, identity rules,
read-time resolution order and source precedence.

## Field table (this plan's representation choices)

```json
{"v":2,"at":"2026-09-16T11:00:00.000Z","recorded_at":"2026-09-16T13:00:00.000Z","user":"daniel-sallai","host":"cli","plan":"sec/run-1","item_id":"sec/run-1/task-task-023","ref":"TASK-023","level":"task","event":"done","transition_id":"sec/run-1/task-task-023/done/episode-1","source":"cli","source_record_id":"done-023","observation_id":"cli:done-023:sec%2Frun-1%2Ftask-task-023:done","revision":0,"status":"active","basis":"observed","session":null,"agentId":null,"role":null,"label":null,"raw":"merged","meta":{"git_sha":"<full-sha>","version":1}}
```

| Field | Rule |
|---|---|
| `v` | schema version; currently `2` (`SCHEMA_VERSION`) — a line whose `v` doesn't match is counted `unknown_version`, never read |
| `at`, `recorded_at` | canonical UTC ms ISO (`new Date(x).toISOString() === x`); `at` is the occurrence clock (corrections may move it), `recorded_at` is capture time |
| `plan` | **the run id, `<campaign_id>/<run_id>`** (e.g. `sec/run-1`) — not a bare campaign slug. A re-cut (`version`) does not change `plan`; the version travels in `meta.version` instead |
| `item_id` | **run-scoped**: `<run>/campaign`, `<run>/mission-<slug(ref)>`, `<run>/task-<slug(ref)>` (`assignIds` in `lib/plan.mjs`) — ids from two different runs can never collide, even if their human-readable `ref`s do |
| `ref`, `level` | the plan catalogue's human-readable ref (`TASK-023`, `G12`, …) and `campaign\|mission\|task\|case`; null only together with `item_id` for an admitted-but-unattributed hook dispatch (`meta.unattributed: true`) |
| `event` | one of the 22 below |
| `transition_id` | stable occurrence token. CLI: `<item_id>/<event>/episode-1` for `done`/`cancelled`/`reopened` (one occurrence per episode), `<item_id>/<event>/<defect id, percent-encoded>` for `defect_found`/`defect_fixed` (one occurrence per item, event and defect), else `<item_id>/<event>/<token>` (`--id`); the hook uses `<item_id-or-'unattributed'>/<event>/<agent_id>`; `plan register` uses `<item_id>/created/0` and `<item_id>/estimated/rev-<n>` |
| `source` | `cli \| automation-sync \| hook \| git` — who produced this observation (see precedence below) |
| `source_record_id` | the producer's own retry/request token — `--id` on the CLI (for a defect event without `--id`, the defect id itself, so the same command twice is a `SKIP`; a retry without `--at`/`--sha` keeps the first record's clock), `claude:<session>:<agent_id>` for the hook, the merge commit sha's own token for `backfill --git`, `pr:<number>` for `backfill --pr` (the PR number; `meta` carries `pr`, `git_sha` = the PR's merge commit, `head_ref`, `base_ref`, `landing`) |
| `observation_id` | `<source>:<source_record_id>:<item_id \| 'unattributed'>:<event>`, percent-encoded per segment (`observationId()`) — the identity a retry is checked against |
| `revision` | integer ≥ 0; a correction is the same `observation_id` at a strictly higher revision, full replacement payload (never a diff) |
| `status` | `active \| retracted` — retraction is simply the next revision with `status: retracted` (`delivery.mjs retract --agent <id>` / `--observation <id>` writes one for a wrong claim, e.g. a misattributed hook dispatch) |
| `basis` | `observed \| derived-child \| scope-proxy \| gate-proxy \| receipt-proxy \| plan-commit` — how trustworthy the fact is, kept as a separate population from `source` (who produced it) |
| `meta.version` | the plan **catalogue version** (`run.version` at record time) this observation was made against — carried by registration, CLI `event`, and hook records; deliberately excluded from semantic identity (`facts()` in `lib/events.mjs`) so a plan re-cut or a CLI retry against the re-cut plan reproduces the same identity for an otherwise-unchanged historical observation |
| `meta.git_sha`, `meta.stage`, `meta.round`, `meta.clock`, `meta.note`, `meta.unattributed` | evidence locator / hook stage label (`fix\|gate\|merge\|review\|build\|other`, classified from the dispatch description, else from the full first user message; when several stage words appear, the **earliest** in the text wins, so "implement …, do not merge" is `build`) / rework round / `'corrected'` when `--sha` and `--at` disagreed / free-text note / unattributed-dispatch flag |
| `meta.defect`, `meta.found_stage`, `meta.severity`, `meta.found_by` | defect events only. `defect` is the defect's id in whatever tracker holds it (`GH-412`, `PROJ-123`, `BUG-7`): free-form, never parsed or looked up; required on both events. `found_stage` (`build\|review\|qa\|gate\|demo\|user`, required) and `severity` (`minor\|major\|critical` or null), `found_by` (free text or null) are on `defect_found` only; `defect_fixed` may carry the fix's merge `git_sha`. All four are facts (`facts()`): a re-rated defect under the same id is a correction (`--revision`), not a retry |
| `meta.agent` | hook `dispatch_ended` only. **Context profile** `{turns, turns_over_500k, max_context, compactions, follow_ups}`: API turns deduplicated by message id, turns whose context (input + cache read + cache write) exceeded 500k, the peak, compaction summaries, and messages the orchestrator sent after the first brief. The profile is not a fact (outside `facts()`); the report rolls it up as `coverage.dispatch_agents`. **Effort** `{usage: {<model>: {input, output, cache_write, cache_write_1h, cache_read}}, cost_usd, unpriced_models?, split, crossed?}`: each message's final token counts per model (fast-mode turns keyed `<model>#fast`, priced with the table's own `<model>#fast` entry when it has one, else at double the base model), priced with `references/prices.json` and the project override `.agents/telemetry/delivery/prices.json` (when the built-in table or the override cannot be read or parsed, or has an invalid model entry — not an object, one of the four rates missing or not a number ≥ 0, or a bad `cache_write_1h` — the hook adds `<prices-unreadable>` to `unpriced_models`; `cost_usd` is then still a number, priced without the broken table, and is not the dispatch's cost); `split` is how many items the dispatch was attributed to, and each item is charged `cost_usd / split`. The effort's `cost_usd`, `split`, whether any model was unpriced and `crossed` ARE facts (`effortFact`), so a re-priced dispatch revises the record instead of being skipped. When a resumed agent's follow-up messages name another task's ref, the hook writes a `task-crossing` diagnostic, keeps the whole transcript on the item(s) of the first brief (or on no item, when that brief was unattributed), and lists the other tasks' item ids in `crossed`. The timeline then marks the first-brief item(s) and every task listed in `crossed` as `cost_incomplete`; a `crossed` that is not a list of the run's item ids marks every task of the run. The timeline also marks a task `cost_incomplete` when the earliest hooked dispatch recorded for that task (by start time) has stage `review` or `fix`: the build is assumed to have run where the hook did not record it, and the stage comes from the brief's wording, so a build brief that opens with a review or fix phrase is excluded too. The other causes (no or malformed cost, unpriced model, unended hooked dispatch, cost under an unknown item id) and the reason names are in `references/plan-block.md`, "Calibrated estimates" |
| `estimate` | present only on `event: estimated`; `{unit,low,mid?,high,tier,proposed_by,proposed_at,accepted_by,accepted_at,reference?,probability?}` — see `references/plan-block.md` |
| `session`, `agentId`, `role`, `label` | nullable host-qualified handles the hook fills in; the CLI leaves them null |

## The 22 events, and what M1 does with each

`EVENTS` (`lib/events.mjs`) is the full accepted vocabulary; only some of it is *derived* into
item state by `reduceTimelineSnapshot` (`lib/timeline.mjs`) in M1 — the rest is accepted,
counted, and deferred.

**Derived (13)** — drive state, `started_at`/`done_at`/`cancelled_at`, WIP, throughput, or the per-item spans and defects the
flow and DORA figures read:

| Event | Producer(s) | Effect |
|---|---|---|
| `created` | `plan register` (created observations), `backfill --git` (`plan-commit` basis) | sets `created_at`/`created_basis`/`created_sha`; `planned` |
| `estimated` | `plan register` | appends to `estimates[]`; `estimate_original`/`estimate_latest` derive from it |
| `dispatched` | CLI `event`, Claude hook | `dispatch_count++`; only `basis: observed` can set `started_at` (task level, `stage` build/none); any other basis counts as `proxy_dispatches`; `planned → in_progress` |
| `first_commit` | CLI `event`, `backfill --git` | sets `first_commit_at`; `planned → in_progress` |
| `done` | CLI `event`, `backfill --git` (the hook only ever emits `dispatched`/`dispatch_ended`/`rework_observed` — never `done`) | task: sets `done_at`/`done_basis`/`done_sha`, state → `done`; non-task: only `basis: observed` counts as landing evidence (`landing_at`) |
| `cancelled` | CLI `event`, `plan register` (scope removal) | sets `cancelled_at`, state → `cancelled` (unless already `done` without a later `reopened` — then `invalid-chain`) |
| `reopened` | CLI `event`, `plan register` (scope re-addition) | flags `deferred-episode`, opens a new episode |
| `rework_observed` | Claude hook (`stage: fix`), `backfill --git` (`address review` commits) | `rework_count++` — activity/quality proxy, never a state transition |
| `dispatch_ended` | Claude hook only | no state effect (`break` in the switch) — closes the hook's own dispatch/completion pair |
| `blocked` | CLI `event` | opens a block span (`blocked_spans[]`) unless one is already open; no state change. `blocked_since` = the open span's start. Accepted on any level; on a mission, campaign or case it is counted (`coverage.non_task_blocks`), never task time |
| `unblocked` | CLI `event` | closes the open block span; with none open it is ignored and counted (`counts.strayUnblocked`, `coverage.stray_unblocked`, a caveat) |
| `defect_found` | CLI `event` | appends `{defect, found_at, found_stage, severity, found_by, fixed_at: null, fixed_sha: null}` to the causing item's `defects[]`; never a state change, accepted in any state (done and cancelled included) |
| `defect_fixed` | CLI `event` | sets `fixed_at`/`fixed_sha` on that item's defect with the same id; the CLI refuses it (`INVALID-TRANSITION`) without an active `defect_found` for that id on that item, or earlier than it. A `defect_found` (or its correction) later than an active fix of the same defect is refused too. A fix with no `defect_found` for that id on the item is counted (`coverage.orphan_defect_fixes`, a caveat); a later fix for an already fixed defect is ignored. At the same instant, a fix is replayed after its defect (time to restore 0) |

A defect is recorded on the item that **caused** it — normally a task. A mission or campaign ref is accepted when the cause is
known only at that level (a case ref likewise); such a defect is *untraced* (counted in the report, never in the change failure rate). A ref
removed from the plan's scope is still accepted for a defect event (no `--allow-cancelled`): it still caused the defect. An `event --from`
batch row takes the same fields as JSON keys: `{"ref", "event", "defect", "found_stage", "severity", "found_by", "at", "sha", "note", "id"}`.

**Accepted and deferred (7)** — schema-valid, ledger-recorded and counted
(`it.deferred_events++`, `counts.deferredEvents`) but **not derived into state in M1**:
`review_requested`, `review_returned`,
`review_approved`, `review_history` (M1 has no `review_rounds`/`first_pass_rate`), and the
`test-automation` sync-adapter events `scope_declared`, `gate_observed`, `outcome_observed`
(no `sync` subcommand ships in M1 — nothing currently produces these three).

## Identity rules

- **`observation_id`** is the retry/correction handle: `source:source_record_id:item_id:event`.
  Two records that share it are the *same fact at different points in time* (retries, corrections).
- **`revision`** orders those points; the highest revision for an `observation_id` wins at read
  time. A CLI retry with byte-identical semantics at the same revision is a no-op (`SKIP`); a
  changed payload at the *same* revision is `ID-CONFLICT` (append rejected — see
  `appendObservation`); a genuinely new fact (correction) must go to `revision + 1`.
- **`transition_id`** is the occurrence handle, independent of who reported it or how many times:
  `(plan, item_id, transition_id, basis)` is the key `selectOccurrences` groups candidate
  observations by before choosing a winner. Two different `observation_id`s (e.g. `cli:...` and
  `hook:...`) can legitimately describe the *same* transition_id/occurrence — that's where source
  precedence (below) applies.

## Read-time resolution order

1. **Parse and count.** `readRaw` walks every `events-*.jsonl` line independently — a malformed
   UTF-8/JSON/schema line is skipped and counted (`malformed`), a line with an unrecognised `v` is
   counted `unknown_version`, blank lines are skipped.
2. **Collapse by `observation_id` + `revision`.** `resolveObservations` buckets parsed records by
   `observation_id`, then by `revision`. Within one `(observation_id, revision)` bucket, records
   whose `semanticKey` (fact content, ignoring `meta.version`/capture envelope) matches are the same
   fact re-appended (a retry) — counted, not duplicated. Records that disagree are a genuine
   **ledger CONFLICT**: `status: active` variants at the *same revision* with *different* semantic
   content — excluded outright, counted in `coverage.ledger_conflicts`, never resolved by
   filename/arrival order.
3. **Take the highest surviving revision** per `observation_id`; earlier revisions are `superseded`
   (counted, not read). A `status: retracted` record at the winning revision drops the whole
   `observation_id` (`retracted` count) — a retraction withdraws only that one source's claim,
   letting other sources' observations of the same occurrence be reconsidered.
4. **Group survivors by occurrence** (`(plan, item_id, transition_id, basis)`) and apply **source
   precedence** (below). If the best-ranked candidates for an occurrence disagree on fact content
   (`factKey`), that is the second, **occurrence-level CONFLICT**: `equal-rank-disagreement` — no
   lower-source fallback, the occurrence is quarantined (`coverage.occurrence_conflicts`,
   `conflict_list`).
5. **Replay** the surviving, single-winner-per-occurrence set in `(at, transition_id)` order into
   per-item timelines (`references/metrics.md` / `references/plan-block.md` cover what happens next).

## Source precedence and the two CONFLICT kinds

`SOURCES = ['cli', 'automation-sync', 'hook', 'git']`, ranked in that order (`SOURCE_RANK`) —
`cli` is the highest-precedence source, `git` (backfill) the lowest. For one occurrence key,
`selectOccurrences` takes the candidate(s) at the **lowest rank number present** (highest
precedence) and ignores lower-precedence candidates entirely — *unless* that best rank is itself
disputed.

The two CONFLICT kinds, both excluded from the report with no fallback:

1. **`ledger-conflict`** — the occurrence's best-ranked candidate(s) include an observation that
   was already flagged as a ledger CONFLICT in step 2 above (same `observation_id`+`revision`,
   disagreeing content). A disputed observation at the top source rank blocks fallback to a
   lower-ranked source for that occurrence — the occurrence is quarantined, not silently resolved
   by demoting to `hook`/`git`.
2. **`equal-rank-disagreement`** — two or more *different* `observation_id`s, at the same best
   source rank, describe the same occurrence with different `factKey`s (e.g. two `cli` corrections
   under different `--id` tokens disagree about what happened). Also quarantined; also no
   lower-rank fallback.

Both kinds are printed in the report's `## Coverage & caveats` / `Envelope` sections
(`e.coverage.conflict_list`), one line per conflicting occurrence, with every `observation_id` that
disputed it.

## PR backfill and the one-mode rule

`backfill --pr` and `backfill --git` both write `source: 'git'` observations for a merge, but with different
clocks (PR `mergedAt` vs merge-commit time) and different `observation_id`s (`pr:<n>` vs the sha). Two same-rank
observations that disagree on `at` for one occurrence are an `equal-rank-disagreement` CONFLICT and are
quarantined — so backfill a given run with **one** mode. `--pr` is the right one for GitHub-merged work.

PR mode emits only `done`: starts are never inferred, and PR creation is `time_to_merge`'s clock, not a
`first_commit`. A PR is accepted when its base is the plan's `integration_ref` (a mission PR then carries
`meta.landing: true` — the only landing evidence), or when its base associates to a plan mission and its head to a
task of that mission (a task PR into a mission branch → task `done`, `landing: false`).

**Stacked missions.** When missions are stacked (`m4` → `m3`'s branch, `m3` → `main`), a PR whose head is a mission and
whose base is another mission's branch is a *stacked mission merge*. It lands transitively: follow the first onward PR of
the base mission merged **after** it (a PR merged into a branch that had already moved on never rode along), and so on to a
PR into `integration_ref`. The stacked mission's `done` is stamped at the latest `mergedAt` on that chain, with the main-bound
PR's merge commit as `git_sha`, and `meta` `{pr (its own), stacked_into, landing_pr, landing: true}`. Stacks therefore land
top-down (top PR merged into its base first). A chain that never reaches `integration_ref`, is merged out of order, or cycles
emits nothing and a `NOTE`. If several PRs onward qualify (a `-r2` redo), the earliest after the merge is used.

**Reconciliation.** A full `backfill --pr` (no `--since`/`--cutoff`, not `--dry-run`) retracts every active `source: 'git'`
observation of the run whose `source_record_id` starts `pr:` and which the current derivation no longer yields — the append is
the same observation at `revision + 1` with `status: 'retracted'`. This is what keeps a plan re-cut (new `branch_map` /
`branch_prefix`) from leaving an earlier derivation beside the new one on the same transition (`equal-rank-disagreement`).
`cli`, `hook`, `automation-sync` and commit-sha `git` observations are never touched. `--dry-run` prints `WOULD-RETRACT`
lines; the `BACKFILL` line carries `retracted=<n>`. A retracted id that is derived again is revived at the next revision.
With `--since`/`--cutoff` the window is partial, so reconciliation is skipped with a `NOTE`. Likewise when `gh` returns exactly its `--limit` (`PR_LIMIT`, 1000) PRs: the list may be truncated, so nothing is retracted; reconcile from a complete list with `--from-json`.


## The links file

`links-<user>.jsonl` is append-only and separate from the event and step files, so an older version of this skill ignores it. One
line per stop that proved something new:

| Field | Meaning |
|---|---|
| `v` | `link.v1` |
| `step` | the step's key, as in the step file: `claude:<session>:<agent>`, or `claude:<session>:main.<segment>`, or `declared:<id>#<change>` for the `link` command |
| `role`, `factory`, `factory_version` | the role, and where it came from at that time; null when unknown or claimed by two factories |
| `capture` | `hook`, `recovered` for `backfill --links`, or `declared` for `link` |
| `at` | when the line was written |
| `evidence` | a list, empty when the step touched no change |

Evidence is stored, not conclusions. `{t: "commit", sha, kind, how, at, run, branch}`: a commit the step made (`at` is its time, `run` its command's; `how`: its `id` or `message`
is in the command or its output, or only the `time` fits; `log gone` or `not in log`: git no longer has the entry, so `sha` is
null, and `from`, `to` and a hash of the message's first line, `said`, let the reader look for it among the pull requests' commits).
`{t: "replaced", from, to}`: a commit an amend, rebase or cherry-pick replaced. `{t: "act", verb, pr | sha, at}`: a review, diff,
test, merge or checkout. `{t: "declared", kind, pr | sha, at}`: what a project's own script said. The reader settles a commit that two steps claim, treats an agent that the host copied into a resumed session as one step,
and joins commits with pull requests each time it runs. A failure to record leaves the diagnostic `links-failed` and nothing else.

What each host gives, with the same factory installed on it:

| Host | Step | Role and factory | Link to a change |
|---|---|---|---|
| Claude Code | yes, by hook | yes | yes |
| Codex | yes, after `backfill --codex` | no | no |
| any other | no | no | no |

`link` adds a link on any host. `report --trace` names the installed hosts it cannot fully see.

## Budget events

The task budget is a best-effort guard, not a ceiling (its limits: SKILL.md, "Task USD budget guard").
`budget_exceeded` and `budget_stopped` are hook observations on task items. They do not change task state.
`budget_stopped` records that the guard began refusing calls for the task. It does not show that spending ended.
The enclosing fields retain ledger v2. `meta.budget` is required:

```json
{"high":3,"soft_multiplier":1,"hard_multiplier":3,"cap_usd":9,"cost_at_crossing":3.5,"dispatch_key":"claude:session:agent","source":"in-run"}
```

`high` is the task range's upper USD bound. Multipliers default to 1 and 3; `cap_usd = high * hard_multiplier`.
`cost_at_crossing` is the full task cost priced when the first writer observes the strict crossing, including prior dispatches.
`dispatch_key` names that writer's dispatch; before a dispatch exists, its agent segment is the Agent/Task `tool_use_id`.
`source` is `pre-dispatch`, `in-run` or `subagent-stop` (distinct from the enclosing `source: hook`).
A hard crossing records both events if neither exists. SubagentStop only records; it never denies.

`transition_id` is `<item_id>/<event>/budget`, one per task and threshold. The first-writer test and append run under the
ledger's existing advisory lock. Writers compare canonical item ids through `supersedes.item_map` before writing; registration retains
cumulative USD-task rename links in the additive run field `budget_item_map`, so a
rename, later dispatch or second hook path cannot create another crossing. The first observation's dispatch key, clock,
transition id and cost remain intact. Retracting that observation removes its resolved count without re-firing it.
`dispatch_ended.meta.budget_eligible: false` marks USD-task allocations inferred only from role or branch fallback.
Their task costs remain allocated as before; budget coverage counts these unnamed dispatches as unbudgeted.

The entire budget evidence object is part of semantic identity. Status/report counts use resolved observations and
occurrence selection, then map renamed ids; retracted or conflicted observations do not count.

`budget-check-unavailable` joins the fixed diagnostics vocabulary. Its shape is the existing
`{at, kind, session, agent_id, detail}`; one line per session, with no permission decision. Invalid/unreadable
plans, events, dispatches, profile, prices or a live transcript make the budget check unavailable. The check does not read
calibration: a task's budget is the USD range saved on its plan item, so a missing or damaged calibration file changes
nothing here. A task without a USD range remains unbudgeted.

`notice-failed` is in the same vocabulary, one line per session: a cost warning (SKILL.md, "Cost warnings on every step") could not
be worked out or written. The call it belongs to went ahead, or was refused, as without it.

`stop-hook-failed` is in the same vocabulary, with the same shape: at most one line per session and agent within the recent
diagnostics window, when the SubagentStop handler itself throws. The window is the last 1 MiB of the diagnostics file; past
it, a repeated failure of the same agent is written again, so the count can be higher than the number of agents.
`detail` is the first line of the error. The hook still returns normally. That subagent's dispatch
may not be in the ledger, so its spend can be missing from the totals. `doctor` prints the count on its `diagnostics:` line,
and the report counts it in `coverage.diagnostics`.

`main-session-capture-failed` has the same shape, with `agent_id: null`: at most one line per session within that window,
when the Claude Stop hook (`dispatch-hook.mjs --session-stop`) cannot record the main session. Its cursor does not move, so
the next Stop reads the same turns again.
