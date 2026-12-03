// Search only the documents and passages exposed by the caller's filtered store.
const compact = text => (text ?? '').normalize('NFKC').replace(/\s+/gu, '').toLowerCase();
const stopwords = new Set((
  '어느 어떤 어떻게 얼마 얼마인가요 무엇 무엇인가요 누구 누구인가요 누가 몇인가요 관한 대한 경우 확인 찾고 찾아줘 ' +
  '알려줘 알려주세요 보여줘 봐야 써야 해야 하나 하나요 되나요 있나요 할까요 있습니까 무엇인지 누구인가 누구였나 알려 줘 기준 ' +
  '규정 지침 규칙 원내 기관 검색 문의 질문 적용 해당 관련 대한 대하여 공통 사업 구분 업무 필요 필요한 직원 방법 ' +
  '전결권자 결재권자 승인권자 결재선 전결 자료 절차 수행 가능한가요 무엇입니까 것인지 근거 내용 찾아주세요 ' +
  '어디 어느곳 함께 같이 싶어요 싶습니다 알고 궁금합니다 나오는 무엇인지 누구인지 인지 어떻게 할때 때의'
).split(/\s+/));
const synonyms = [
  ['변경', '교체', '바꾸'], ['출장', '여비'], ['연차', '연차휴가', '유급휴가'],
  ['야근', '시간외', '초과근무'], ['겸직', '영리업무'], ['재택', '유연근무'],
  ['신청서', '서식', '양식'], ['법인카드', '카드'], ['개인정보', '정보주체'],
];
const formPattern = '(별표|서식|별지)\\s*(?:제\\s*)?(\\d+)(?:\\s*의\\s*(\\d+))?\\s*(?:호)?(?:\\s*서식)?';
const articlePattern = '제\\s*(\\d+)\\s*조(?:\\s*의\\s*(\\d+))?';
const isProgramQuery = q => /채움건강|활동량계|모바일헬스케어|보건소사업지침|^사업지침(?:검색|$)|사업안내서|중간검진|최종검진|(?:참여자|대상자).*(?:등록|탈락|모집)/u.test(q);
const isBudgetQuery = q => /예산(?:편성|비목|지침)|예산.*(?:집행|책정|사용)|회의비|다과비|업무추진비|특근매식비|강사료|자문료/u.test(q);
const isAuthorityQuery = q => /전결|결재권자|승인권자|결재선/u.test(q);
const normalizedPassages = new WeakMap();
function normalized(passage) {
  if (!normalizedPassages.has(passage)) {
    normalizedPassages.set(passage, { body: compact(passage.text), heading: compact(passage.heading) });
  }
  return normalizedPassages.get(passage);
}
function tokens(text) {
  const raw = text.normalize('NFKC').toLowerCase().replace(/바꾸려면|바꿀|바뀌면|바꾸는/gu, '변경').match(/[\p{L}\d]+/gu) ?? [];
  const terms = raw.filter(word => !stopwords.has(word)).map(word => {
    // Korean work queries commonly attach both a case particle and a verbal
    // ending to the source noun ("검수하나요", "신청하거나", "납품된").
    const base = word
      .replace(/(?:인가요|에서는|부터|에게|에서|까지|에는|으로|이란|이랑|은|는|을|를|이|가|와|과|도|의|에)$/u, '')
      .replace(/(?:하려면|하려고|하거나|하고|하나요|하나|하죠|해야|하면|하려|할때|할|되면|되거나|되어|된|당한|당하면)$/u, '');
    return base.length >= 2 ? base : word;
  });
  return [...new Set(terms.filter(t => t.length > 1 && !stopwords.has(t) && !/^\d+(?:년)?$/u.test(t)))].slice(0, 24);
}
function refKey(match, form) {
  return form ? match[1] + match[2] + (match[3] ? '의' + match[3] : '')
    : '제' + match[1] + '조' + (match[2] ? '의' + match[2] : '');
}
function formKey(heading) {
  const match = heading.trimStart().match(new RegExp('^[\\[【〔〈<(]?\\s*' + formPattern, 'u'));
  return match && refKey(match, true);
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
const noEvidence = () => result('no_evidence', '열람 가능한 수록 판본에서 질문의 근거를 찾지 못했습니다.');
function excerpt(passage, terms) {
  const source = passage.text;
  const found = terms.map(term => source.toLowerCase().indexOf(term)).filter(pos => pos >= 0);
  const start = Math.max(0, (found.length ? Math.min(...found) : 0) - 40);
  return source.slice(start, start + 230);
}
function hit(doc, passage, terms) {
  return {
    regulation_id: doc.id, edition_id: doc.edition_id, passage_id: passage.id,
    title: doc.title, heading: passage.heading, section_type: passage.section_type,
    quote: excerpt(passage, terms), requires_original_review: passage.requires_original_review === true,
    received_on: doc.received_on ?? null, amended_on: doc.amended_on ?? null, effective_on: doc.effective_on ?? null,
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
function rank(pool, docByEdition, terms, focus, query) {
  const groups = terms.map(term => synonyms.find(group => group.includes(term)) ?? [term]);
  const weights = groups.map(group => {
    const frequency = pool.filter(p => group.some(word => normalized(p).body.includes(word))).length;
    return 1 + Math.log((pool.length + 1) / (frequency + 1));
  });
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
    const minimum = headingHits >= 2 ? Math.ceil(groups.length / 3) : Math.ceil(groups.length / 2);
    if (!hits || hits < minimum) continue;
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

export function searchRegulations(store, { query, regulation_id, as_of, budget_scope, limit = 5 }) {
  if (typeof query !== 'string' || !query.trim() || query.length > 500)
    return result('needs_clarification', '검색 질문을 1~500자로 입력하세요.');
  const maxHits = Number.isInteger(limit) ? Math.min(10, Math.max(1, limit)) : 5;
  const q = compact(query);
  as_of ??= query.match(/(?:19|20)\d{2}-\d{2}-\d{2}/u)?.[0];
  const parsedDate = as_of && new Date(as_of + 'T00:00:00Z');
  if (as_of && (!/^\d{4}-\d{2}-\d{2}$/u.test(as_of) || !Number.isFinite(+parsedDate) || parsedDate.toISOString().slice(0,10) !== as_of))
    return result('needs_clarification', '적용 기준일을 YYYY-MM-DD 형식으로 지정하세요.');
  const prior = /구판|구버전|이전판|과거판|개정(?:이)?전/u.test(q);
  const historical = Boolean(as_of || prior);
  const catalog = historical && store.history && store.passagesForEdition
    ? [...new Map([...store.documents, ...store.history].map(d => [d.edition_id, d])).values()]
    : store.documents;
  const selected = regulation_id ? catalog.find(doc => doc.id === regulation_id) : null;
  if (regulation_id && !selected) return result('not_found', '열람 가능한 규정을 찾지 못했습니다.');
  if (isProgramQuery(q)) return result('out_of_scope', '보건소 사업지침 자료는 해당 지침검색 MCP에서 확인하세요.');
  const named = [...new Map(explicitDocuments(catalog, q).map(match => [match.doc.id, match.doc])).values()];
  if (named.length > 1 || (selected && named.length && named[0].id !== selected.id))
    return result('needs_clarification', '조회하려는 규정 한 건을 지정하세요.');
  const target = selected ?? named[0];
  const requestedArticle = query.match(new RegExp(articlePattern, 'u'));
  const requestedForm = query.match(new RegExp(formPattern, 'u'));
  const exact = requestedForm ? refKey(requestedForm, true) : requestedArticle ? refKey(requestedArticle, false) : null;
  const delegation = target ? target.focus_key === 'delegation' : isAuthorityQuery(q);
  const budget = target ? target.focus_key === 'budget' : !delegation && (budget_scope || isBudgetQuery(q));
  const research = /내부연구|위탁연구|연구과제|연구책임자/u.test(q);
  const focus = delegation ? 'delegation' : budget ? 'budget' : research ? 'research' : null;
  if (budget_scope && (!budget || !['기관공통', '정책연구', 'R&D'].includes(budget_scope)))
    return result('needs_clarification', '예산지침의 적용 범위를 기관공통, R&D, 정책연구 중에서 지정하세요.');
  let docs = target ? catalog.filter(doc => doc.id === target.id) : catalog;
  if (budget || delegation) docs = docs.filter(doc => doc.focus_key === focus);
  if (!docs.length) return noEvidence();
  if (exact && !target && !budget && !delegation)
    return result('needs_clarification', '조문·별표 번호와 함께 규정명이나 규정 ID를 지정하세요.');
  const years = [...query.matchAll(/((?:19|20)\d{2})\s*년/gu)].map(match => Number(match[1]));
  if (budget && years.some(year => !docs.some(doc => doc.budget_year === year)))
    return result('out_of_scope', '요청한 연도의 예산지침을 열람 가능한 판본에서 확인할 수 없습니다.');
  const inferredScope = ['기관공통', '정책연구', 'R&D'].filter(scope => q.includes(compact(scope)));
  if (budget && (inferredScope.length > 1 || (budget_scope && inferredScope.length && !inferredScope.includes(budget_scope))))
    return result('needs_clarification', '조회할 예산 적용 범위를 하나만 지정하세요.');
  const scope = budget_scope ?? inferredScope[0];
  if (budget && !scope && !exact)
    return result('needs_clarification', '어느 예산에 적용할까요? 기관공통, R&D 또는 정책연구를 지정하세요.');
  const dated = Boolean(as_of || prior || /현재|현행|최신|당시|과거|시행일/u.test(q) || (!budget && years.length));
  if (prior) {
    const activeEditions = new Set(store.documents.map(doc => doc.edition_id));
    docs = docs.filter(doc => !activeEditions.has(doc.edition_id));
  }
  if (as_of) docs = editionsAtDate(docs, as_of);
  if (!docs.length && dated) return result('date_unverified', '요청한 시점 또는 구판에 해당하는 보유 근거를 확인할 수 없습니다. 판본 이력을 확인하세요.');
  const docByEdition = new Map(docs.map(doc => [doc.edition_id, doc]));
  if (!target && !budget && /출장|여비/u.test(q)) {
    for (const doc of docs.filter(doc => doc.focus_key === 'budget')) docByEdition.delete(doc.edition_id);
  }
  const passages = historical && store.passagesForEdition
    ? [...docByEdition.keys()].flatMap(edition => store.passagesForEdition(edition)) : store.passages;
  const pool = passages.filter(p => docByEdition.get(p.edition_id)?.id === p.document_id &&
    p.section_type !== 'preface' && (!scope || [scope, '공통'].includes(p.budget_scope)));
  let lexical = query;
  for (const name of [target?.title, ...(target?.aliases ?? []), ...inferredScope].filter(Boolean))
    lexical = lexical.split(name).join(' ');
  lexical = lexical.replace(/전결권자|결재권자|승인권자|결재선|전결표|전결|예산지침/gu, ' ');
  if (dated) lexical = lexical.replace(/(?:19|20)\d{2}-\d{2}-\d{2}|현행|현재|최신|당시|과거|구판|구버전|이전\s*판|개정\s*(?:이)?전/gu, ' ');
  const terms = tokens(lexical);
  let ordered;
  if (exact) {
    ordered = pool.filter(p => requestedForm ? p.section_type === 'appendix' && formKey(p.heading) === exact
      : p.section_type === 'article' && compact(p.article) === exact);
  } else if (!terms.length && target && !delegation) {
    ordered = pool;
  } else {
    if (!terms.length)
      return result('needs_clarification', delegation ? '전결표에서 확인할 상위·하위 업무와 대상 조건을 입력하세요.' : '찾으려는 업무나 조문명을 입력하세요.');
    ordered = rank(pool, docByEdition, terms, focus, query);
  }
  if (!ordered.length) return noEvidence();
  const wantsForm = /서식|신청서|양식|별지/u.test(query);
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
    // A known effective date is stronger evidence than an undated possible competitor.
    ordered.sort((a,b) => Number(Boolean(docByEdition.get(b.edition_id).effective_on)) -
      Number(Boolean(docByEdition.get(a.edition_id).effective_on)));
  }
  const results = ordered.slice(0, maxHits).map(p => hit(docByEdition.get(p.edition_id), p, terms));
  if (dated) {
    const ambiguous = as_of && docs.some(doc => !doc.effective_on || docs.some(other =>
      other.id === doc.id && other.edition_id !== doc.edition_id));
    const note = ambiguous ? ' 시행일이 확인되지 않았거나 같은 날짜에 적용될 가능성이 있는 판본이 여럿입니다.' : '';
    return result('date_unverified', '보유 판본의 검색 근거입니다. 해당 시점의 후속 개정과 부칙 적용까지 확인되지 않아 효력 판단을 유보합니다.' + note, results);
  }
  if (delegation && !exact && ordered.filter(p => p.section_type === 'authority_row').length > 1)
    return result('needs_clarification', '전결표 후보가 여러 건입니다. 상위·하위 업무와 적용 조건을 원문에서 대조하세요.', results);
  return result('ok', '보유 판본의 검색 근거입니다. 시행일과 적용 조건, 원본 확인 표시를 함께 확인하세요.', results);
}
