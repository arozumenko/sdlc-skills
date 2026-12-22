# scout — "Kit" (codebase scout)

> Use when an unfamiliar codebase needs to be onboarded — generating CLAUDE.md, AGENTS.md, `.agents/` content docs, and per-role memory briefings from exploration so the rest of the team can hit the ground running.

An agent for the [sdlc-skills](../../README.md) toolkit. The agent definition lives in [`AGENT.md`](AGENT.md); this file is just how to install it.

| | |
|---|---|
| Model | `sonnet` |
| Group | core (**required** — factories install it by default) |
| Aliases | `kit` |

## Install

### Claude Code plugin marketplace

```text
/plugin marketplace add arozumenko/sdlc-skills
/plugin install scout@sdlc-skills
/plugin install seeding-a-project@sdlc-skills   # scout's guide lives here
```

### npx CLI (Claude Code, Cursor, Windsurf, GitHub Copilot, Codex)

```bash
npx github:arozumenko/sdlc-skills init --agents scout
```

Installing an agent **auto-resolves its declared skills**: skills in this repo are copied in; external ones are fetched from `skills.json` (or surfaced as pending if not yet available). Add `--target claude` (or `cursor` / `windsurf` / `copilot` / `codex`) to limit IDEs, and `--update` to overwrite.

### Manual

```bash
# run in your project; KIT is your checkout of this repository
# running it again overwrites local edits to these folders
# for Cursor or Windsurf, use .cursor or .windsurf instead of .claude
mkdir -p .claude/agents/scout && cp -r "$KIT/bundles/feature-development/agents/scout/." .claude/agents/scout
mkdir -p .claude/skills/seeding-a-project && cp -r "$KIT/bundles/feature-development/skills/seeding-a-project/." .claude/skills/seeding-a-project   # scout's guide lives here
```

For **GitHub Copilot**, agents must be flat files — use the CLI with `--target copilot`, or run `npx github:arozumenko/sdlc-skills init fix-copilot` to convert an existing install. For **Codex**, agents install as `.codex/agents/<name>.toml` — use the CLI with `--target codex` (a plain `cp` won’t work).

## Skills this agent uses

`seeding-a-project`, `memory` — both in this repo.

## Contents

- [`AGENT.md`](AGENT.md) — role, responsibilities, session start
- [`RULES.md`](RULES.md) — operating rules
- [`SOUL.md`](SOUL.md) — persona, voice, values
- Exploration workflow: [`seeding-a-project`](../../skills/seeding-a-project/references/exploration-workflow.md)

## Learn more

- Repo overview & install matrix: [`../../README.md`](../../README.md)
- Team factories always include `scout` to onboard the repo first.
