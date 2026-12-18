# Plan block

The tech-lead's decomposition document carries one fenced ```` ```json delivery-plan ```` block —
the machine-readable plan `plan register` validates, assigns stable ids to, and stores as a run
under `.agents/telemetry/delivery/plans/<encoded-run-id>.json`. This document is the landed
schema (`scripts/lib/plan.mjs` `validatePlan`/`validateIds`/`assignIds`), the estimate object,
acceptance semantics, re-cut mechanics, and the markdown importer's limits. Leave task-level `estimate` fields empty so registration can fill calibrated USD ranges. Keep human effort in the board's `tokenomics.effort_days`. A missing cell is a planning gap, not a reason to insert hours. A filled example is
`templates/plan-block.template.md`.

## Block schema

```json
{
  "campaign_id": "sec", "run_id": "run-1", "version": 1, "factory": "feature-development",
  "observation_start": "2026-09-16T08:00:00Z",
  "source_epoch": {"from": "2026-09-16T08:00:00Z", "until": null, "integration_ref": "main"},
  "campaign": {"ref": "security-testing-bundle", "estimate": {"...": "optional, see below"}},
  "mission_kind": "group",
  "missions": [{"ref": "G12", "sequence": 12, "estimate": {"...": "optional"}, "tasks": [
    {"ref": "TASK-023", "story": "US-021", "class": "M", "role": "js-dev", "branch": "task/task-023",
     "estimate": {"unit": "h", "low": 1, "high": 3, "tier": "budgetary", "proposed_by": "tech-lead",
                  "proposed_at": "2026-09-16T08:00:00Z", "accepted_by": null, "accepted_at": null}}
  ]}],
  "branch_prefix": "bookmark-polish",
  "branch_map": [{"pattern": "-m(?<m>\\d+)-t(?<t>\\d+)$", "ref": "T{m}.{t}"}, {"pattern": "-m(?<m>\\d+)(?:-r\\d+)?$", "ref": "M{m}"}],
  "supersedes": {"run": "sec/run-0", "item_map": {"sec/run-0/task-task-021": "sec/run-1/task-task-023"}}
}
```

`plan register --from <plan file> --id <token>` resolves this block from a fenced
```` ```json delivery-plan ```` section in the file (or accepts a bare JSON file as the whole
plan); a file that parses as neither is treated as a markdown import candidate (see below).

| Field | Rule (`validatePlan`) |
|---|---|
| `campaign_id`, `run_id` | must match `^[a-z0-9][a-z0-9-]*$`; **the run id is `campaign_id/run_id`** (`runIdOf`) — the `plan` field on every ledger observation for this run, and the `--plan`/`--head` argument everywhere else (e.g. `--plan sec/run-1`) |
| `version` | positive integer; the *first* registration of a run must be `version: 1`; a re-cut must strictly exceed the run's current stored version |
| `factory` | `feature-development \| test-automation \| manual-qa \| product-management \| security-testing` — must be included in `--factories` (defaults to just this plan's own factory) when `plan register` computes the roster. This skill has a role map for the first three only. A plan from `product-management` or `security-testing` registers with `WARN ROSTER-UNMAPPED(<factory>)`: its roster holds none of that factory's roles, so the dispatch hook records no dispatch of its agents and the budget guard does not check them. Record its transitions with the CLI or a backfill; their usage is still captured for `spend` |
| `observation_start` | ISO — the earliest instant this plan's evidence should be trusted; also the report's default `--since` |
| `source_epoch` | `{from: ISO, until: ISO|null, integration_ref: <branch>}` — the window and integration ref `backfill --git` is allowed to read |
| `mission_kind` | `group \| milestone \| wave \| batch \| run` — cosmetic label for what a "mission" means on this plan |
| `campaign` | `{ref (required), item_id?, estimate?}` — the plan's single root item |
| `missions[]` | `{ref (unique), sequence (unique positive int), item_id?, estimate?, tasks[]}` |
| `missions[].tasks[]` | `{ref (unique across the whole plan), story? (must match `US-\d+` if present), class?, role?, branch?, item_id?, estimate?, type?, area?, novel?, effort_class?}` — `type` is `feature\|bugfix\|refactor\|test\|infra\|docs`, `area` a non-empty string, `novel` a boolean: `role`, `type` and `novel` are the calibration features (`area` is recorded per sample, not used for cells yet) (see "Calibrated estimates" below); `effort_class` (`E1`–`E4`) is written by `plan register` from calibration, not by the planner — `role` also steers the Claude hook: a dispatch of that agent type is matched against the tasks that role owns (its only task takes it outright), so a ref that is an ordinary word (`qa`, `review`) cannot pull it onto another role's task. One exception: when the dispatch description names none of the role's own tasks but exactly one other task whose ref contains a digit, that task takes the dispatch |
| `branch_prefix` | optional non-empty string **or** non-empty array of non-empty strings; a head ref must contain any of them (case-insensitive) for this run to be considered at all by branch/PR association. Use an array when a campaign spans two branch-naming eras |
| `branch_map` | optional array of `{pattern, ref}`; `pattern` is a JS regex string (case-insensitive, named groups), `ref` a template (`T{m}.{t}`, `M{m}`) filled from the groups. Invalid regex or a non-string ref → `SCHEMA-INVALID`. Stored on the run and carried by every re-cut |
| `supersedes` | optional `{run, item_map}` — see *Re-cut* below |

Every `ref` (campaign, mission and task refs together) must be globally unique within one plan
document; every explicit `item_id` (if you supply one instead of letting `plan register` assign
it) must be unique too. `sequence` numbers must be unique among missions.

**Id assignment** (`assignIds`, when `item_id` is omitted): `<run>/campaign`,
`<run>/mission-<slugified-ref>`, `<run>/task-<slugified-ref>` — **run-scoped**, so the same
human-readable `ref` in two different runs never collides at the `item_id` level (see
`references/event-model.md`). `validateIds` then requires every `item_id` to start with
`<run>/`, be unique, and (if `parent_item_id` is explicitly supplied) point at an id that exists
in the same document.

## Estimate object

```json
{"unit": "h", "low": 1, "high": 3, "tier": "budgetary",
 "proposed_by": "tech-lead", "proposed_at": "2026-09-16T08:00:00Z",
 "accepted_by": null, "accepted_at": null,
 "reference": {"path": "...", "sha256": "<64 hex>", "population": "..."},
 "probability": 0.7}
```

`validateEstimate` (`scripts/lib/events.mjs`, shared by the plan schema and every `estimated`
ledger record):

- `unit` must be `h`, `active_min` or `usd` — never a working day or a story point. `usd` is effort: the dollar cost of the
  task's priced tokens (see "Calibrated estimates").
- `low`/`high` must be finite numbers ≥ 0, `low ≤ high` (equal bounds are a valid **point**
  estimate — flows through as `point: true`-equivalent in the metrics exclusion set, see
  `references/metrics.md`).
- `mid`, if present, must be a finite number with `low ≤ mid ≤ high`, and is allowed only on a calibrated `usd` estimate. A calibrated
  fill sets it to the cell p50; dollar scoring and estimate bands use it as the estimate's point (`references/metrics.md`).
  A calibrated `usd` range without `mid` (written by hand, or before `mid` existed) is scored on its `low`, read as the p50.
- `tier` must be `ROM \| budgetary \| calibrated \| unknown`.
- **`tier: "calibrated"` requires `reference: {path, sha256, population}`** — `path` and
  `population` non-empty, `sha256` exactly 64 hex characters. A calibrated tier with no saved
  reference is rejected at registration (`SCHEMA-INVALID`). `plan register` rebuilds the reference
  (`calibration.json`) from the ledger and fills calibrated estimates from it.
- `proposed_by` required (any non-empty value); `proposed_at` must be a valid ISO timestamp.
- `accepted_by`/`accepted_at` are independently nullable, but validated when present:
  `accepted_by` a non-empty string, `accepted_at` a valid ISO timestamp.
- `probability`, if present, must satisfy `0 < p < 1` — declared, never inferred from tier/prose.

## Calibrated estimates

`plan register` rebuilds the calibration from the ledger for every new registration. It reads every landed task (task `done` with basis `observed`, not invalid-chain; a reopened task only
once its latest landing after the reopen is observed, dated by that landing)
whose hooked dispatches carry a complete priced cost, and writes `.agents/telemetry/delivery/calibration.json`
(`scripts/lib/calibrate.mjs`):

- **Effort** per task = Σ over its `dispatch_ended` records of `meta.agent.cost_usd / meta.agent.split` — every dispatch,
  so fix rounds are in. The total is **incomplete**, and the task is left out of calibration and cost accuracy rather than
  under-counted, when any of its dispatches has no cost (an older hook), a malformed one (cost not a finite number ≥ 0,
  split not a positive integer), an unpriced model, or never ended; when a resumed agent's record lists other tasks
  (`meta.agent.crossed`: the task of the first brief and each listed task; a marker that cannot be read, or that names an id
  the run does not know, withholds every task of the run); or when the task's earliest hooked dispatch has stage `review` or
  `fix`. `calibrate` counts each landed task it leaves out under one reason, the first that applies of:
  `cost-under-unknown-id`, `crossing-unreadable`, `crossed-into-another-task`, `first-dispatch-review-or-fix`,
  `unpriced-model`, `dispatch-not-ended`, `text-incomplete`, `attribution-unstable`, `no-cost-recorded`, `zero-cost`, and prints them as
  `LEFT-OUT <n> of <landed> landed tasks: <reason>=<n> …`.
- A task renamed through `supersedes.item_map` keeps the dispatches, rework and returns recorded under its old id (the
  re-cut's own `created`/`cancelled` for the old id are not carried). If a run has dispatch cost under an id it no longer
  knows (a rename from a version whose map is gone), the whole run is left out of calibration, and `report` withholds cost
  accuracy for its tasks. `report` maps renamed ids the same way for task costs.
- A changed cost for the same dispatch (prices corrected, transcript re-read) is a different fact: the hook writes it as the
  next revision of that observation, and the highest revision is read.
- **Cells** at decreasing detail: `role=…|type=…|novel=…`, `role=…|type=…`, `role=…`, `type=…`, `all`. A feature the plan
  leaves out is skipped, never matched as null. Each cell: `n`, recency-weighted `p20_usd`/`p50_usd`/`p80_usd` (weight halves every
  `half_life_days`, default 42, relative to the newest sample), `return_rate` (rework observed, `review_returned` or
  `reopened`; reopened tasks stay in the sample with both episodes' cost), `effort_class`,
  `by_model {model: {n, p50_usd, return_rate}}`.
- **Effort classes** `E1`–`E4` are the cost quartiles of all samples (`class_bounds_usd`), learned once there are 12
  samples; a cell's class is the class of its p50.
- `outliers`: the three tasks the table fits worst (largest |log(actual / cell p50)|), for the retro.

`calibrate` remains an optional manual rebuild; `calibrate --dry-run` inspects the table without writing.
Identical retries and `--dry-run` never rebuild. No samples leaves the existing table untouched and prints
`CALIBRATION none:` with the reason. Invalid prices print `WARN PRICES-INVALID`; registration uses the existing table if available.

`plan register` then fills each task that has no `estimate`: the most specific cell with `n ≥ 5` gives
`{unit: "usd", low: p20, mid: p50, high: p80, tier: "calibrated", proposed_by: "calibrate", accepted_by: "calibrate (auto)",
reference: {path, sha256 of calibration.json, population: "<cell> n=<n>"}}` plus `effort_class`. The numbers are the table's,
so they are accepted at registration with no human step. A cell without `p20_usd` (a table built before it existed) gives
`low: p50`. `mid` is the point the report bands and scores; `high` is what the budget multiplies. A task that already carried a calibrated estimate in the previous
version keeps it on a re-cut. The planner's own estimates are never replaced. A task with no cell of `n ≥ 5` stays
unestimated (`no-cell` in the `CALIBRATED` line). A `calibration.json` that exists but cannot be read or parsed, has no
`cells` object, has a `v` other than 1, a `unit` other than `usd` or a `min_n` that is not an integer ≥ 1, or has a
malformed cell (`n` not an integer ≥ 0, `p50_usd` not > 0, `p80_usd` < `p50_usd`, `p20_usd` present but not > 0 or above
`p50_usd`, `effort_class` not null or
`E1`–`E4`) stops registration with `CALIBRATION-INVALID` (exit 2) if rebuilding cannot replace it.
`--no-calibrate` skips rebuilding and new fills; a re-cut still keeps earlier calibrated estimates. The
registration retry digest is computed before the fill, so a retry is still recognised.

## Acceptance semantics

An estimate only counts toward accuracy once **both** `accepted_by` (a named human) and
`accepted_at` (a timestamp) are present (`estimateStatus`) — this records attribution, not
authentication (`caveats: acceptance: unauthenticated` is unconditional on every report). An
estimate missing either field is `unaccepted`: recorded in the ledger, excluded from
`estimate_original`/accuracy.

**Exception: calibrated estimates.** A `tier: calibrated` range filled by `plan register` carries
`accepted_by: "calibrate (auto)"` and is accepted at registration. Its numbers are the calibration table's (named by
`reference.sha256`), not a person's judgement, so there is nothing for a human to accept. The timeliness rule still applies:
accepted at or after the task's start, it is `late_accepted` and excluded from accuracy, like an hours range.

`estimateChange(prev, next)` (`plan.mjs`) classifies what a re-cut's estimate diff means, per
item, and drives which `estimated` observations get emitted:

| Result | When | Registered as |
|---|---|---|
| `new` | item had no previous estimate | new `estimated` observation |
| `changed` | `{unit, low, mid, high, tier}` differ from the previous version, and the new pair has a later `accepted_at` than the old (or the old was never accepted) | new `estimated` observation, `meta.acceptance: "accepted"` |
| `changed-stale-acceptance` | the range (`low`, `mid`, `high`), unit or tier changed but the new `accepted_at` is not later than the old (or missing) | still recorded (so the change itself is never silently dropped), but `meta.acceptance: "stale-acceptance"` — excluded from `estimate_original` until a fresh, later acceptance lands |
| `accepted` | the range (`low`, `mid`, `high`), unit and tier are **unchanged**, but `accepted_at` newly appears or is re-affirmed with a later timestamp than before | new `estimated` observation — the ordinary "propose once, accept later (or re-affirm)" workflow is itself a real, registrable fact, not a no-op |
| `none` | genuinely nothing changed | no observation emitted |

**A changed range always needs its own, newer acceptance pair** — you cannot carry an old
`accepted_by`/`accepted_at` forward onto a new `[low, high]`; `estimateChange` will class it
`changed-stale-acceptance` and it stays excluded from accuracy until re-accepted.
`estimate_revision` (on the ledger record, `meta.estimate_revision`) counts how many `estimated`
observations already exist for that item — set by the CLI from the live ledger, never invented
by `plan.mjs` itself.

## Re-cut (`version`, `--at`, `supersedes`)

- **`version`** must strictly exceed the run's current stored version (`prev.version`) — you
  cannot register a lower or equal version over an existing run.
- **`--at <effective iso>`** is required for any re-cut (`version > 1`) that is a genuinely new
  request (not a byte-identical retry of an already-registered version) — it is the historical
  effective instant the timeline replay uses (`buildTimelines`'s `catalogueAt`) to decide which
  catalogue snapshot was true at any past instant. Membership/scope changes only take effect from
  `--at` forward; earlier timeline replay still uses the prior version's catalogue.
- Items missing from the new catalogue are cancelled unless `--keep-missing` is passed; an item
  already `done` when it drops out of scope is **never** retroactively cancelled — it's counted
  `scope_removed_delivered` instead, and stays `done` in history. Re-adding a missing item
  (`reopened`) or an already-cancelled one un-cancels it.
- **`supersedes: {run, item_map}`** declares that this run continues a *different* predecessor
  run's identity (as opposed to an ordinary re-cut of the same run). M1 permits only **identity**
  carry-overs: `run` must equal the predecessor's own run id, every `item_map` key must exist in
  the predecessor's saved catalogue, every value must exist in this plan, the map must be
  injective, and neither side of a non-identity (`old !== new`) mapping may *also* independently
  exist as a distinct item on the other side (that would be a merge/split in disguise, not a
  rename) — any violation is `MIGRATION-REQUIRED`, never silently applied. A valid mapping is
  applied by `mergeCatalogue`'s `renameMap` *before* diffing, so the item's registration history
  (`version_added`) survives under its new, run-scoped `item_id`.
- A **byte-identical retry** of an already-registered request (same `--id` token, same resolved
  plan content) re-emits the exact same saved observations and prints `PLAN <run> v<n> (retry)` —
  this is a no-op at the ledger level (`SKIP`), safe to re-run.

## Importer limits (markdown → canonical block)

When the input file has no ```` ```json delivery-plan ```` block, `plan register` falls back to
the bounded markdown importer (`scripts/lib/plan-markdown.mjs`) — it **requires**
`--campaign --run --observation-start` on the command line (there is nothing in prose to infer
them from) and always prints the derived block first (`DRY-RUN … — re-run with --yes to
register`); nothing is written until you pass `--yes`.

- **Tasks**: recognised only as `#### TASK-<nnn>: <title>` headings (`nnn` ≥ 3 digits); the next
  1–3 lines are scanned for `**Story:**`/`**Complexity:**` fields (a bare-field line format the
  tech-lead's own task template already uses). `Story` is kept only if it matches `US-\d+`
  (otherwise dropped, not guessed); `Complexity` becomes `class`; `**Assigned to:**` or
  `**Assigned:**` becomes `role`.
- **Groups/missions**: read from a fenced code block under a `## 1. Execution plan` heading.
  Each `Gn <membership list>` line is a mission; continuation lines (indented, no leading `Gn`)
  extend the previous group. Parenthetical notes `(...)` and trailing `← depends on ...`
  dependency arrows are stripped before parsing membership numbers — membership tokens are
  3+-digit numbers separated by ` · ` or multi-space column gaps, matched against each task's
  numeric suffix.
- **Ungrouped tasks**: any `TASK-*` heading found but never listed in a group is placed into a
  synthetic `"ungrouped"` mission (appended last) and reported as a `WARN` line — never dropped.
- **Never invents estimates.** The imported block has no `estimate` fields at all — the tech-lead
  (or a human at the terminal) must add ranged estimates before/at acceptance; the importer's job
  is only to turn an execution-plan document into a valid, registerable tree.
- **`import` provenance**: `{basis: "markdown-import", task_count, group_count, source_sha256}` is
  attached to the produced block so a later report/audit can tell a markdown-imported plan from a
  hand-authored one.

## Branch / PR association (`scripts/lib/associate.mjs`)

Used by the hook's auto-binding and by `backfill --git` / `--pr`. Candidates are non-cancelled items; first
**unambiguous** step wins, and ambiguity at any step is "no association" plus a note — never a guess:

1. exact `branch` alias == head ref (case-insensitive);
2. `branch_map`: the first entry whose pattern matches the head ref *and* whose expanded ref is an item of the plan;
3. an item `ref` appears as a whole token in the PR title (task level before mission level), and the head or the title
   also names the plan's campaign: the first segment of the run id, bounded by the start or end of the text or by any
   character that is not a letter or digit, and not inside a longer registered campaign that also appears. A title ref
   without it is refused with the note `title names <ref> but not campaign <campaign>`.

The branch outranks the title because titles routinely name neighbours ("M2 … follows M1"). An empty or ambiguous
step falls through to the next; the "ambiguous" note survives only if every step fails.

`branch_prefix`, when set, is checked first and gates all three steps. Example: with the map above and prefix
`bookmark-polish`, `feat/bookmark-polish-m1-t4` → `T1.4`, `feat/bookmark-polish-m1` → `M1`,
`feat/bookmark-polish-m2-r2` → `M2` (the `-r2` re-do suffix is ignorable by the pattern author, as here).

**Backfill evidence.** `backfill --git` keeps the second-parent `<ref>:` commit-prefix rule for plain `merge <branch>`
subjects. A GitHub `Merge pull request #N from <owner>/<branch>` commit whose branch matched by exact alias or
`branch_map` is itself the evidence (conventional-commit repos never prefix commits with the ref).

**Set `branch_prefix` when refs are short** (`M8`, `T1.2`). The title step needs the campaign, but a campaign named as a
stray word still matches; the prefix scopes the whole run.

**One plan per PR.** `backfill --pr` and `report --assess` ask every registered plan whose time covers the merge
(`resolvePr`). An alias or `branch_map` match outranks a title match; matches in more than one plan at the same strength
link nothing. `backfill --pr --plan <run>` writes a done event only when `<run>` is that plan, and a full rerun retracts
its earlier inferred events that no longer resolve to it.

