// Read-only views over the caller's filtered store: outline, edition comparison, cited laws,
// recent revisions and a corpus overview. Nothing here reaches outside the store it is given.
const compact = text => (text ?? '').normalize('NFKC').replace(/\s+/gu, '').toLowerCase();
const length = text => Array.from(text ?? '').length;
const articlePattern = /제\s*(\d+)\s*조(?:\s*의\s*(\d+))?/u;
const articleKey = match => '제' + match[1] + '조' + (match[2] ? '의' + match[2] : '');

/** A stable name for a passage inside its regulation, so that two editions can be lined up. */
export function passageKey(passage) {
  if (passage.article) {
    const named = compact(passage.article).match(articlePattern);
    if (named) return articleKey(named);
  }
  const opening = (passage.heading ?? '').trimStart().match(new RegExp('^[\\[【〔〈<(]?\\s*' + articlePattern.source, 'u'));
  if (opening && passage.section_type !== 'appendix') return articleKey(opening);
  return passage.section_type + ':' + compact(passage.heading);
}

function outlineRow(passage) {
  return {
    passage_id: passage.id, heading: passage.heading, section_type: passage.section_type,
    key: passageKey(passage), chars: length(passage.text), table_count: passage.tables?.length ?? 0,
    requires_original_review: passage.requires_original_review === true,
  };
}

export function outline(passages) {
  const counts = {};
  for (const p of passages) counts[p.section_type] = (counts[p.section_type] ?? 0) + 1;
  return {
    passage_count: passages.length, section_counts: counts,
    total_chars: passages.reduce((sum, p) => sum + length(p.text), 0),
    requires_original_review_count: passages.filter(p => p.requires_original_review === true).length,
    rows: passages.map(outlineRow),
  };
}

// Whitespace differences come from re-extraction, not from an amendment.
const sameText = (a, b) => compact(a) === compact(b);

/** Line up two editions of one regulation by passage key. Duplicate keys are compared in order of appearance. */
export function compareEditions(before, after) {
  const group = passages => {
    const map = new Map();
    for (const p of passages) {
      const key = passageKey(p);
      map.set(key, [...(map.get(key) ?? []), p]);
    }
    return map;
  };
  const old = group(before), next = group(after);
  const rows = [];
  const seen = new Set();
  for (const p of after) {
    const key = passageKey(p);
    if (seen.has(key)) continue;
    seen.add(key);
    const left = old.get(key) ?? [], right = next.get(key);
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
      const a = left[i], b = right[i];
      rows.push({ key, change: !a ? 'added' : !b ? 'removed' : sameText(a.text, b.text) && sameText(a.heading, b.heading) ? 'unchanged' : 'changed', before: a ?? null, after: b ?? null });
    }
  }
  for (const [key, left] of old) {
    if (!seen.has(key)) for (const a of left) rows.push({ key, change: 'removed', before: a, after: null });
  }
  return rows;
}

const lawSuffix = '(?:법률|법|시행령|시행규칙|대통령령|총리령|부령)';
const articleList = '(?:\\s*(?:제\\s*\\d+\\s*조(?:\\s*의\\s*\\d+)?(?:\\s*제\\s*\\d+\\s*항)?(?:\\s*제\\s*\\d+\\s*호)?)(?:\\s*(?:,|ㆍ|·|및|와|과|내지|부터|또는)\\s*(?=제\\s*\\d+\\s*조))?)*';
const quotedLaw = new RegExp('[「『｢]\\s*([^」』｣\\n]{2,80}?)\\s*[」』｣](' + articleList + ')', 'gu');
// Without brackets only a name that ends like a statute is taken, and only when an article number follows.
const plainLaw = new RegExp('(?<![가-힣ㆍ·\\d「『｢])((?:[가-힣ㆍ·]+\\s){0,8}[가-힣ㆍ·]{0,20}' + lawSuffix + ')\\s*((?:제\\s*\\d+\\s*조(?:\\s*의\\s*\\d+)?)' + articleList + ')', 'gu');
const relativeName = /^(?:이|그|같은|동|본|위|당해|해당|관계|관련|다른|상위|각|개별)\s*(?:법률|법|시행령|시행규칙|영|령)$/u;
const relativeHead = /^(?:이|그|같은|동|본|위|당해|해당|관계|관련|다른|상위|각|개별|법|법률|영|(?:동|본|당해|해당)(?:법률|법|시행령|시행규칙))$/u;
const internalName = /(?:규정|규칙|지침|세칙|내규|요령|요강|기준|정관|매뉴얼|편람)$/u;
const statuteName = new RegExp(lawSuffix + '$', 'u');

function articlesIn(text) {
  return [...new Set([...text.matchAll(new RegExp(articlePattern.source, 'gu'))].map(articleKey))];
}

/**
 * Statutes that the passages cite by name. A bracketed name that is one of the readable regulations, or that ends
 * like an internal rule, is reported as internal; relative names ("같은 법") are skipped because the text
 * around them, not the name, says which statute is meant.
 */
export function citedLaws(passages, internalTitles = []) {
  const own = new Set(internalTitles.map(compact));
  const laws = new Map();
  function add(rawName, tail, passage, quoted) {
    const name = rawName.replace(/\s+/gu, ' ').trim();
    // A bare "법" or "시행령" names nothing by itself.
    if (compact(name).length < 3 || relativeName.test(name) || new RegExp('^' + lawSuffix + '$', 'u').test(name)) return;
    const internal = own.has(compact(name)) || (internalName.test(name) && !statuteName.test(name));
    if (!quoted && (internal || !statuteName.test(name))) return;
    const kind = internal ? 'internal' : statuteName.test(name) ? 'statute' : 'other';
    const key = kind + ':' + compact(name);
    const entry = laws.get(key) ?? { name, kind, articles: new Set(), passages: new Map() };
    for (const article of articlesIn(tail ?? '')) entry.articles.add(article);
    entry.passages.set(passage.id, passage);
    laws.set(key, entry);
  }
  for (const passage of passages) {
    const text = (passage.text ?? '').normalize('NFC');
    for (const match of text.matchAll(quotedLaw)) add(match[1], match[2], passage, true);
    for (const match of text.matchAll(plainLaw)) {
      // Drop leading words that belong to the sentence, not to the name ("…에 따라 국가재정법 제5조"). Statute names
      // themselves contain 의, 에 관한, 및, so only words that end a clause or mark a topic or object cut the name.
      const words = match[1].split(/\s+/u);
      let start = words.length - 1;
      while (start > 0 && !/(?:은|는|을|를|으로|또는|다만|경우|따라|따른|의한|의하여|하여|하는)$/u.test(words[start - 1])) start--;
      const name = words.slice(start);
      while (/^(?:및|또는|그리고)$/u.test(name[0])) name.shift();
      // "같은 법 시행령", "동법" point back at a statute named earlier; the name alone does not say which.
      if (!name.length || relativeHead.test(name[0])) continue;
      add(name.join(' '), match[2], passage, false);
    }
  }
  const number = article => article.match(/\d+/gu).map(Number);
  return [...laws.values()].map(entry => ({
    name: entry.name, kind: entry.kind,
    articles: [...entry.articles].sort((a, b) => { const x = number(a), y = number(b); return x[0] - y[0] || (x[1] ?? 0) - (y[1] ?? 0); }),
    passages: [...entry.passages.values()],
  })).sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'statute' ? -1 : b.kind === 'statute' ? 1 : 0) ||
    b.passages.length - a.passages.length || a.name.localeCompare(b.name, 'ko'));
}

const bigrams = text => { const s = compact(text); return new Set(Array.from({ length: Math.max(0, s.length - 1) }, (_, i) => s.slice(i, i + 2))); };

/** Regulation names closest to what was typed, for a caller who does not know the exact title. */
export function suggestTitles(documents, typed, limit = 5) {
  const wanted = bigrams(typed);
  if (!wanted.size) return [];
  const scored = documents.map(doc => {
    const best = Math.max(...[doc.title, ...(doc.aliases ?? [])].map(name => {
      const have = bigrams(name);
      const shared = [...wanted].filter(pair => have.has(pair)).length;
      return shared ? 2 * shared / (wanted.size + have.size) : 0;
    }));
    return { doc, score: best };
  }).filter(row => row.score >= 0.2);
  return scored.sort((a, b) => b.score - a.score || a.doc.title.localeCompare(b.doc.title, 'ko')).slice(0, limit).map(row => row.doc);
}

/** The date an edition was last changed as far as the register knows: amendment first, then receipt. */
export const revisionDate = doc => doc.amended_on ?? doc.received_on ?? doc.effective_on ?? null;

export function recentRevisions(history, since) {
  return history.map(doc => ({ doc, date: revisionDate(doc) }))
    .filter(row => row.date && (!since || row.date >= since))
    .sort((a, b) => b.date.localeCompare(a.date) || a.doc.title.localeCompare(b.doc.title, 'ko'));
}

export function overview(store) {
  const count = (items, key) => {
    const result = {};
    for (const item of items) { const value = key(item); result[value] = (result[value] ?? 0) + 1; }
    return result;
  };
  const dates = store.registered.map(revisionDate).filter(Boolean).sort();
  return {
    version: store.version, regulation_count: store.registered.length, searchable_count: store.documents.length,
    by_document_type: count(store.registered, d => d.document_type),
    by_registry_status: count(store.registered, d => d.lifecycle ?? 'active'),
    repealed_count: store.registered.filter(d => d.repealed_on).length,
    held_edition_count: store.history.length,
    passage_count: store.passages.length, by_section_type: count(store.passages, p => p.section_type),
    requires_original_review_count: store.passages.filter(p => p.requires_original_review === true).length,
    budget_years: [...new Set(store.registered.map(d => d.budget_year).filter(Number.isInteger))].sort(),
    oldest_revision_on: dates[0] ?? null, latest_revision_on: dates.at(-1) ?? null,
  };
}
