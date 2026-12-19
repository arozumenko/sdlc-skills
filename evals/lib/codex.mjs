// Codex as the builder: `codex exec` runs the brief in the workspace, as a
// Codex builder does in production, reading the factory block in AGENTS.md.
// Its --json events are translated into the stream-json shape the Claude
// runs produce, so graders and metrics read both builders the same way.

// --ignore-user-config and --ignore-rules keep the operator's own Codex
// config, plugins and exec rules out of the trial; auth still comes from
// CODEX_HOME. workspace-write keeps writes inside the workspace, and .git is
// added because that sandbox otherwise blocks commits.
export function codexArgs(work, brief, opts) {
  const args = [
    "exec", "--json", "-s", "workspace-write", "--add-dir", `${work}/.git`,
    "--ignore-user-config", "--ignore-rules", "--ephemeral", "--skip-git-repo-check",
    "-C", work,
  ];
  if (opts.model) args.push("-m", opts.model);
  if (opts.effort) args.push("-c", `model_reasoning_effort="${opts.effort}"`);
  return [...args, brief];
}

export function codexToStream(text, model = null) {
  const lines = [{ type: "system", subtype: "init", session_id: null, model }];
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
  let sessionId = null, finalText = "", turns = 0, failed = null;
  for (const raw of text.split("\n")) {
    let e;
    try { e = JSON.parse(raw); } catch { continue; }
    if (e.type === "thread.started") sessionId = e.thread_id ?? null;
    else if (e.type === "turn.completed") {
      const u = e.usage ?? {};
      const cached = u.cached_input_tokens ?? 0;
      usage.inputTokens += (u.input_tokens ?? 0) - cached;
      usage.cacheReadInputTokens += cached;
      usage.cacheCreationInputTokens += u.cache_write_input_tokens ?? 0;
      usage.outputTokens += u.output_tokens ?? 0;
    } else if (e.type === "turn.failed" || e.type === "error") failed = e.error?.message ?? e.message ?? "codex error";
    else if (e.type === "item.completed" && e.item?.type === "command_execution") {
      turns++;
      lines.push({ type: "assistant", message: { id: e.item.id, content: [{ type: "tool_use", name: "Bash", input: { command: e.item.command } }] } });
    } else if (e.type === "item.completed" && e.item?.type === "agent_message") {
      turns++;
      finalText = e.item.text ?? "";
      lines.push({ type: "assistant", message: { id: e.item.id, content: [{ type: "text", text: finalText }] } });
    }
  }
  lines[0].session_id = sessionId;
  lines.push({
    type: "result", subtype: failed ? "error_during_execution" : "success", is_error: Boolean(failed),
    num_turns: turns, session_id: sessionId, result: failed ? `${finalText}\n${failed}`.trim() : finalText,
    modelUsage: { [model ?? "codex"]: usage },
  });
  return lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
}
