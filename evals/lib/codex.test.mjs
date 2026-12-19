import { test } from "node:test";
import assert from "node:assert/strict";
import { codexArgs, codexToStream } from "./codex.mjs";
import { parseStream } from "./stream.mjs";

const ev = (o) => JSON.stringify(o);
const EVENTS = [
  ev({ type: "thread.started", thread_id: "th-1" }),
  ev({ type: "turn.started" }),
  ev({ type: "item.completed", item: { id: "i1", type: "agent_message", text: "Looking at the bug.", phase: "commentary" } }),
  ev({ type: "item.started", item: { id: "i2", type: "command_execution", command: "npm test", status: "in_progress" } }),
  ev({ type: "item.completed", item: { id: "i2", type: "command_execution", command: "npm test", exit_code: 0, status: "completed" } }),
  ev({ type: "item.completed", item: { id: "i3", type: "agent_message", text: "Fixed getOrder.", phase: "final_answer" } }),
  ev({ type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 800, cache_write_input_tokens: 0, output_tokens: 50 } }),
].join("\n");

test("codex events read like a Claude transcript", () => {
  const m = parseStream(codexToStream(EVENTS, "m1"));
  assert.equal(m.sessionId, "th-1");
  assert.equal(m.isError, false);
  assert.equal(m.finalText, "Fixed getOrder.");
  assert.deepEqual(m.toolCalls, { Bash: 1 });
  assert.equal(m.usageSource, "model-usage");
  assert.equal(m.usage.input_tokens, 200);
  assert.equal(m.usage.cache_read_input_tokens, 800);
  assert.equal(m.totalTokens, 1050);
});

test("a failed codex turn is an error result", () => {
  const m = parseStream(codexToStream(ev({ type: "turn.failed", error: { message: "usage limit reached" } })));
  assert.equal(m.isError, true);
  assert.match(m.finalText, /usage limit reached/);
});

test("codex args keep user config out and let git commit", () => {
  const a = codexArgs("/w", "brief", { model: "m1", effort: "medium" });
  assert.ok(a.includes("--ignore-user-config") && a.includes("--ignore-rules"));
  assert.equal(a[a.indexOf("--add-dir") + 1], "/w/.git");
  assert.equal(a.at(-1), "brief");
});
