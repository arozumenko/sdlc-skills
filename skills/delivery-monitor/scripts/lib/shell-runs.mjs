// STDLIB ONLY. The shell calls of one agent, collected record by record while its transcript is read.
const SHELLS = new Set(['Bash', 'PowerShell']);
const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x?.text ?? '').join('\n') : '');

export class ShellRuns {
  #open = new Map();
  /** `[{command, cwd, branch, start, end, text, ok, background}]` in call order, times in ms. `ok` only when the host shows that the
   * whole call succeeded; `end` is null without a result. */
  runs = [];
  /** Why a record could not be read, or null. Whoever feeds this class has other work to do, so it never throws. */
  failed = null;
  add(r) { try { this.#read(r); } catch (e) { this.failed ??= String(e?.message ?? e); } }
  #read(r) {
    if (r?.forkedFrom) return; // copied from the session this one continues
    const blocks = r?.message?.content, at = Date.parse(r?.timestamp ?? ''); if (!Array.isArray(blocks) || !Number.isFinite(at)) return;
    for (const b of blocks) {
      if (b?.type === 'tool_use' && SHELLS.has(b.name) && typeof b.input?.command === 'string') {
        const run = { command: b.input.command, cwd: r.cwd ?? null, branch: r.gitBranch || null, start: at, end: null, text: '', ok: false, background: b.input.run_in_background === true };
        this.runs.push(run); this.#open.set(b.id, run);
      } else if (b?.type === 'tool_result' && this.#open.has(b.tool_use_id)) {
        const run = this.#open.get(b.tool_use_id), t = r.toolUseResult; this.#open.delete(b.tool_use_id);
        run.end = at; run.text = textOf(b.content); run.background ||= Boolean(t?.backgroundTaskId);
        run.ok = b.is_error !== true && !run.background && !(t?.interrupted || t?.hiddenRunFailure);
      }
    }
  }
}
