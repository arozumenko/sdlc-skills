import { SPEND_SCOPE } from '../scripts/lib/spend.mjs';
// Golden fixtures predate budget reporting. Remove only the documented additive output; keep every existing field/byte.
export function legacyCommand(command) {
  let stdout = command.stdout;
  try {
    const doc = JSON.parse(stdout);
    if (doc?.envelope && Array.isArray(doc.plans)) {
      delete doc.budget;
      for (const plan of doc.plans) delete plan.budget;
      delete doc.envelope.coverage?.diagnostics?.['budget-check-unavailable'];
      delete doc.envelope.coverage?.diagnostics?.['stop-hook-failed'];
      delete doc.envelope.coverage?.diagnostics?.['stop-without-transcript'];
      delete doc.envelope.coverage?.diagnostics?.['main-session-capture-failed'];
      stdout = `${JSON.stringify(doc, null, 2)}\n`;
    }
  } catch { /* text output */ }
  // The spend scope was reworded when the orchestrating session started being recorded.
  stdout = stdout.replaceAll(SPEND_SCOPE, 'subagent dispatches only; the orchestrating session is not counted');
  stdout = stdout.replace(/^BUDGET[^\n]*\n/gm, '').replace(/^budget (hook|check):[^\n]*\n/gm, '');
  return { ...command, stdout };
}
export function legacyScenario(scenario) {
  return { ...scenario, reads: scenario.reads.map(legacyCommand) };
}
