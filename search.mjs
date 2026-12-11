// Search only the documents and passages exposed by the caller's filtered store.
const compact = text => (text ?? '').normalize('NFKC').replace(/\s+/gu, '').toLowerCase();
const stopwords = new Set((
  '어느 어떤 어떻게 얼마 얼마인가요 무엇 무엇인가요 누구 누구인가요 누가 몇인가요 관한 대한 경우 확인 찾고 찾아줘 ' +
  '알려줘 알려주세요 보여줘 봐야 써야 해야 하나 하나요 되나요 있나요 할까요 있습니까 무엇인지 누구인가 누구였나 알려 줘 기준 ' +
  '규정 지침 규칙 원내 기관 검색 문의 질문 적용 해당 관련 대한 대하여 공통 사업 구분 업무 필요 필요한 직원 방법 ' +
  '전결권자 결재권자 승인권자 결재선 전결 자료 절차 수행 가능한가요 무엇입니까 것인지 근거 내용 찾아주세요 ' +
  '어디 어느곳 함께 같이 싶어요 싶습니다 알고 궁금합니다 나오는 무엇인지 누구인지 인지 어떻게 할때 때의 ' +
  // Interrogatives and fillers of sentence-style questions; none of them names a subject.
  '언제 왜 뭘 뭐 뭔지 무슨 누구한테 제가 저는 저희 혹시 만약 미리 때문 다음 이번 그리고 그런데 그러면 그럼 ' +
  '하는 되는 있는 없는 하는지 되는지 있는지 없는지 가능한지 어떤지 싶은데 싶은 하죠 되죠 되나 될까요 하면 되면 ' +
  '따라 따른 위한 위해 통해 대해 대해서 관해 관해서 의한 의해 또는 혹은 궁금해요 궁금한데 궁금해서 물어봅니다 부탁드립니다 주세요'
).split(/\s+/));
const synonyms = [
  ['변경', '교체', '바꾸'], ['출장', '여비'], ['연차', '연차휴가', '유급휴가'],
  ['야근', '시간외', '초과근무'], ['겸직', '영리업무'], ['재택', '유연근무'],
  ['신청서', '서식', '양식'], ['법인카드', '카드'], ['개인정보', '정보주체'],
];
// A counter written onto the number ("서식 2부", "별표 3개를") makes it a quantity. A following word
// ("별표 1 개정", "별표 2 부과 기준") does not.
const counter = '(?:부(?!터)|개|장|매|건|종류?|통|쪽|가지|페이지)[를을의만씩이가은는도와과에]?(?=$|[^가-힣])';
const formPattern = '(별표|서식|별지)\\s*(?:제\\s*)?(\\d+)(?!\\d|' + counter + ')(?:\\s*의\\s*(\\d+))?\\s*(?:호)?(\\s*서식)?';
const articlePattern = '제\\s*(\\d+)\\s*조(?:\\s*의\\s*(\\d+))?';
const opening = { form: new RegExp('^[\\[【〔〈<(]?\\s*' + formPattern, 'u'), article: new RegExp('^[\\[【〔〈<(]?\\s*' + articlePattern, 'u') };
const budgetScopes = ['기관공통', '정책연구', 'R&D'];
// Cues are read on the question with its spaces kept: without them "개정 전결권자" reads as 개정전,
// "연구 판권" as 구판, "해당 시설" as 당시 and "사전 결재" as 전결.
const priorCue = '(?<![가-힣])(?:구판|구버전)|(?:이전|과거)\\s*판(?=$|[^가-힣]|[의에은는을이과와본])|' +
  '개정\\s*(?:이)?전(?=$|[^가-힣]|[의에엔은는과와판본]|까지|부터)';
const datedCue = '(?<![가-힣])(?:현재|현행|최신|당시|과거)|개정\\s*전후';
const authorityWord = '전결(?![재과산정함격]|제(?!도))';
const datePattern = '(?<![\\d-])((?:19|20)\\d{2})-(\\d{2})-(\\d{2})(?!-?\\d)|(?<![\\d./])((?:19|20)\\d{2})\\s*' +
  '(?:년\\s*(\\d{1,2})\\s*월\\s*(\\d{1,2})\\s*일|[./]\\s*(\\d{1,2})\\s*[./]\\s*(\\d{1,2})(?!\\d)\\.?)';
const yearPattern = '(?<!\\d)((?:19|20)\\d{2})\\s*(?:년도|년|회계\\s*연도|연도)|FY\\s*((?:19|20)\\d{2})(?!\\d)|[\'’‘]\\s*(\\d{2})\\s*년(?:도)?';
const isProgramQuery = q => /채움건강|활동량계|모바일헬스케어|보건소사업지침|^사업지침(?:검색|$)|사업안내서|중간검진|최종검진/u.test(q);
const isBudgetQuery = q => /예산(?:편성|비목|지침)|예산.*(?:집행|책정|사용)|회의비|다과비|업무추진비|특근매식비|강사료|자문료/u.test(q);
const isAuthorityQuery = text => new RegExp(authorityWord + '|결재권자|승인권자|결재선', 'u').test(text);
const normalizedPassages = new WeakMap();
function normalized(passage) {
  if (!normalizedPassages.has(passage)) {
    normalizedPassages.set(passage, { body: compact(passage.text), heading: compact(passage.heading) });
  }
  return normalizedPassages.get(passage);
}
// Endings that only a predicate takes ("쉬어야", "아파서", "쓰려면"). Syllables that also end nouns
// (평가서, 심사서, 신고, 서면) are left out on purpose: a noun must stay a required term.
const isPredicate = word => /(?:려면|려고|려는데|는데|은데|던데|[는은을한인]지|[나까]요|[어아해세네]요|죠|지요|니다|으면|니까|지만|거나|든지|도록|다가|[을할일]까|[어아여해돼와봐써줘져쳐겨려라파빠워나러]서|[어아여해돼와봐써줘져쳐겨려내가]야)$/u.test(word);
const particle = /(?:인가요|에서는|부터|에게|에서|까지|에는|에도|한테|으로|이란|이랑|은|는|을|를|이|가|와|과|도|의|에)$/u;
const verbal = /(?:하려면|하려고|하려는데|하려는|하거나|하고자|하고|하나요|하나|하죠|하는지|하는데|하는|해야|해서|해도|하면|하려|하기|한다|합니다|했는데|할때|할|되면|되거나|되는지|되는|되어|된|당한|당하면)$/u;
function tokens(text) {
  const words = text.normalize('NFKC').toLowerCase().replace(/바꾸려면|바꿀|바뀌면|바꾸는/gu, '변경').match(/[\p{L}\d]+/gu) ?? [];
  const found = new Map();
  for (const word of words) {
    if (stopwords.has(word)) continue;
    // Korean work queries commonly attach both a case particle and a verbal
    // ending to the source noun ("검수하나요", "신청하거나", "납품된"). An ending
    // that itself closes with a particle syllable ("신청하는", "신청해도") comes off whole.
    const stem = word.replace(verbal, '');
    const base = stem !== word ? stem : word.replace(particle, '').replace(verbal, '');
    const term = base.length >= 2 ? base : word;
    if (term.length < 2 || stopwords.has(term) || /^\d+(?:년)?$/u.test(term)) continue;
    // A predicate is how the question was phrased. It is not required when the searched text never uses it.
    const soft = term === word && isPredicate(word);
    found.set(term, (found.get(term) ?? true) && soft);
  }
  const terms = [...found.keys()].slice(0, 24);
  return { terms, soft: new Set(terms.filter(term => found.get(term))) };
}
function refKey(match, form) {
  return form ? match[1] + match[2] + (match[3] ? '의' + match[3] : '')
    : '제' + match[1] + '조' + (match[2] ? '의' + match[2] : '');
}
function formKey(heading) {
  const match = heading.trimStart().match(opening.form);
  return match && refKey(match, true);
}
// "[별지 제1호 서식]" is also cited as "서식 제1호". A bare "별지 1" is not known to be a form.
function refKeys(match, form) {
  const key = refKey(match, form);
  return form && match[1] === '별지' && match[4] ? [key, key.replace('별지', '서식')] : [key];
}
function citations(text) {
  const found = [[formPattern, true], [articlePattern, false]].flatMap(([pattern, form]) =>
    [...text.matchAll(new RegExp(pattern, 'gu'))].map(match => ({ form, keys: refKeys(match, form), label: match[0].trim(), index: match.index })));
  const seen = new Set();
  return found.sort((a, b) => a.index - b.index).filter(ref => !seen.has(ref.keys[0]) && seen.add(ref.keys[0]));
}
/** Find one cited number in the pool, most reliable match first: reviewed structure, paragraph heading, 별지/서식 namesake. */
function cited(pool, ref) {
  const keys = p => {
    const match = p.heading.trimStart().match(ref.form ? opening.form : opening.article);
    return match ? refKeys(match, ref.form) : [];
  };
  const structured = p => p.section_type === (ref.form ? 'appendix' : 'article');
  // An index prepared without a reviewed structure keeps "제5조(…)" and "[별표 1]" as plain paragraphs.
  const paragraph = p => !['supplement', 'authority_row', ref.form ? 'article' : 'appendix'].includes(p.section_type) &&
    (ref.form || p.section_type !== 'article' || !p.article);
  const family = key => key.replace(/^별지/u, '서식');
  const tiers = [
    ['', p => structured(p) && (ref.form ? keys(p)[0] === ref.keys[0] : compact(p.article) === ref.keys[0])],
    ['', p => ref.form && structured(p) && keys(p).some(key => ref.keys.includes(key))],
    ['heading', p => paragraph(p) && keys(p).some(key => ref.keys.includes(key))],
    ['namesake', p => ref.form && paragraph(p) && keys(p).some(key => family(key) === family(ref.keys[0]))],
  ];
  for (const [how, matches] of tiers) {
    const passages = pool.filter(matches);
    if (passages.length) return { how, passages };
  }
  return { how: '', passages: [] };
}
function externalReference(text, start, document) {
  const prefix = text.slice(0, start).split(/[.。\n;]/u).at(-1);
  const quoted = [...prefix.matchAll(/[「『｢]([^」』｣\n]+)[」』｣]/gu)].at(-1);
  if (quoted) return ![document.title, ...(document.aliases ?? [])].some(title => compact(title) === compact(quoted[1]));
  const named = prefix.match(/([가-힣]{2,}(?:법률|법|령|규정|지침|규칙))(?:\s*상|\s*의)?\s*$/u);
  return Boolean(named && compact(named[1]) !== compact(document.title));
}

/** Resolve explicit, unique source references inside the same regulation and edition only. */
export function relatedPassages(passages, passage, document) {
  if (passage.document_id !== document.id || passage.edition_id !== document.edition_id) return [];
  const candidates = new Map();
  for (const candidate of passages) {
    if (candidate.document_id !== document.id || candidate.edition_id !== document.edition_id) continue;
    const key = candidate.section_type === 'article' ? compact(candidate.article)
      : candidate.section_type === 'appendix' ? formKey(candidate.heading) : null;
    if (key) candidates.set(key, candidates.has(key) ? null : candidate);
  }
  const result = new Map();
  function add(key) {
    const match = candidates.get(key);
    if (match && match.id !== passage.id) result.set(match.id, match);
  }
  if (passage.section_type === 'authority_row' && document.focus_key === 'delegation') add('제4조');
  for (const [pattern, form] of [[formPattern, true], [articlePattern, false]]) {
    for (const match of passage.text.matchAll(new RegExp(pattern, 'gu'))) {
      if (!externalReference(passage.text, match.index, document)) add(refKey(match, form));
    }
  }
  return [...result.values()];
}

function result(status, message, results = []) { return { status, message, results }; }
const needs = message => result('needs_clarification', message);
const noEvidence = () => result('no_evidence', '열람 가능한 수록 판본에서 질문의 근거를 찾지 못했습니다.');
const scopeQuestion = '어느 예산에 적용할까요? 기관공통, R&D 또는 정책연구를 지정하세요.';
const yearQuestion = years => '예산지침이 여러 연도분 등록되어 있습니다. 질문에 예산연도를 적어 주세요(보유 연도: ' + years.join(', ') + ').';
function today() {
  const now = new Date();
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n, i) => String(n).padStart(i ? 2 : 4, '0')).join('-');
}
function validDate(value) {
  const parsed = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(value) && new Date(value + 'T00:00:00Z');
  return Boolean(parsed) && Number.isFinite(+parsed) && parsed.toISOString().slice(0, 10) === value;
}
/** Dates written in the question as YYYY-MM-DD, "YYYY년 M월 D일" or "YYYY.M.D"; null marks an impossible calendar date. */
function questionDates(text) {
  return [...text.matchAll(new RegExp(datePattern, 'gu'))].flatMap(match => {
    const [year, month, day] = match[1] ? match.slice(1, 4) : [match[4], match[5] ?? match[7], match[6] ?? match[8]];
    // "2024-13-45" is a document or phone number. "2025-02-30" is a mistyped date.
    if (+month < 1 || +month > 12 || +day < 1 || +day > 31) return [];
    const iso = [year, month.padStart(2, '0'), day.padStart(2, '0')].join('-');
    return [validDate(iso) ? iso : null];
  });
}
/** A repealed regulation is evidence of what the text said. It is not an answer about what applies now. */
function conclude(status, message, results, asOf) {
  const day = asOf || today();
  const repealed = new Map(results.filter(r => r.repealed_on && r.repealed_on <= day)
    .map(r => [r.edition_id, r.title + ' 폐지일 ' + r.repealed_on]));
  if (!repealed.size) return result(status, message, results);
  return result(status === 'ok' ? 'date_unverified' : status, message + ' 폐지 기록이 있는 규정이 포함되어 있습니다(' +
    [...repealed.values()].join(', ') + '). 현행 근거로 쓰기 전에 판본 이력을 확인하세요.', results);
}
/** Where compact(text) first contains a term, as an offset into the source. Passages were matched on compact(text). */
function locate(source, terms) {
  let text = '';
  const offsets = [];
  // Normalise per character cluster (conjoining jamo run, or base with its marks) to keep source offsets.
  for (const { 0: cluster, index } of source.matchAll(/[\u1100-\u11ff\ua960-\ua97f\ud7b0-\ud7ff]+|\P{M}\p{M}*|\p{M}+/gu)) {
    const part = compact(cluster);
    text += part;
    for (let i = 0; i < part.length; i++) offsets.push(index);
  }
  const found = terms.map(term => text.indexOf(term)).filter(position => position >= 0);
  return found.length ? offsets[Math.min(...found)] : 0;
}
function excerpt(passage, terms) {
  const source = passage.text;
  const splitsPair = at => at > 0 && at < source.length && /[\udc00-\udfff]/u.test(source[at]) && /[\ud800-\udbff]/u.test(source[at - 1]);
  let start = Math.max(0, locate(source, terms.flatMap(term => synonyms.find(group => group.includes(term)) ?? [term])) - 40);
  if (splitsPair(start)) start--;
  let end = Math.min(source.length, start + 230);
  if (splitsPair(end)) end--;
  return source.slice(start, end);
}
function hit(doc, passage, terms) {
  return {
    regulation_id: doc.id, edition_id: doc.edition_id, passage_id: passage.id,
    title: doc.title, heading: passage.heading, section_type: passage.section_type,
    quote: excerpt(passage, terms), requires_original_review: passage.requires_original_review === true,
    received_on: doc.received_on ?? null, amended_on: doc.amended_on ?? null, effective_on: doc.effective_on ?? null,
    repealed_on: doc.repealed_on ?? null, registry_status: doc.lifecycle ?? 'active',
    budget_scope: passage.budget_scope ?? null, budget_year: doc.budget_year ?? null,
  };
}
function explicitDocuments(documents, question) {
  const matches = documents.flatMap(doc => {
    const names = [doc.title, ...(doc.aliases ?? [])].filter(name => compact(name) && question.includes(compact(name)));
    return names.length ? [{ doc, names }] : [];
  });
  // Exclude names that occur solely as a suffix of a more specific document name.
  return matches.filter(match => match.names.some(name => !matches.some(other =>
    other !== match && other.names.some(n => compact(n) !== compact(name) && compact(n).includes(compact(name)))
  )));
}
// The question may space a name differently from the registry ("문서 관리 규정" for 문서관리규정).
const spaced = name => new RegExp([...compact(name)].map(c => c.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('\\s*'), 'giu');
function rank(pool, docByEdition, terms, soft, focus, query) {
  const groups = terms.map(term => synonyms.find(group => group.includes(term)) ?? [term]);
  const weights = groups.map(group => {
    const frequency = pool.filter(p => group.some(word => normalized(p).body.includes(word))).length;
    return 1 + Math.log((pool.length + 1) / (frequency + 1));
  });
  // Half of the terms must match. A phrasing-only term the pool never uses does not count towards that
  // half, but a noun does: a question about a subject the pool lacks stays unanswered.
  const required = groups.filter((group, i) => !soft.has(terms[i]) || pool.some(p =>
    group.some(word => normalized(p).body.includes(word) || normalized(p).heading.includes(word)))).length;
  const rows = [];
  for (const p of pool) {
    const doc = docByEdition.get(p.edition_id);
    const { body, heading } = normalized(p);
    let hits = 0;
    let headingHits = 0;
    let score = 0;
    for (const [i, group] of groups.entries()) {
      if (!group.some(term => body.includes(term) || heading.includes(term))) continue;
      hits++;
      const tf = Math.min(5, body.split(terms[i]).length - 1);
      score += weights[i] * (1 + Math.log(1 + tf));
      if (group.some(term => heading.includes(term))) {
        headingHits++;
        score += 8;
      }
    }
    // A regulation title or the question's verb may not repeat inside an
    // article. Two matching terms in its heading can still identify the clause.
    const minimum = Math.max(1, Math.ceil(required / (headingHits >= 2 ? 3 : 2)));
    if (hits < minimum) continue;
    if (doc.focus_key === focus) score += 10;
    if (focus === 'delegation' && p.section_type === 'authority_row') score += 10;
    if (p.section_type === 'appendix' && !/서식|양식|별표|별지/u.test(query)) score *= 0.45;
    if (p.section_type === 'supplement' && !/부칙|경과|시행/u.test(query)) score *= 0.4;
    if (/\((?:목적|정의|용어)/u.test(p.heading) && !/목적|정의|용어/u.test(query)) score *= 0.45;
    if (p.text.length > 5000 && !p.structure_checked) score *= 0.55;
    rows.push({ p, score });
  }
  return rows.sort((a,b) => b.score - a.score).map(row => row.p);
}

function editionsAtDate(documents, asOf) {
  const year = Number(asOf.slice(0, 4));
  const candidates = documents.filter(doc =>
    (!doc.budget_year || doc.budget_year === year) &&
    (!doc.repealed_on || asOf < doc.repealed_on) &&
    (doc.effective_on ? doc.effective_on <= asOf : !doc.amended_on || doc.amended_on <= asOf));
  const lastKnown = new Map();
  for (const doc of candidates) {
    if (doc.effective_on && doc.effective_on > (lastKnown.get(doc.id) ?? ''))
      lastKnown.set(doc.id, doc.effective_on);
  }
  // Preserve competing editions when an effective date is missing or two editions share a date.
  return candidates.filter(doc => !doc.effective_on || lastKnown.get(doc.id) === doc.effective_on);
}

export function searchRegulations(store, args) { return lookup(store, args); }

// mode 'probe' checks whether the budget guideline matches at all before a scope is asked for;
// mode 'general' searches the other regulations after a budget keyword or scope argument led nowhere.
function lookup(store, args, mode) {
  const { query, regulation_id, budget_scope, limit = 5 } = args;
  if (typeof query !== 'string' || !query.trim() || query.length > 500)
    return needs('검색 질문을 1~500자로 입력하세요.');
  const maxHits = Number.isInteger(limit) ? Math.min(10, Math.max(1, limit)) : 5;
  // One normalisation for detection and for parsing: full-width digits and decomposed Hangul read as typed text.
  const text = query.normalize('NFKC');
  const q = compact(text);
  let as_of = args.as_of;
  if (as_of == null) {
    const dates = [...new Set(questionDates(text))];
    if (dates.includes(null)) return needs('적용 기준일을 YYYY-MM-DD 형식으로 지정하세요.');
    if (dates.length > 1) return needs('질문에 날짜가 여러 개 있습니다. 적용 기준일 하나만 적어 주세요.');
    as_of = dates[0];
  }
  if (as_of && !validDate(as_of)) return needs('적용 기준일을 YYYY-MM-DD 형식으로 지정하세요.');
  const prior = new RegExp(priorCue, 'u').test(text);
  const historical = Boolean(as_of || prior);
  const catalog = historical && store.history && store.passagesForEdition
    ? [...new Map([...store.documents, ...store.history].map(d => [d.edition_id, d])).values()]
    : store.documents;
  const selected = regulation_id ? catalog.find(doc => doc.id === regulation_id) : null;
  if (regulation_id && !selected) return result('not_found', '열람 가능한 규정을 찾지 못했습니다.');
  const named = [...new Map(explicitDocuments(catalog, q).map(match => [match.doc.id, match.doc])).values()];
  if (named.length > 1 || (selected && named.length && named[0].id !== selected.id))
    return { ...needs('조회하려는 규정 한 건을 지정하세요. 질문에 해당하는 규정은 candidates에 있습니다.'),
      candidates: [...new Map([selected, ...named].filter(Boolean).map(doc => [doc.id, doc])).values()]
        .map(doc => ({ regulation_id: doc.id, title: doc.title, document_type: doc.document_type })) };
  const target = selected ?? named[0];
  const otherCorpus = () => result('out_of_scope', '보건소 사업지침 자료는 해당 지침검색 MCP에서 확인하세요.');
  if (!target && isProgramQuery(q)) return otherCorpus();
  // 대상자·참여자 with 등록·모집 is ordinary personnel wording. It points to the other corpus only when nothing here answers.
  const none = () => !target && /(?:참여자|대상자).*(?:등록|탈락|모집)/u.test(q) ? otherCorpus() : noEvidence();
  const refs = citations(text);
  const exact = refs.length > 0;
  // A keyword routes the search only to a document the caller can read.
  const readable = key => catalog.some(doc => doc.focus_key === key);
  const delegation = target ? target.focus_key === 'delegation' : isAuthorityQuery(text) && readable('delegation');
  const budget = target ? target.focus_key === 'budget'
    : mode !== 'general' && !delegation && Boolean(budget_scope || (isBudgetQuery(q) && readable('budget')));
  const research = /내부연구|위탁연구|연구과제|연구책임자/u.test(q);
  const focus = delegation ? 'delegation' : budget ? 'budget' : research ? 'research' : null;
  if (budget_scope && (!budget || !budgetScopes.includes(budget_scope)))
    return needs('예산지침의 적용 범위를 기관공통, R&D, 정책연구 중에서 지정하세요.');
  // A budget word (강사료) or a scope argument alone does not prove the answer is in the budget guideline.
  const elsewhere = primary => {
    if (!budget || target || mode) return primary;
    const other = lookup(store, { ...args, budget_scope: undefined }, 'general');
    if (!other.results.length) return primary;
    return budget_scope ? conclude('needs_clarification', '지정한 범위의 예산지침에서는 근거를 찾지 못했습니다. 아래는 다른 규정에서 찾은 후보입니다. ' +
      '예산 질문이 아니면 예산 범위를 빼고 다시 검색하세요.', other.results, as_of) : other;
  };
  let docs = target ? catalog.filter(doc => doc.id === target.id) : catalog;
  if (budget || delegation) docs = docs.filter(doc => doc.focus_key === focus);
  else if (mode === 'general') docs = docs.filter(doc => doc.focus_key !== 'budget');
  if (!docs.length) return elsewhere(none());
  if (exact && !target && !budget && !delegation)
    return needs('조문·별표 번호와 함께 규정명이나 규정 ID를 지정하세요.');
  const years = [...new Set([...text.matchAll(new RegExp(yearPattern, 'giu'))].map(match => Number(match[1] ?? match[2] ?? '20' + match[3])))];
  if (budget && years.some(year => !docs.some(doc => doc.budget_year === year)))
    return result('out_of_scope', '요청한 연도의 예산지침을 열람 가능한 판본에서 확인할 수 없습니다.');
  if (budget && years.length) docs = docs.filter(doc => years.includes(doc.budget_year));
  const inferredScope = budgetScopes.filter(scope => q.includes(compact(scope)));
  if (budget && (inferredScope.length > 1 || (budget_scope && inferredScope.length && !inferredScope.includes(budget_scope))))
    return needs('조회할 예산 적용 범위를 하나만 지정하세요.');
  // Outside a budget search the scope word is ordinary vocabulary ("R&D 과제"): it only keeps the
  // other scopes of the budget guideline out and never drops a passage that has no scope.
  const scope = budget ? budget_scope ?? inferredScope[0] : inferredScope.length === 1 ? inferredScope[0] : undefined;
  const heldYears = [...new Set(docs.map(doc => doc.budget_year).filter(Boolean))].sort();
  const needScope = budget && !scope && !exact;
  // Amounts differ by year: with several years held and none asked for, no year is assumed.
  const needYear = budget && !years.length && !as_of && !prior && heldYears.length > 1;
  if (mode !== 'probe' && (needScope || needYear)) {
    const question = needs([needScope && scopeQuestion, needYear && yearQuestion(heldYears)].filter(Boolean).join(' '));
    return target || lookup(store, args, 'probe').results.length ? question : elsewhere(question);
  }
  const dated = Boolean(as_of || prior || new RegExp(datedCue + '|시행일', 'u').test(text) || (!budget && years.length));
  if (prior) {
    // Editions of the active release are not previous editions, whatever their registry status.
    const activeEditions = new Set((store.registered ?? store.documents).map(doc => doc.edition_id));
    docs = docs.filter(doc => !activeEditions.has(doc.edition_id));
  }
  if (as_of) docs = editionsAtDate(docs, as_of);
  if (!docs.length && dated)
    return elsewhere(result('date_unverified', '요청한 시점 또는 구판에 해당하는 보유 근거를 확인할 수 없습니다. 판본 이력을 확인하세요.'));
  const docByEdition = new Map(docs.map(doc => [doc.edition_id, doc]));
  if (!target && !budget && /출장|여비/u.test(text)) {
    for (const doc of docs.filter(doc => doc.focus_key === 'budget')) docByEdition.delete(doc.edition_id);
  }
  const passages = historical && store.passagesForEdition
    ? [...docByEdition.keys()].flatMap(edition => store.passagesForEdition(edition)) : store.passages;
  const inScope = p => !scope || [scope, '공통'].includes(p.budget_scope) || (!budget && !p.budget_scope);
  const pool = passages.filter(p => docByEdition.get(p.edition_id)?.id === p.document_id &&
    p.section_type !== 'preface' && inScope(p));
  let lexical = text.replace(new RegExp(datePattern, 'gu'), ' ').replace(new RegExp(yearPattern, 'giu'), ' ');
  const names = [target?.title, ...(target?.aliases ?? []), ...(budget ? inferredScope : [])].filter(name => compact(name));
  for (const name of names.sort((a, b) => compact(b).length - compact(a).length)) lexical = lexical.replace(spaced(name), ' ');
  lexical = lexical.replace(new RegExp('전결권자|결재권자|승인권자|결재선|전결표|' + authorityWord + '|예산지침', 'gu'), ' ');
  if (dated) lexical = lexical.replace(new RegExp(priorCue + '|' + datedCue, 'gu'), ' ');
  const { terms, soft } = tokens(lexical);
  let ordered;
  let note = '';
  let namesake = false;
  if (exact) {
    const found = refs.map(ref => cited(pool, ref));
    ordered = [...new Set(found.flatMap(match => match.passages))];
    namesake = found.some(match => match.how === 'namesake');
    const missing = refs.filter((ref, i) => !found[i].passages.length).map(ref => ref.label);
    if (found.some(match => match.how === 'heading'))
      note += ' 조문 구조를 검수하지 않은 판본이어서 문단 제목으로 찾았습니다. 번호와 내용을 원문에서 대조하세요.';
    if (missing.length && ordered.length) note += ' 질문에 적힌 번호 중 ' + missing.join(', ') + '에 해당하는 근거는 찾지 못했습니다.';
  } else if (!terms.length && target && !delegation) {
    ordered = pool;
  } else {
    if (!terms.length)
      return needs(delegation ? '전결표에서 확인할 상위·하위 업무와 대상 조건을 입력하세요.' : '찾으려는 업무나 조문명을 입력하세요.');
    ordered = rank(pool, docByEdition, terms, soft, focus, text);
  }
  const fiscal = p => docByEdition.get(p.edition_id).budget_year;
  // The year in the question also selects the budget guideline when the search was not routed to it.
  const otherYear = p => Boolean(fiscal(p)) && !years.includes(fiscal(p));
  if (!budget && years.length && ordered.some(otherYear)) {
    const held = docs.some(doc => years.includes(doc.budget_year));
    if (!held && otherYear(ordered[0]))
      return result('out_of_scope', '요청한 연도의 예산지침을 열람 가능한 판본에서 확인할 수 없습니다.');
    if (!held) note += ' 질문과 다른 연도의 예산지침 근거는 제외했습니다.';
    ordered = ordered.filter(p => !otherYear(p));
  }
  if (!ordered.length) return elsewhere(none());
  const wantsForm = /서식|신청서|양식|별지/u.test(text);
  // A form can outrank its authorizing article. For a procedural question, return both together.
  if (!exact && wantsForm && ordered[0].section_type === 'appendix') {
    const form = ordered[0];
    const referring = ordered.slice(1, 8).find(p => p.section_type === 'article' &&
      p.edition_id === form.edition_id && relatedPassages(pool, p, docByEdition.get(p.edition_id)).includes(form));
    if (referring) ordered = [referring, ...ordered.filter(p => p !== referring)];
  }
  const first = ordered[0];
  // Include the explicit form with its referring article, or the exception with its authority row.
  if ((first.section_type === 'article' && wantsForm) || first.section_type === 'authority_row') {
    const linked = relatedPassages(pool, first, docByEdition.get(first.edition_id)).filter(p =>
      first.section_type === 'authority_row' ? p.article === '제4조' : p.section_type === 'appendix');
    ordered = [...new Set([first, ...linked, ...ordered.slice(1)])];
  }
  if (as_of) {
    // A known effective date is stronger evidence than an undated competing edition of the same
    // regulation. Relevance alone orders passages of different regulations.
    const known = p => Number(Boolean(docByEdition.get(p.edition_id).effective_on));
    const next = [...ordered];
    for (const slots of Map.groupBy(ordered.keys(), i => ordered[i].document_id).values()) {
      const sorted = slots.map(i => ordered[i]).sort((a, b) => known(b) - known(a));
      slots.forEach((slot, k) => { next[slot] = sorted[k]; });
    }
    ordered = next;
  }
  // Never answer from a budget scope or year the question did not choose. When such a passage leads,
  // the question is about a budget item: ask. Otherwise leave those passages out and say so.
  const scopeOf = p => p.budget_scope && p.budget_scope !== '공통' ? p.budget_scope : null;
  const several = values => new Set(values.filter(Boolean)).size > 1;
  const mixedScope = !exact && !scope && several(ordered.map(scopeOf));
  const mixedYear = !exact && !years.length && !as_of && !prior && several(ordered.map(fiscal));
  const undecided = p => Boolean((mixedScope && scopeOf(p)) || (mixedYear && fiscal(p)));
  const shown = ordered.slice(0, maxHits);
  let question = '';
  if (mode !== 'probe' && shown.some(undecided)) {
    if (undecided(ordered[0])) {
      question = [mixedScope && shown.some(scopeOf) && scopeQuestion,
        mixedYear && shown.some(fiscal) && yearQuestion([...new Set(ordered.map(fiscal).filter(Boolean))].sort())].filter(Boolean).join(' ');
    } else {
      note += ' 예산지침에서 범위나 연도별로 나뉜 근거는 제외했습니다. 필요하면 예산 범위와 연도를 지정해 다시 검색하세요.';
    }
    ordered = ordered.filter(p => !undecided(p));
  }
  const results = ordered.slice(0, maxHits).map(p => hit(docByEdition.get(p.edition_id), p, terms));
  const done = (status, message) => conclude(status, message + note, results, as_of);
  if (question)
    return done('needs_clarification', question + (results.length ? ' 범위나 연도가 나뉘지 않은 근거만 아래에 실었습니다.' : ''));
  if (namesake)
    return done('needs_clarification', '질문과 같은 표기의 서식은 찾지 못했고, 별지·서식 표기만 다른 같은 번호의 근거가 있습니다. 제목을 보고 찾는 서식이 맞는지 확인하세요.');
  if (dated) {
    const ambiguous = as_of && docs.some(doc => !doc.effective_on || docs.some(other =>
      other.id === doc.id && other.edition_id !== doc.edition_id));
    const unsure = ambiguous ? ' 시행일이 확인되지 않았거나 같은 날짜에 적용될 가능성이 있는 판본이 여럿입니다.' : '';
    return done('date_unverified', '보유 판본의 검색 근거입니다. 해당 시점의 후속 개정과 부칙 적용까지 확인되지 않아 효력 판단을 유보합니다.' + unsure);
  }
  if (delegation && !exact && ordered.filter(p => p.section_type === 'authority_row').length > 1)
    return done('needs_clarification', '전결표 후보가 여러 건입니다. 상위·하위 업무와 적용 조건을 원문에서 대조하세요.');
  return done('ok', '보유 판본의 검색 근거입니다. 시행일과 적용 조건, 원본 확인 표시를 함께 확인하세요.');
}
