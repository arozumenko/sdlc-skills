// STDLIB ONLY. Branch/PR-title → plan item association, shared by hook auto-binding and git/PR backfill (spec §6.7, §20 P-3).
// Order, first unambiguous step wins: (a) exact item.branch alias, (b) plan.branch_map, (c) ref as a whole token in the title, only
// when the head or title also names the plan's campaign. Ambiguity at any step → no association and a note; never a guess.
// `branch_prefix` (string or array of strings; when set, the head must contain ANY) gates the whole run.
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const wordHit = (text, ref) => new RegExp(`(^|[^A-Za-z0-9-])${String(ref).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9-])`, 'i').test(text ?? '');
export const expandRef = (tpl, groups) => { let ok = true; const s = String(tpl).replace(/\{(\w+)\}/g, (_, k) => { if (groups?.[k] == null) { ok = false; return ''; } return groups[k]; }); return ok ? s : null; };
const bounded = (text, slug) => new RegExp(`(^|[^A-Za-z0-9])${esc(slug)}(?![A-Za-z0-9])`, 'i').test(text ?? '');
/** The campaign slug of a run id `<campaign_id>/<run_id>`. */
export const campaignOf = (run) => String(run?.run ?? '').split('/')[0] || null;
/** `slug` as a whole word (`-`, `/`, `(` are boundaries), unless a longer `known` campaign containing it also appears: `cart` does
 * not name `fix/cart-retry-flow-m1` when `cart-retry-flow` is a campaign too. */
export const namesCampaign = (text, slug, known = []) => Boolean(slug) && bounded(text, slug)
  && !known.some((k) => k.length > slug.length && k.toLowerCase().includes(slug.toLowerCase()) && bounded(text, k));
const none = (how, note) => ({ items: [], how, note });
const pick = (list, how) => (list.length === 1 ? { items: list, how, note: null } : list.length > 1 ? none('ambiguous', `ambiguous ${how} match: ${list.map((i) => i.ref).join(', ')}`) : null);

/** `known`: the campaign slugs of every registered plan, for the title step's campaign check. */
export function associate(run, { head = null, title = null, levels = ['task', 'mission'], known = [] } = {}) {
  const cand = (run.items ?? []).filter((i) => levels.includes(i.level) && !i.cancelled);
  const prefixes = [run.branch_prefix].flat().filter((x) => typeof x === 'string' && x);
  if (prefixes.length && !prefixes.some((x) => (head ?? '').toLowerCase().includes(x.toLowerCase()))) return none(null, `head ${head} does not contain branch_prefix ${prefixes.join('|')}`);
  // Order (D1): alias → branch_map → title token. An empty or ambiguous step falls through to the next; the ambiguity note survives
  // only if every step fails. The branch is the stronger signal: a title routinely names neighbouring items ("M2 … follows M1").
  const notes = [], step = (list, how) => { const r = pick(list, how); if (r && r.items.length) return r; if (r) notes.push(r.note); return null; };
  const h = (head ?? '').toLowerCase();
  if (h) { const r = step(cand.filter((i) => i.branch && i.branch.toLowerCase() === h), 'alias'); if (r) return r; }
  if (head && Array.isArray(run.branch_map)) {
    for (const e of run.branch_map) {
      let m; try { m = new RegExp(e.pattern, 'i').exec(head); } catch { continue; }
      if (!m) continue;
      const ref = expandRef(e.ref, m.groups); if (!ref) continue;
      const r = step(cand.filter((i) => i.ref.toLowerCase() === ref.toLowerCase()), 'branch_map'); if (r) return r;
    }
  }
  if (title) {
    // Short refs repeat across plans: a title ref counts only with its campaign beside it.
    const camp = campaignOf(run);
    if (namesCampaign(head, camp, known) || namesCampaign(title, camp, known)) { for (const lv of levels) { const r = step(cand.filter((i) => i.level === lv && wordHit(title, i.ref)), 'title'); if (r) return r; } }
    else { const refs = cand.filter((i) => wordHit(title, i.ref)).map((i) => i.ref); if (refs.length) return none(notes.length ? 'ambiguous' : 'no-campaign', [...notes, `title names ${refs.join(', ')} but not campaign ${camp}`].join('; ')); }
  }
  return notes.length ? none('ambiguous', notes.join('; ')) : none(null, null);
}
