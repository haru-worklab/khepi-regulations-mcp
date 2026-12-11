import test from 'node:test';
import assert from 'node:assert/strict';
import { searchRegulations, relatedPassages } from '../search.mjs';

const doc = (id, focus_key, title, fields = {}) => ({
  id, title, focus_key, edition_id: id + '-edition', effective_on: null, ...fields,
});
const research = doc('research', 'research', '시험연구규칙', { effective_on: '2020-04-02' });
const budget = doc('budget', 'budget', '가상예산지침', { budget_year: 2022 });
const delegation = doc('delegation', 'delegation', '가상전결규칙');
const unrelated = doc('unrelated', null, '가상보관지침');
function passage(document, id, section_type, heading, text, extra = {}) {
  return { id, edition_id: document.edition_id, document_id: document.id,
    section_type, heading, text, requires_original_review: false, ...extra };
}
const rule = passage(research, 'rule', 'article', '제77조(변경 신청)', '내부연구 책임자를 변경할 때 [서식 제12호]를 사용한다.', { article: '제77조' });
const form = passage(research, 'form', 'appendix', '[서식 제12호] · 가상양식', '시험 연구과제 변경 서식');
const other = passage(unrelated, 'other', 'appendix', '[서식 제12호] · 다른 양식', '시험용');
const exception = passage(delegation, 'exception', 'article', '제4조(시험 예외)', '같은 내용의 예외 문장', { article: '제4조' });
const row = passage(delegation, 'row', 'authority_row', '예시 · 우편 주문', '우편 주문 확인 ○');
const secondRow = passage(delegation, 'row2', 'authority_row', '예시 · 우편 수취', '우편 수취 확인 ○');
const store = { documents: [research, delegation, budget, unrelated], passages: [rule, form, other, row, secondRow, exception,
  ...['정책연구','R&D','기관공통','공통'].map(scope =>
    passage(budget, scope, 'section', scope + ' 회의비', scope + ' 회의비 시험', { budget_scope: scope, requires_original_review: true })),
] };
const search = (query, more = {}) => searchRegulations(store, { query, ...more });

test('numbered citations honor the named regulation, edition and subarticle', () => {
  assert.deepEqual(search('시험연구규칙 제77조').results.map(r => r.passage_id), ['rule']);
  assert.equal(search('시험연구규칙 제77조의2').status, 'no_evidence');
  assert.equal(search('제77조').status, 'needs_clarification');
  assert.equal(search('시험연구규칙 [서식 제12호]').results[0].passage_id, 'form');
  assert.equal(search('제77조', { regulation_id: 'hidden' }).status, 'not_found');
  assert.equal(search('원내 커다란 악어 사육').status, 'no_evidence');
});
test('search includes exact source substrings and review flags only from its ACL-filtered store', () => {
  const { results } = search('내부연구 책임자를 변경하려면 어느 서식을 써야 하나?');
  assert.deepEqual(results.slice(0,2).map(r => r.passage_id), ['rule', 'form']);
  for (const hit of results) {
    const p = store.passages.find(p => p.edition_id === hit.edition_id && p.id === hit.passage_id);
    assert.ok(p.text.includes(hit.quote));
    assert.equal(hit.original_path, undefined);
  }
  const empty = { documents: [], passages: store.passages };
  assert.equal(searchRegulations(empty, { query: '내부연구' }).results.length, 0);
});
test('foreign, ambiguous and unavailable references never resolve to a same-numbered form', () => {
  const old = { ...form, edition_id: 'old' };
  assert.deepEqual(relatedPassages([other, old, form], rule, research), [form]);
  assert.deepEqual(relatedPassages([other, old], rule, research), []);
  assert.deepEqual(relatedPassages([form, { ...form, id: 'duplicate' }], rule, research), []);
  assert.deepEqual(relatedPassages([form], { ...rule, text: '「가상보관지침」 [서식 제12호]' }, research), []);
  assert.deepEqual(relatedPassages([form], rule, unrelated), []);
});

test('업무 맥락과 구어체 어미가 들어가도 제목의 핵심 명사로 조문을 찾는다', () => {
  const item = passage(unrelated, 'test-handle', 'article', '제5조(봉투와 우표)', '합성 표기입니다.', { article:'제5조' });
  const result = searchRegulations({documents:[unrelated], passages:[item]}, {
    regulation_id:unrelated.id, query:'행사 준비에 쓰이는 봉투와 우표를 어떻게 처리하나요?',
  });
  assert.equal(result.results[0]?.passage_id, item.id);
});
test('the delegation table carries its exception and asks for ambiguous task conditions', () => {
  assert.deepEqual(relatedPassages([exception, rule], row, delegation), [exception]);
  assert.equal(search('이 업무의 전결권자는 누구인가?').status, 'needs_clarification');
  const result = search('우편 전결권자');
  assert.equal(result.status, 'needs_clarification');
  assert.ok(result.results.some(r => r.passage_id === 'exception'));
  assert.equal(result.results[0].section_type, 'authority_row');
});
test('budget search enforces year and one scope, preserving common procedures and review status', () => {
  assert.equal(search('예산 집행').status, 'needs_clarification');
  assert.equal(search('2026년 예산 집행').status, 'out_of_scope');
  assert.equal(search('정책연구 회의비', { budget_scope: '기관공통' }).status, 'needs_clarification');
  const result = search('회의비', { budget_scope: 'R&D' });
  assert.equal(result.status, 'ok');
  assert.deepEqual(new Set(result.results.map(r => r.budget_scope)), new Set(['R&D','공통']));
  assert.ok(result.results.every(r => r.requires_original_review && r.budget_year === 2022));
});
test('unknown temporal coverage and a future edition are reported, and unrelated domains stay out', () => {
  assert.equal(search('시험연구규칙 제77조', { as_of: '2020-04-01' }).results.length, 0);
  assert.equal(search('시험연구규칙 제77조', { as_of: '2025-05-15' }).status, 'date_unverified');
  assert.equal(search('시험연구규칙 제77조 2025-05-15 기준').status, 'date_unverified');
  assert.equal(search('시험연구규칙 제77조', { as_of: '2025-02-29' }).status, 'needs_clarification');
  assert.equal(search('채움건강 참여자 모집').status, 'out_of_scope');
});

test('기준일 검색에서 구판 원문을 조회하고 폐지일과 미확인 시행일을 구분한다', () => {
  const old = {...research, edition_id:'old-edition', effective_on:'2017-01-01', repealed_on:'2019-02-01'};
  const unknown = {...research, edition_id:'uncertain', effective_on:null, amended_on:'2019-01-10'};
  const historical = [old, unknown, research];
  const archive = {documents:[], passages:[], history:historical, passagesForEdition(edition) {
    const doc = historical.find(d => d.edition_id === edition);
    return [passage(doc, 'item-' + edition, 'article', '제77조(합성 조문)', '합성 조문', {article:'제77조'})];
  }};
  const ask = as_of => searchRegulations(archive, {query:'시험연구규칙 제77조', as_of});
  assert.deepEqual(ask('2018-05-01').results.map(r => r.edition_id), ['old-edition']);
  assert.deepEqual(ask('2019-02-01').results.map(r => r.edition_id), ['uncertain']);
  const later = ask('2021-06-01');
  assert.equal(later.status,'date_unverified');
  assert.deepEqual(later.results.map(r => r.edition_id), [research.edition_id, 'uncertain']);
});

// ---- Review findings S1–S15 and C2 (search side). All regulations below are synthetic. ----
const article = (document, number, title, text, extra = {}) =>
  passage(document, document.id + '-' + number, 'article', '제' + number + '조(' + title + ')', text, { article: '제' + number + '조', ...extra });
const ids = response => response.results.map(r => r.passage_id);
const scoped = (document, item, tag = '') => ['정책연구', 'R&D', '기관공통', '공통'].map(scope =>
  passage(document, document.id + '-' + item + '-' + scope, 'section', scope + ' ' + item, scope + ' ' + item + ' 지급 기준 시험 ' + tag,
    { budget_scope: scope, requires_original_review: true }));
const staff = doc('staff', null, '모의인사규정');
const leave = article(staff, 10, '휴직', '직원이 질병, 육아 또는 학업으로 휴직을 신청하려면 별지 제1호 서식의 휴직원을 휴직 예정일 30일 전까지 제출한다.');
const comeback = article(staff, 11, '복직', '휴직 사유가 없어진 직원은 지체 없이 복직하여야 하며 부서장은 복직 대상을 확인한다.');
const discipline = article(staff, 12, '징계', '직원의 의무를 위반한 때에는 인사위원회의 의결을 거쳐 징계한다.');
const annual = article(staff, 20, '연차휴가', '연차휴가 이용 대상과 일수는 근속기간에 따르며 사용 3일 전까지 부서장에게 알린다.');
const leaveForm = passage(staff, 'staff-f1', 'appendix', '[별지 제1호 서식] 휴직원', '휴직원 성명 소속 휴직 기간');
const staffStore = { documents: [staff], passages: [leave, comeback, discipline, annual, leaveForm] };
const ask = (target, query, more = {}) => searchRegulations(target, { query, ...more });

test('S1 · 예산 구분 낱말(R&D, 정책연구)이 들어간 일반 질문을 예산 범위로 걸러내지 않는다', () => {
  const lab = doc('lab', 'research', '모의과제규정');
  const change = article(lab, 12, '연구책임자 변경', 'R&D 과제와 정책연구 과제의 연구책임자를 변경하려면 변경신청서를 제출한다.');
  const s = { documents: [lab, budget], passages: [change, ...scoped(budget, '회의비')] };
  for (const query of ['정책연구 과제의 연구책임자를 바꾸려면 무엇을 제출하나요?', '모의과제규정 R&D 과제 연구책임자 변경']) {
    const response = ask(s, query);
    assert.equal(response.status, 'ok', query);
    assert.equal(response.results[0].passage_id, change.id, query);
  }
  assert.deepEqual(ids(ask(s, 'R&D 과제 제12조', { regulation_id: 'lab' })), [change.id]);
  assert.deepEqual(ids(ask(s, '기관공통 과제 연구책임자 변경', { regulation_id: 'lab' })), [change.id]);
  // The scope word still selects the budget scope in a budget search.
  assert.deepEqual(new Set(ask(s, '정책연구 회의비').results.map(r => r.budget_scope)), new Set(['정책연구', '공통']));
});

test('S2 · 기준일 검색에서 시행일이 있는 다른 규정이 더 관련 있는 규정을 밀어내지 않는다', () => {
  const dated = doc('project', 'research', '모의과제운영규정', { effective_on: '2021-03-02' });
  const trip = doc('trip', null, '모의출장규정');
  const settle = article(trip, 6, '여비 정산', '출장 종료 후 여비를 정산한다.');
  const s = { documents: [dated, trip], passages: [article(dated, 18, '과제 정산', '과제 종료 후 연구비를 정산한다.'), settle] };
  assert.equal(ask(s, '출장 종료 후 여비 정산', { limit: 1 }).results[0].passage_id, settle.id);
  const response = ask(s, '출장 종료 후 여비 정산', { as_of: '2024-01-01', limit: 1 });
  assert.equal(response.status, 'date_unverified');
  assert.equal(response.results[0].passage_id, settle.id);
});

test('S3 · 띄어 쓴 낱말이 이어져 구판·시점 표현으로 읽히지 않는다', () => {
  const facility = doc('facility', null, '모의시설규정');
  const check = article(facility, 9, '시설 점검', '시설 점검 책임자는 분기마다 시설을 점검한다.');
  const rights = article(facility, 15, '판권 귀속', '연구 결과물의 판권은 기관에 귀속한다.');
  const full = article(facility, 10, '전문 게시', '규정을 개정하면 전문을 게시판에 게시한다.');
  const table = doc('table', 'delegation', '모의전결규정');
  const amend = passage(table, 'amend', 'authority_row', '기획 · 규정 제정 및 개정', '규정 제정 및 개정 ○');
  const s = { documents: [facility, table], passages: [check, rights, full, amend] };
  for (const [query, expected] of [['규정 개정 전결권자', amend.id], ['연구 판권 귀속', rights.id], ['규정 개정 전문 게시', full.id],
    ['해당 시설 점검 책임자', check.id], ['교육 담당 시설 점검 책임자', check.id]]) {
    const response = ask(s, query);
    assert.equal(response.status, 'ok', query);
    assert.equal(response.results[0]?.passage_id, expected, query);
  }
  for (const query of ['모의시설규정 개정 전 시설 점검', '구판 시설 점검', '현행 시설 점검 책임자', '모의시설규정 개정 이전의 시설 점검'])
    assert.equal(ask(s, query).status, 'date_unverified', query);
  // "개정 전후" asks about a change over time but not for the superseded edition only.
  const compare = ask(s, '시설 점검 개정 전후');
  assert.equal(compare.status, 'date_unverified');
  assert.equal(compare.results[0]?.passage_id, check.id);
});

test('S4 · 대상자·참여자 모집을 묻는 원내규정 질문을 사업지침으로 돌려보내지 않는다', () => {
  const hire = article(staff, 3, '채용 원칙', '직원의 신규채용 대상자 모집 공고는 14일 이상 게시한다.');
  const s = { documents: [staff], passages: [hire, leave] };
  for (const more of [{}, { regulation_id: 'staff' }])
    assert.deepEqual(ids(ask(s, '신규채용 대상자 모집 공고 기간', more)), [hire.id]);
  assert.equal(ask(s, '모의인사규정 신규채용 대상자 모집 공고').status, 'ok');
  for (const query of ['걷기 참여자 탈락 처리', '채움건강 참여자 모집', '활동량계 대상자 등록']) {
    const response = ask(s, query);
    assert.equal(response.status, 'out_of_scope', query);
    assert.deepEqual(response.results, []);
  }
});

test('S5 · "사전 결재"를 전결 질문으로 읽지 않고, 전결 질문은 계속 전결표에서 찾는다', () => {
  const trip = doc('trip', null, '모의출장규정');
  const apply = article(trip, 5, '출장 신청', '사전 결재 없이 출장을 간 경우 여비를 지급하지 아니한다.');
  const report = article(trip, 14, '결과 보고', '출장자는 귀임 후 이전 결과 보고서와 함께 결과를 보고한다.');
  const table = doc('table', 'delegation', '모의전결규정');
  const order = passage(table, 'order', 'authority_row', '복무 · 국내 출장 명령', '국내 출장 명령 ○');
  const s = { documents: [trip, table], passages: [apply, report, order] };
  for (const query of ['사전 결재 없이 출장을 간 경우 여비', '사전결재 없이 출장을 간 경우 여비'])
    assert.equal(ask(s, query).results[0]?.passage_id, apply.id, query);
  assert.equal(ask(s, '이전 결과 보고').results[0]?.passage_id, report.id);
  for (const query of ['국내 출장 명령 전결권자', '국내 출장 명령은 누가 전결하나요', '국내 출장 명령 위임전결'])
    assert.equal(ask(s, query).results[0]?.passage_id, order.id, query);
});

test('S6 · 조문 구조를 검수하지 않은 판본도 번호로 찾고 원본 대조 표시를 유지한다', () => {
  const gate = doc('gate', null, '모의출입규정');
  const plain = (id, text) => passage(gate, id, 'section', text.slice(0, 100), text, { article: null, requires_original_review: true });
  const s = { documents: [gate], passages: [plain('p1', '제1조(목적) 이 규정은 출입 관리를 정한다.'),
    plain('p7', '제7조(방문증 교부) 방문증은 안내실에서 교부한다.'), plain('p7b', '제7조의2(임시 방문증) 임시 방문증은 당일에만 쓴다.'),
    plain('t2', '[별표 2] 출입구역 구분표'), plain('f3', '[별지 제3호 서식] 방문 신청서')] };
  for (const [query, expected] of [['모의출입규정 제7조', 'p7'], ['모의출입규정 제7조의2', 'p7b'], ['모의출입규정 별표 2', 't2'],
    ['모의출입규정 별지 제3호 서식', 'f3'], ['모의출입규정 제7조에 따른 방문증 교부 절차', 'p7']]) {
    const response = ask(s, query);
    assert.equal(response.status, 'ok', query);
    assert.deepEqual(ids(response), [expected], query);
    assert.equal(response.results[0].requires_original_review, true);
    assert.match(response.message, /문단 제목/u);
  }
  assert.equal(ask(s, '모의출입규정 제9조').status, 'no_evidence');
  assert.doesNotMatch(ask(staffStore, '모의인사규정 제10조').message, /문단 제목/u);
});

test('S7 · 질문의 예산연도로 지침을 고르고, 연도 표기가 달라도 미보유 연도를 알아본다', () => {
  const b22 = doc('b22', 'budget', '모의예산지침 2022', { budget_year: 2022 });
  const b23 = doc('b23', 'budget', '모의예산지침 2023', { budget_year: 2023 });
  const two = { documents: [b22, b23], passages: [...scoped(b22, '회의비', '3만원'), ...scoped(b23, '회의비', '5만원')] };
  for (const query of ['2023년 회의비', '2023 회계연도 회의비', '２０２３년도 회의비', "'23년 회의비", 'FY2023 회의비']) {
    const response = ask(two, query, { budget_scope: 'R&D', limit: 2 });
    assert.equal(response.status, 'ok', query);
    assert.deepEqual(response.results.map(r => r.budget_year), [2023, 2023], query);
  }
  for (const query of ['2026년 회의비', '２０２６년 회의비', '2026 회계연도 회의비', '2026회계연도 회의비', "'26년 회의비", 'FY2026 회의비']) {
    const response = ask(two, query, { budget_scope: 'R&D' });
    assert.equal(response.status, 'out_of_scope', query);
    assert.deepEqual(response.results, []);
  }
  // Two years are held and the question names none: ask instead of mixing or guessing a year.
  const unspecified = ask(two, '회의비', { budget_scope: 'R&D' });
  assert.equal(unspecified.status, 'needs_clarification');
  assert.deepEqual(unspecified.results, []);
  assert.match(unspecified.message, /2022.*2023/u);
  const both = ask(two, '회의비');
  assert.equal(both.status, 'needs_clarification');
  assert.match(both.message, /기관공통.*2022/u);
  assert.equal(search('2022년 회의비', { budget_scope: 'R&D' }).status, 'ok');
  // The same holds when the item is not on the budget keyword list and the search is not routed.
  const report = article(staff, 30, '인건비 보고', '연구책임자는 인건비 지급 내역을 보고한다.');
  const pay = { documents: [b22, b23, staff], passages: [...scoped(b22, '인건비', '3만원'), ...scoped(b23, '인건비', '5만원'), report] };
  const anyYear = ask(pay, '정책연구 인건비 지급 기준');
  assert.equal(anyYear.status, 'needs_clarification');
  assert.match(anyYear.message, /2022, 2023/u);
  assert.ok(anyYear.results.every(r => r.budget_year === null));
  assert.equal(ask(pay, '2026년 정책연구 인건비 지급 기준').status, 'out_of_scope');
  assert.deepEqual(new Set(ask(pay, '2023년 정책연구 인건비 지급 기준').results.map(r => r.budget_year)), new Set([2023, null]));
  const other = ask(pay, '2026년 인건비 지급 내역 보고');
  assert.equal(other.results[0].passage_id, report.id);
  assert.ok(other.results.every(r => r.budget_year === null));
  assert.match(other.message, /다른 연도/u);
});

test('S8 · 예산 낱말이나 budget_scope만으로 다른 규정의 근거를 가리지 않는다', () => {
  const conduct = doc('conduct', null, '모의행동강령');
  const lecture = article(conduct, 15, '외부강의 신고', '외부강의를 한 직원은 강사료를 포함한 내용을 마친 날부터 10일 이내의 기한까지 신고한다.');
  const s = { documents: [budget, conduct, staff], passages: [...scoped(budget, '회의비'), lecture, leave] };
  const plain = ask(s, '외부강의 강사료 신고 기한');
  assert.equal(plain.status, 'ok');
  assert.equal(plain.results[0].passage_id, lecture.id);
  // A scope on a question the budget guideline cannot answer: documented needs_clarification, now with the candidates.
  for (const [query, expected] of [['외부강의 강사료 신고 기한', lecture.id], ['휴직 신청', leave.id]]) {
    const response = ask(s, query, { budget_scope: '기관공통' });
    assert.equal(response.status, 'needs_clarification', query);
    assert.equal(response.results[0]?.passage_id, expected, query);
    assert.ok(response.results.every(r => r.budget_scope === null));
    assert.match(response.message, /예산/u);
  }
  assert.equal(ask(s, '악어 사육', { budget_scope: '기관공통' }).status, 'no_evidence');
  assert.equal(ask(s, '회의비').status, 'needs_clarification');
  assert.deepEqual(ask(s, '회의비').results, []);
  // No readable document is registered as the budget guideline or the delegation table.
  const guide = doc('guide', null, '모의집행지침');
  const meeting = passage(guide, 'meeting', 'section', '회의비 집행 기준', '회의비는 1인당 3만원 이내로 집행한다.');
  const head = article(staff, 4, '원장 전결 사항', '원장은 직원의 임면에 관한 사항을 전결한다.');
  const bare = { documents: [guide, conduct, staff], passages: [meeting, lecture, head] };
  assert.equal(ask(bare, '회의비 집행 기준').results[0]?.passage_id, meeting.id);
  assert.equal(ask(bare, '외부강의 강사료 신고 기한').results[0]?.passage_id, lecture.id);
  assert.equal(ask(bare, '원장 전결 사항').results[0]?.passage_id, head.id);
});

test('S9 · 예산 낱말 목록에 없는 비목도 범위가 섞인 채 ok로 답하지 않는다', () => {
  const s = { documents: [budget, staff], passages: [...scoped(budget, '인건비'), leave] };
  const mixed = ask(s, '인건비 지급 기준');
  assert.equal(mixed.status, 'needs_clarification');
  assert.match(mixed.message, /기관공통/u);
  assert.deepEqual(mixed.results.map(r => r.budget_scope), ['공통']);
  for (const response of [ask(s, '정책연구 인건비 지급 기준'), ask(s, '인건비 지급 기준', { budget_scope: '정책연구' }),
    ask(s, '인건비 지급 기준', { regulation_id: 'budget', budget_scope: '정책연구' })]) {
    assert.equal(response.status, 'ok');
    assert.deepEqual(new Set(response.results.map(r => r.budget_scope)), new Set(['정책연구', '공통']));
  }
  // A question answered outside the budget guideline is not held back.
  assert.equal(ask(s, '휴직 신청 서류').status, 'ok');
  const report = article(staff, 30, '인건비 보고', '연구책임자는 인건비 지급 내역을 보고한다.');
  const led = ask({ documents: [budget, staff], passages: [...scoped(budget, '인건비'), report] }, '인건비 지급 내역 보고');
  assert.equal(led.status, 'ok');
  assert.equal(led.results[0].passage_id, report.id);
  assert.ok(led.results.every(r => [null, '공통'].includes(r.budget_scope)));
  assert.match(led.message, /예산 범위/u);
});

test('S10 · 문장으로 물어도 내용어가 맞으면 찾고, 흔한 낱말 하나로는 찾지 않는다', () => {
  for (const [query, expected] of [
    ['복직은 언제 신청하나요', comeback.id],
    ['연차를 쓰려면 누구한테 미리 말해야 하는지 알려줘', annual.id],
    ['제가 육아 때문에 휴직하고 싶은데 뭘 내야 하죠?', leave.id],
    ['몸이 아파서 몇 달 쉬어야 할 것 같은데 휴직이 가능한지 알고 싶어요', leave.id],
    ['다음 달부터 휴직을 신청하려는데 어떤 서류를 언제까지 제출하면 되는지 궁금합니다', leave.id],
    ['모의인사규정 징계는 어떻게 결정되는지 궁금해서 물어봅니다', discipline.id],
  ]) {
    const response = ask(staffStore, query);
    assert.equal(response.status, 'ok', query);
    assert.equal(response.results[0]?.passage_id, expected, query);
  }
  // "이용", "대상", "직원" occur in the regulation, but the subject of these questions does not.
  for (const query of ['주차장 이용 요금 할인', '주차 요금 대상', '구내식당 이용 대상 식권 가격', '원내 커다란 악어 사육', '직원 주차 요금'])
    assert.equal(ask(staffStore, query).status, 'no_evidence', query);
});

test('S11 · 띄어쓰기·전각 숫자·자모 분리 입력도 붙여 쓴 입력과 같은 결과를 낸다', () => {
  const records = doc('records', null, '문서관리규정');
  const keep = article(records, 9, '보존', '기록물의 보존기간은 5년으로 한다.');
  const manage = article(records, 10, '문서의 관리', '문서는 부서별로 관리한다.');
  const goods = doc('goods', null, '가상 물품 관리 규정');
  const dispose = article(goods, 22, '불용', '쓰지 않는 물품은 불용 처리한다.');
  const s = { documents: [records, goods], passages: [keep, manage, dispose] };
  assert.deepEqual(ids(ask(s, '문서관리규정 보존기간')), [keep.id]);
  assert.deepEqual(ids(ask(s, '문서 관리 규정 보존기간')), [keep.id]);
  assert.deepEqual(ids(ask(s, '문서 관리 규정 보존기간', { regulation_id: 'records' })), [keep.id]);
  assert.deepEqual(ids(ask(s, '가상 물품관리 규정 불용')), [dispose.id]);
  for (const query of ['제２２조', '제22조'.normalize('NFD')]) {
    assert.equal(ask(s, query).status, 'needs_clarification', query);
    assert.deepEqual(ids(ask(s, query, { regulation_id: 'goods' })), [dispose.id]);
  }
});

test('S12 · 폐지 기록이 있는 규정은 ok로 답하지 않고 폐지일과 등록 상태를 결과에 싣는다', () => {
  const gone = doc('gone', null, '모의수당규정', { effective_on: '2015-01-01', repealed_on: '2021-01-01' });
  const later = doc('later', null, '모의복지규정', { repealed_on: '2999-01-01' });
  const s = { documents: [gone, later, staff], passages: [article(gone, 3, '수당 금액', '가상 수당 금액은 월 10만원으로 한다.'),
    article(later, 3, '복지 포인트', '복지 포인트는 해마다 지급한다.'), leave] };
  const repealed = ask(s, '가상 수당 금액');
  assert.equal(repealed.status, 'date_unverified');
  assert.match(repealed.message, /폐지.*2021-01-01/u);
  assert.equal(repealed.results[0].repealed_on, '2021-01-01');
  assert.equal(repealed.results[0].registry_status, 'active');
  assert.deepEqual(ask(s, '가상 수당 금액', { as_of: '2026-12-10' }).results, []);
  const scheduled = ask(s, '복지 포인트 지급');
  assert.equal(scheduled.status, 'ok');
  assert.equal(scheduled.results[0].repealed_on, '2999-01-01');
  const current = ask(s, '휴직 신청 서류');
  assert.equal(current.status, 'ok');
  assert.doesNotMatch(current.message, /폐지/u);
  assert.equal(current.results[0].repealed_on, null);
  assert.equal(current.results[0].registry_status, 'active');
});

test('C2 · 활성 자료 묶음에 등록된 판본은 구판으로 내놓지 않고 등록 상태를 결과에 싣는다', () => {
  const now = doc('safe', null, '모의보안지침', { effective_on: '2024-01-01' });
  const old = { ...now, edition_id: 'safe-old', effective_on: '2019-01-01', repealed_on: '2024-01-01' };
  const withdrawn = doc('held', null, '모의반출지침', { lifecycle: 'withdrawn' });
  const all = [now, withdrawn, old];
  const s = { documents: [now], registered: [now, withdrawn], passages: [], history: all, passagesForEdition(edition) {
    const d = all.find(item => item.edition_id === edition);
    return [article(d, 5, '저장매체 반출', '저장매체 반출은 보안담당관 승인을 받는다 ' + edition)];
  } };
  const prior = ask(s, '구판 저장매체 반출');
  assert.equal(prior.status, 'date_unverified');
  assert.deepEqual(prior.results.map(r => r.edition_id), ['safe-old']);
  // Whatever a dated search returns from the history carries the registry state of that document.
  for (const hit of ask(s, '저장매체 반출', { as_of: '2025-01-01' }).results)
    assert.equal(hit.registry_status, hit.regulation_id === 'held' ? 'withdrawn' : 'active');
  // Before the store exposes `registered`, the active documents are the reference.
  const legacy = { ...s, registered: undefined, history: [now, old] };
  assert.deepEqual(ask(legacy, '구판 저장매체 반출').results.map(r => r.edition_id), ['safe-old']);
});

test('S13 · 한글·점 표기 날짜를 기준일로 쓰고, 날짜가 아닌 번호는 기준일로 읽지 않는다', () => {
  const lab = doc('lab', 'research', '모의과제규정', { effective_on: '2020-04-02' });
  const old = { ...lab, edition_id: 'lab-old', effective_on: '2017-01-01', repealed_on: '2020-04-02' };
  const all = [lab, old];
  const history = { documents: [lab], passages: [], history: all, passagesForEdition(edition) {
    return [article(all.find(d => d.edition_id === edition), 22, '연구책임자 변경', '연구책임자 변경 절차 ' + edition)];
  } };
  for (const query of ['모의과제규정 제22조 2018-06-01 기준', '2018년 6월 1일 기준 모의과제규정 제22조', '2018.6.1. 기준 모의과제규정 제22조',
    '2018. 6. 1. 기준 모의과제규정 연구책임자 변경']) {
    const response = ask(history, query);
    assert.equal(response.status, 'date_unverified', query);
    assert.deepEqual(response.results.map(r => r.edition_id), ['lab-old'], query);
  }
  for (const query of ['문서번호 2024-12-345 관련 휴직 신청', '전화 02-2024-12-3456 휴직 신청', '과제번호 2023-12-01234 휴직 신청', '접수번호 2024-13-45 휴직 신청']) {
    const response = ask(staffStore, query);
    assert.equal(response.status, 'ok', query);
    assert.equal(response.results[0].passage_id, leave.id, query);
  }
  // A real-looking but impossible date, or two different dates, is asked back instead of guessed.
  for (const query of ['2025-02-30 기준 휴직 신청', '2025년 2월 30일 기준 휴직 신청', '2024년 3월 1일 입사자의 2025년 3월 1일 휴직 신청'])
    assert.equal(ask(staffStore, query).status, 'needs_clarification', query);
  assert.equal(ask(staffStore, '2024년 3월 1일 입사자의 2025년 3월 1일 휴직 신청', { as_of: '2025-03-01' }).status, 'date_unverified');
});

test('S14 · 별지·서식 표기 차이, 부수 표현, 여러 번호 인용을 구분한다', () => {
  for (const query of ['모의인사규정 별지 제1호 서식', '모의인사규정 서식 제1호', '모의인사규정 별지서식 1호', '모의인사규정 별지 서식 제1호', '모의인사규정 별지 1호']) {
    const response = ask(staffStore, query);
    assert.equal(response.status, 'ok', query);
    assert.deepEqual(ids(response), [leaveForm.id], query);
  }
  const oath = passage(staff, 'staff-f2', 'appendix', '[서식 제2호] 서약서', '서약서 양식');
  const sheet = passage(staff, 'staff-f3', 'appendix', '[별지 3] 인사기록카드', '인사기록카드');
  const more = { documents: [staff], passages: [...staffStore.passages, oath, sheet] };
  assert.deepEqual(ids(ask(more, '모의인사규정 별지 제2호 서식')), [oath.id]);
  // 별지 3 is not labelled as a form: offer it as a candidate, do not assert it is 서식 제3호.
  const unsure = ask(more, '모의인사규정 서식 제3호');
  assert.equal(unsure.status, 'needs_clarification');
  assert.deepEqual(ids(unsure), [sheet.id]);
  assert.equal(ask(more, '모의인사규정 서식 제9호').status, 'no_evidence');
  // A count after 서식 is not a form number.
  for (const query of ['모의인사규정 휴직원 서식 2부 제출', '모의인사규정 휴직원 서식 3장 제출', '모의인사규정 휴직원 서식 2개를 제출'])
    assert.deepEqual(ids(ask(staffStore, query)), ids(ask(staffStore, '모의인사규정 휴직원 서식 제출')), query);
  assert.deepEqual(ids(ask(staffStore, '모의인사규정 휴직원 서식 제출')).slice(0, 2), [leave.id, leaveForm.id]);
  assert.deepEqual(relatedPassages([oath, { ...leave, text: '서약서 서식 2부를 제출한다.' }], { ...leave, text: '서약서 서식 2부를 제출한다.' }, staff), []);
  const levy = passage(staff, 'staff-t2', 'appendix', '별표 2 부과 기준', '부과 기준표');
  const tables = { documents: [staff], passages: [...staffStore.passages, levy] };
  for (const query of ['모의인사규정 별표 2', '모의인사규정 별표 2 부과 기준', '모의인사규정 별표 2 개정 내용', '모의인사규정 별표 2부터 확인'])
    assert.deepEqual(ids(ask(tables, query)), [levy.id], query);
  // Every cited number is returned, and a missing one is named.
  assert.deepEqual(ids(ask(staffStore, '모의인사규정 제10조와 제11조')), [leave.id, comeback.id]);
  assert.deepEqual(ids(ask(staffStore, '모의인사규정 제11조, 제10조, 별지 제1호 서식')), [comeback.id, leave.id, leaveForm.id]);
  const partial = ask(staffStore, '모의인사규정 제10조와 제99조');
  assert.deepEqual(ids(partial), [leave.id]);
  assert.match(partial.message, /제99조/u);
});

test('S15 · 발췌는 글자 중간에서 끊기지 않고, 맞는 근거의 발췌가 비지 않는다', () => {
  const sign = doc('sign', null, '모의기호규정');
  const quoteOf = (text, query = '모의기호규정 자물쇠') => {
    const item = passage(sign, 'item', 'article', '제1조(자물쇠)', text, { article: '제1조' });
    const [hit] = ask({ documents: [sign], passages: [item] }, query).results;
    assert.ok(hit.quote.length > 0 && text.includes(hit.quote));
    assert.ok(hit.quote.isWellFormed(), JSON.stringify(hit.quote.slice(0, 3) + '…' + hit.quote.slice(-3)));
    return hit.quote;
  };
  quoteOf('A' + '😀'.repeat(30) + ' 자물쇠 보관 기준을 정한다.');
  for (let lead = 0; lead < 4; lead++) quoteOf('가'.repeat(lead) + '자물쇠 ' + '𠀀'.repeat(200));
  assert.match(quoteOf('İ'.repeat(50) + ' 자물쇠 규칙'), /자물쇠/u);
  // The match is located the way it was matched: spacing and compatibility forms are ignored.
  assert.match(quoteOf('머리말 '.repeat(100) + '연구 책임자 지정 절차', '모의기호규정 연구책임자 지정'), /연구 책임자 지정/u);
  assert.match(quoteOf('머리말 '.repeat(100) + '제２２조에 따른 자물쇠'), /자물쇠/u);
});
