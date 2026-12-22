# Feature Development — shared conventions

This is a **cross-platform delivery team**. Each project picks the developer
roles it needs — a JS/TS frontend, a Python backend, an iOS app, an Android
app, or any combination. These are team-wide defaults; scout refines them per
project in `AGENTS.md`, which always wins over this file. Only the sections
for the stacks actually in play apply.

<!-- roles: python-dev js-dev test-automation-engineer -->
## Web stack (`js-dev`, `python-dev`, `test-automation-engineer`)

- **Frontend** (`js-dev`): JS/TS SPA or SSR app. Owns UI, client state, and
  calls to the backend API. Does not reach into the database.
- **Backend** (`python-dev`): **FastAPI** HTTP service, plus **FastMCP** for
  any MCP servers — modern async Python, Pydantic at the boundaries. (Not
  Django, not Flask — if scout finds those, flag the deviation.) Owns data,
  business logic, and the API contract the frontend consumes.
- **The contract is the seam.** Frontend and backend integrate through the API
  schema (FastAPI's OpenAPI / a typed client). Contract changes are a tech-lead
  concern and need both devs aligned before merge.
- **API changes are two-sided** — a backend change the frontend consumes isn't
  done until the frontend is updated (or explicitly versioned). Flag the
  counterpart role. Prefer generated/shared types at the boundary.
- `test-automation-engineer` covers the end-to-end path through the real stack
  (Playwright). Secrets never land in the frontend bundle.
<!-- /roles -->

<!-- roles: ios-dev -->
## iOS stack (`ios-dev`)

- **App** (`ios-dev`): Swift + SwiftUI. Modern concurrency (async/await,
  actors). Data via SwiftData / Core Data or a networked backend.
- **Dependencies:** Swift Package Manager preferred; note CocoaPods (`Podfile`)
  or Carthage if the project uses them.
- **Pattern:** MVVM is the common SwiftUI default — confirm the project's actual
  pattern from `AGENTS.md` before assuming.
- **Build & test through Xcode tooling** (`xcodebuild` / the project's scheme);
  don't hand-wave "it compiles." Respect actor isolation / `@MainActor` — no
  data races. SwiftUI previews for iteration; Swift Testing / XCTest for
  regression coverage. Releases go through the project's signing/distribution
  flow (fastlane, Xcode Cloud, or manual archive) — note which in `AGENTS.md`.
<!-- /roles -->

<!-- roles: android-dev -->
## Android stack (`android-dev`)

- **App** (`android-dev`): Kotlin + Jetpack Compose (Material 3). Coroutines +
  Flow for concurrency and state — no callback APIs where a suspend function
  exists.
- **Build:** Gradle + AGP, driven through a version catalog
  (`gradle/libs.versions.toml`) — never hardcoded version strings.
- **DI:** Hilt. **Data:** Room for relational data, DataStore for
  preferences — never `SharedPreferences`.
- **Assumption:** this overlay targets a **greenfield Compose** codebase. An
  established Fragments/XML app is out of scope for `android-dev` — flag the
  mismatch rather than forcing it.
- **`android-dev` never touches a device or an emulator** — no
  `connectedAndroidTest`, no `adb install`, no AVDs. He verifies through
  compilation, host-side tests (JUnit, Robolectric, Compose-via-Robolectric),
  and lint, and does not write `androidTest` sources while no CI runner is
  configured for them.
<!-- /roles -->

## Release and operational work (`release-engineer`, Dora)

Dora is a shared core role. Engage her during planning for deployment, data
migrations, capacity and recovery; PM routes release/monitoring work to her.
She implements assigned pipeline, Helm, release-related IaC and observability
changes through Tech Lead review and PM merge ownership. Existing project tools
and deployment paths take precedence; mobile store publishing is outside scope.

Use `release-planning` for release records and authority, then
`pre-production-checks`, `progressive-delivery`, `release-recovery` or
`infrastructure-monitoring` for the relevant action. Explicit informed human
approval in chat can waive release gates; record scope and risks and proceed
without repeated confirmation. Waived checks remain waived. See the
release-planning skill for the authoritative exception contract.

Merged, deployed and verified healthy are separate states. An observation window
that outlasts a session needs a named continuation owner and a verification-pending
handoff. Closed with accepted risk requires a named human's explicit waiver of
remaining observation, recorded evidence gaps and a follow-up owner; never report
it as verified healthy. Pending persistence or an unmerged release-record
checkpoint prevents completion.
External monitoring runs continuously; Dora acts when invoked, with project-specific
scheduling or alert dispatch configured separately.

## Definition of done (team-wide)

A change is done when it builds and its tests pass, plus the rule for each stack it touches:

<!-- roles: python-dev js-dev test-automation-engineer -->
- **Web:** the affected side of the API contract is consistent and user-facing flows are green e2e.
<!-- /roles -->
<!-- roles: ios-dev -->
- **iOS:** UI changes are verified in a simulator or preview and concurrency is race-free.
<!-- /roles -->
<!-- roles: android-dev -->
- **Android:** `android-dev` never verifies on a device or emulator, so his handoff carries a
  `Not verified:` line naming what needs device coverage. An empty `Not verified:` line means he checked and
  there is nothing to name, not that the question was skipped — `project-manager`
  confirms that rather than assuming it on a UI-affecting Android change. **A
  change touching the Android stack is not done until every gap on that line is
  either closed by `qa-engineer` on an emulator, or explicitly accepted by the
  user with that acceptance recorded on the PR or issue, and, where the line is
  empty on a UI-affecting change, until `project-manager` has confirmed that
  emptiness is a finding rather than an omission.** `project-manager`
  treats an unresolved `Not verified:` line as a routing obligation before merge,
  not as an FYI — the merge gate does not open on "I wrote the code" for Android
  any more than it does for the other stacks.
<!-- /roles -->

## Fixing a bug: check the siblings

Before you finish a bug fix, look for other places that apply the same rule or
repeat the same defect: the rest of the file, sibling handlers or modules,
other callers of the code you changed. Fix them if your brief allows it. If
the brief scopes you to the reported bug, leave them unchanged and list each
one in your reply (file and function, one line on the defect) so it can be
filed.

## A check that saw nothing must not pass

When you write a check, guard, audit or test filter, make it fail when its
input turns out empty: no files found under its root, an empty list or export
to check against, zero tests matched. Exit non-zero and say what was empty. A
check that examined nothing has not shown that anything is clean.

## A failed read must show on every view

When you add to or change a view that reads data which can fail or hang, make
it show the failure: never leave it on "Loading" when the read failed or is
stuck. Check every view that reads the same state, not only the one your
ticket names. Clear the failure when a later read succeeds.

## Waiting on slow steps (all roles)

Booting a device or emulator, a long build, a CI run, a deploy: when a step
takes minutes, wait for it in **one** tool call. Don't poll it turn by turn.

- **Tests and builds** run in the foreground with the tool's own timeout
  (up to 10 minutes). Don't background a command you need the result of.
- **External waits** (device ready, CI checks, a server coming up) use a
  single bounded loop in one call, with backoff and a hard limit. For
  example: `for i in $(seq 1 20); do ./status | grep -q READY && break; [ $i = 20 ] && exit 1; sleep 15; done`.
  Use the host's own waiting tool when it has one: a CLI's `--watch` flag
  (`gh pr checks --watch`). A background task with a completion notice
  works only in the main session. **A subagent waits in the foreground.**
  If it ends its turn to wait for a notice, it's finished, and the work it
  was waiting to do never happens.
- **Never** a `sleep N` call followed by a status check, repeated over many
  turns. Every turn re-sends your whole context, so twenty polls of a
  500k-token agent cost more than the build itself. Never sit idle for more
  than ~5 minutes between calls either: the prompt cache expires and the
  next turn rewrites all of it.

If the step can't finish inside one call's limit, say so and return with
what you have (`blocked`, with the step's state). Don't spin.

## Agent memory — two layers

**`.agents/knowledge/`** — distilled, cross-role, **verified** facts about this project. Committed
and reviewed. If it exists, read its `README.md` before starting, plus the folder covering what you are
touching. If it does not exist yet, the layer is empty; the `knowledge-curation` skill bootstraps it.

**`.agents/memory/<role>/`** — your own working notes and daily log. Unreviewed and per-role, so
anything another role needs does not belong there. Whether it is committed is the project's choice,
not this block's: if `git check-ignore -q .agents/memory/<role>/MEMORY.md` succeeds it stays on this
machine; otherwise it is tracked and committed with your work.

When you learn something, choose the layer deliberately. Promote it to `.agents/knowledge/` only if
**all four** hold — otherwise keep it in your role directory:

1. **Cross-role** — useful to two or more roles, or architecture-level.
2. **Verified** — you confirmed it against the running system, and the note says how, with a date.
3. **Durable** — still true once this mission ends.
4. **Costly to rediscover** — anything obvious from reading the code belongs in the code.

Correct or delete a shared note the moment it stops being true: a stale one misleads every role at
once. Never commit an unverified claim — it is worse than silence, because it is trusted. Mission
state belongs in the project's tracker (the delivery ledger when delivery tracking is enabled), not in
either memory layer.

Use the `memory` skill for the per-role layer and `knowledge-curation` for the shared one.

## Delivery tracking

Delivery tracking is on when `.claude/settings.json` or `.claude/settings.local.json` has hook entries
marked `_delivery`. In a project without Claude Code it is on when `.agents/telemetry/delivery/plans/`
of the main checkout holds a plan; there, run the commands from the folder where your host keeps the `delivery-monitor` skill.
When it is not on, skip every `delivery.mjs` step in your role.

Register the plan (`delivery.mjs plan register`) **before the first dispatch** and record every
merge or landing at the moment it happens; the full rules are in the `delivery-monitor` skill.
