import { SPEND_SCOPE, TASK_COST_SCOPE } from '../scripts/lib/spend.mjs';
// Golden fixtures predate budget reporting. Remove only the documented additive output; keep every existing field/byte.
export function legacyCommand(command) {
  let stdout = command.stdout;
  try {
    const doc = JSON.parse(stdout);
    if (doc?.envelope && Array.isArray(doc.plans)) {
      delete doc.budget;
      for (const plan of doc.plans) delete plan.budget;
      delete doc.envelope.coverage?.diagnostics?.['budget-check-unavailable'];
      delete doc.envelope.coverage?.diagnostics?.['plan-link-unavailable'];
      delete doc.envelope.coverage?.diagnostics?.['stop-hook-failed'];
      delete doc.envelope.coverage?.diagnostics?.['stop-without-transcript'];
      delete doc.envelope.coverage?.diagnostics?.['main-session-capture-failed'];
      for (const k of ['builder-launch-ambiguous', 'agy-output-unchecked', 'agy-output-missing', 'agy-output-unreadable', 'agy-output-conflict', 'agy-output-untracked']) delete doc.envelope.coverage?.diagnostics?.[k];
      stdout = `${JSON.stringify(doc, null, 2)}\n`;
    }
  } catch { /* text output */ }
  // The spend scope was reworded when the orchestrating session started being recorded.
  // The task cost scope was split from it later, once Codex runs were imported (the HTML Cost panel capitalises it).
  for (const scope of [SPEND_SCOPE, TASK_COST_SCOPE]) stdout = stdout.replaceAll(scope, 'subagent dispatches only; the orchestrating session is not counted');
  stdout = stdout.replaceAll(`${TASK_COST_SCOPE[0].toUpperCase()}${TASK_COST_SCOPE.slice(1)}.`, 'Subagent dispatches only; the orchestrating session is not counted.');
  // Doctor's session Stop hook line came with main-session recording.
  stdout = stdout.replace(/^BUDGET[^\n]*\n/gm, '').replace(/^(?:budget (?:hook|check)|session hook|plan link):[^\n]*\n/gm, '');
  return { ...command, stdout };
}
export function legacyScenario(scenario) {
  return { ...scenario, reads: scenario.reads.map(legacyCommand) };
}
