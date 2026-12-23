// STDLIB ONLY. Reads the text an agent gave its shell: which commands it holds and the folder each one ran in. It runs nothing and
// is no full shell. What it cannot know (a variable set elsewhere, the output of a command) is marked unknown, never guessed.
import { isAbsolute, resolve } from 'node:path';

const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'esac', 'while', 'until', '{', '}', '!', 'time']);
const WORD_END = new Set([' ', '\t', '\r', '\n', ';', '&', '|', '(', ')', '<', '>']);

/** The command behind a wrapper that only changes how it runs. */
function unwrapped(w) {
  for (;;) {
    const name = w[0]?.text;
    if (name === 'nohup' || name === 'command' || name === 'caffeinate') w = w.slice(1);
    else if (name === 'timeout' || name === 'gtimeout') { w = w.slice(1); while (w[0]?.text.startsWith('-')) w = w.slice(/^-[ks]$/.test(w[0].text) ? 2 : 1); w = w.slice(1); }
    else if (name === 'env') { w = w.slice(1); while (w[0] && /^[A-Za-z_]\w*=/.test(w[0].text)) w = w.slice(1); } else return w;
  }
}

const HARMLESS = new Set(['echo', 'printf', 'true', ':', 'set']);

/** `[{argv, known, dir, loop, ran, input}]` in the order of the text. `known[i]` is false when argument i holds a value the text does not
 * give. `dir` is null when the folder is not known; a variable or folder set by a command that may not have run is not. `loop`: the command stands in a loop, so it may have run many times.
 * `ran`: when the whole text succeeded, this command ran for certain: nothing before it in its `&&` list could have stopped it, or the
 * list is the last one and has no `||`. False in a branch of an `if`, in a loop, and anywhere in a text with
 * a function or a `case`.
 * `input()`: the here-document the command reads, or null. */
export function simpleCommands(text, cwd = null) {
  let vars = new Map();
  const out = [], opaque = /(?:^|[\n;&|])\s*(?:function\s+[\w-]+|[\w-]+\s*\(\s*\))\s*(?:\(\s*\)\s*)?\{/.test(text) || /(?:^|[\n;&|]|\b(?:then|do|else)\s)\s*case\s[^\n]*\sin\b/.test(text); // holds a function or a `case`
  let ended = false, last = null; // after an `exit` that may have ended the text with success; the list with the last command
  let i = 0, heredocs = [], opened = null, hushed = false; // the command hides what it says about a failure

  /** Reads the bodies of the here-documents opened on the line that ends at `i` (just after its newline). */
  const bodies = () => {
    for (const h of heredocs) {
      const lines = [];
      while (i < text.length) {
        const end = text.indexOf('\n', i), line = text.slice(i, end < 0 ? text.length : end); i = end < 0 ? text.length : end + 1;
        const l = h.tabs ? line.replace(/^\t+/, '') : line; if (l === h.tag) break;
        lines.push(l);
      }
      h.body = lines.join('\n');
    }
    heredocs = [];
  };
  const variable = () => { // at `$`; returns {text, known}
    const m = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/.exec(text.slice(i));
    if (m) { i += m[0].length; const v = vars.get(m[1] ?? m[2]); return v == null ? { text: m[0], known: false } : { text: v, known: true }; }
    if (text[i + 1] === '(') {
      const from = i; i += 2;
      // `$(cat <<'EOF' … EOF)` is how a long message is usually passed: its value is the here-document.
      const cat = /^\s*cat\s*<<(-?)\s*(['"]?)([\w.-]+)\2[ \t]*\n/.exec(text.slice(i));
      if (cat) { const h = { tabs: cat[1] === '-', tag: cat[3] }; heredocs = [h]; i += cat[0].length; bodies(); while (i < text.length && text[i] !== ')') i++; i++; return { text: h.body, known: true }; }
      let depth = 1;
      while (i < text.length && depth) { const c = text[i]; if (c === "'" || c === '"') { quoted(c); continue; } if (c === '\\') i++; else if (c === '(') depth++; else if (c === ')') depth--; i++; }
      return { text: text.slice(from, i), known: false };
    }
    if (text[i + 1] === '{') { const end = text.indexOf('}', i), from = i; i = end < 0 ? text.length : end + 1; return { text: text.slice(from, i), known: false }; }
    i++; return { text: '$', known: !/[\w?!@*#$-]/.test(text[i] ?? '') };
  };
  const quoted = (q) => { // at the opening quote
    let s = '', known = true; i++;
    while (i < text.length && text[i] !== q) {
      if (q === '"' && text[i] === '\\' && '"\\$`\n'.includes(text[i + 1])) { if (text[i + 1] !== '\n') s += text[i + 1]; i += 2; }
      else if (q === '"' && text[i] === '$') { const v = variable(); s += v.text; known &&= v.known; }
      else { if (q === '"' && text[i] === '`') known = false; s += text[i++]; }
    }
    i++; return { text: s, known };
  };
  const word = () => {
    let s = '', known = true;
    while (i < text.length && !WORD_END.has(text[i])) {
      const c = text[i];
      if (c === "'" || c === '"') { const v = quoted(c); s += v.text; known &&= v.known; }
      else if (c === '\\') { if (text[i + 1] !== '\n') s += text[i + 1] ?? ''; i += 2; }
      else if (c === '$') { const v = variable(); s += v.text; known &&= v.known; }
      else { if (c === '`') known = false; s += c; i++; }
    }
    return { text: s, known };
  };
  const redirection = () => { // at `<` or `>`
    if (text.startsWith('<<<', i)) { i += 3; blanks(); word(); return; }
    if (text.startsWith('<<', i)) { i += 2; const tabs = text[i] === '-'; if (tabs) i++; blanks(); opened = { tabs, tag: word().text }; heredocs.push(opened); return; }
    if (text[i + 1] === '(') { i += 1; variableLike(); return; }
    while ('<>&|'.includes(text[i] ?? ' ')) i++;
    blanks(); word();
  };
  const variableLike = () => { let depth = 0; do { if (text[i] === '(') depth++; else if (text[i] === ')') depth--; i++; } while (i < text.length && depth); };
  const blanks = () => { while (i < text.length && (' \t\r'.includes(text[i]) || text.startsWith('\\\n', i))) i += text[i] === '\\' ? 2 : 1; };

  const list = (startDir, inLoop, outer = { sure: true }) => { // up to the closing `)` or the end
    let dir = startDir, words = [], loops = inLoop ? 1 : 0; const braces = []; // for each open `{`: may it be skipped?
    const own = inLoop ? 1 : 0;
    let and = { or: false }, sure = true, easy = true, nested = 0, doubt = new Set(), branch = new Set(); // the `&&` list; nothing before could stop it; the last command cannot fail
    /** A command set variable `name` (null: the folder). It holds for the rest of its list or branch, and is unknown after it. */
    const touched = (name) => { if (nested) branch.add(name); else if (!sure) doubt.add(name); };
    const forget = (names) => { for (const n of names) if (n == null) dir = null; else vars.delete(n); names.clear(); };
    const next = (op) => {
      if (op === '&&') sure &&= easy; else if (op === '||') { and.or = true; sure = false; } else if (op !== '|') { and = { or: false }; sure = true; forget(doubt); }
      easy = op === '|' ? false : true;
    };
    const did = () => { const list = and, certain = sure && !ended, blocked = nested > 0 || opaque || ended; return () => !blocked && outer.sure && (certain || (outer.top === true && list === last && !list.or)); };
    const flush = () => {
      let w = words; words = []; const doc = opened; opened = null; if (w.length) last = and; const sets = [], quiet = hushed; hushed = false;
      while (w.length) {
        if (w[0].text === 'for' || w[0].text === 'select' || w[0].text === 'case') { if (w[0].text !== 'case') loops++; if (w[0].text !== 'case') vars.delete(w[1]?.text); return; }
        if (w[0].text === 'while' || w[0].text === 'until') loops++;
        if (/^(?:then|else|elif|do|case)$/.test(w[0].text)) { if (!/^(?:else|elif)$/.test(w[0].text)) nested++; } else if (/^(?:fi|done|esac)$/.test(w[0].text)) nested = Math.max(0, nested - 1);
        if (w[0].text === '{') { braces.push(!sure); if (!sure) nested++; } else if (w[0].text === '}') { easy = false; if (braces.pop()) nested--; }
        if (/^(?:else|elif)$/.test(w[0].text) || !nested) forget(branch);
        if (w[0].text === 'done') loops = Math.max(own, loops - 1);
        if (KEYWORDS.has(w[0].text)) { w = w.slice(1); continue; }
        const set = /^([A-Za-z_]\w*)=([\s\S]*)$/.exec(w[0].text);
        if (set) { sets.push([set[1], w[0].known ? set[2] : null]); w = w.slice(1); continue; }
        if (w[0].text === 'export' && w.length > 1) { w = w.slice(1); continue; }
        break;
      }
      // In front of a command they are that command's only.
      if (!w.length) { for (const [name, value] of sets) { if (value == null) vars.delete(name); else vars.set(name, value); touched(name); if (value == null) easy = false; } return; }
      if (w[0].text === 'cd' || w[0].text === 'pushd') {
        const to = w.slice(1).find((x) => x.text !== '--' && x.text !== '-P' && x.text !== '-L');
        dir = !to || !to.known || to.text === '-' || to.text.startsWith('~') ? null : isAbsolute(to.text) ? resolve(to.text) : dir == null ? null : resolve(dir, to.text);
        touched(null); if (quiet) easy = false; return;
      }
      if (w[0].text === 'popd') { dir = null; return; }
      w = unwrapped(w); if (!w.length) return;
      const ran = did(); easy &&= HARMLESS.has(w[0].text); if (/^(?:exit|return)$/.test(w[0].text) && !/^[1-9]\d*$/.test(w[1]?.text ?? '')) ended = true;
      if (/^(?:ba|z|da)?sh$/.test(w[0].text)) {
        const k = w.findIndex((x) => /^-\w*c$/.test(x.text)), script = k > 0 ? w[k + 1] : null;
        if (script) { out.push(...simpleCommands(script.text, dir).map((c) => ({ ...c, loop: c.loop || loops > 0, inner: c.ran, outer: ran }))); return; }
      }
      out.push({ argv: w.map((x) => x.text), known: w.map((x) => x.known), dir, loop: loops > 0, outer: ran, input: () => doc?.body ?? null });
    };
    while (i < text.length) {
      blanks(); if (i >= text.length) break;
      const c = text[i];
      if (c === '\n') { const pending = words.length > 0; flush(); i++; bodies(); if (pending) next('\n'); }
      else if (c === '#') { while (i < text.length && text[i] !== '\n') i++; }
      else if (c === '(') { i++; if (words.length) { words.push({ text: '(', known: false }); continue; } const ran = did(); last = and; const kept = new Map(vars); list(dir, loops > 0, { get sure() { return ran(); } }); vars = kept; easy = false; }
      else if (c === ')') { flush(); i++; return; }
      else if (c === '&' && text[i + 1] === '>') { i++; hushed = true; redirection(); }
      else if (c === ';' || c === '&' || c === '|') { flush(); const from = i; while (';&|'.includes(text[i] ?? ' ')) i++; next(text.slice(from, i).replace('|&', '|')); }
      else if (c === '<' || c === '>') redirection();
      else {
        const v = word();
        if (/^\d$/.test(v.text) && (text[i] === '<' || text[i] === '>')) { if (v.text === '2') hushed = true; redirection(); } else words.push(v);
      }
    }
    flush();
  };
  while (i < text.length) list(cwd, false, { sure: true, top: true });
  return out.map(({ inner = true, outer, ...c }) => ({ ...c, ran: inner && outer() }));
}
