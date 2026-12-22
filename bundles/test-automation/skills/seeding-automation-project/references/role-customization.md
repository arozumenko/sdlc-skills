# Role Customization (Step 7)

Triggered when the project's detected stack doesn't match the default role
set — e.g., a game engine project, a Rust CLI, a data science project.
Skip this step entirely if all default roles fit the project as-is.

---

## 7a — Rewrite SOUL.md and AGENT.md for repurposed roles

Where a role's text lives depends on the host:

- **Claude Code, Cursor, Windsurf:** `<name>/SOUL.md` and `<name>/AGENT.md`.
- **Copilot:** `.agents/memory/<name>/SOUL.md` and `.github/agents/<name>.agent.md`.
  An install converted with `fix-copilot` can keep the persona elsewhere. Use the
  first that exists: `.agents/memory/<name>/SOUL.md`,
  `.github/agents/<name>.soul.md`, `.github/agents/<name>/SOUL.md`, the `Persona`
  section of the `.agent.md` file. Ignore a `.claude/` path named in the text: that
  is Claude Code's copy.
- **Codex:** one file, `.codex/agents/<name>.toml`. The persona is the `Persona`
  section at the end of `developer_instructions`, the rest of that text is what
  the steps below call `AGENT.md`, and `description` is a key of its own.

The role id never changes: keep the file or folder name and the `name` field.
Other roles, hooks and memory folders find the role by them. A new persona name
goes in the text.

For each role being repurposed:

- **Read the existing `SOUL.md` fully.** Update the persona name,
  personality framing, and domain expertise sections. Leave voice, values,
  and working style intact — those are reusable across domains.

- **Read the existing `AGENT.md` fully.** Update the
  `description`, the identity paragraph, and the mission
  statement. Leave session lifecycle and communication conventions intact —
  those are structural scaffolding.

**Surgical rule:** if a section is about *how to operate* (session
lifecycle, communication conventions), leave it. If it's about *who you
are and what you know*, update it.

---

## 7b — Seed role memory files

Each role's briefing lives as a `type: project` curated entry at
`.agents/memory/<role-id>/project_briefing.md`, with an index line in
`.agents/memory/<role-id>/MEMORY.md`. Use the memory seeding template
from `templates.md` (section `.agents/memory/<role-id>/project_briefing.md`).

This is the same spec the `memory` skill uses for any curated entry —
the agent reads it at session start via its orientation block, and
further entries (user preferences, feedback, references) get appended
by the agent later.

Fill in "Project Knowledge" and "My Role Focus" for **every role** — not
just customized ones. An unchanged role still needs to know the stack, key
paths, and what its work looks like on this specific project.

"My Role Focus" is written by scout, not filled from a template — it
should reflect actual understanding of what this role does on this project.
