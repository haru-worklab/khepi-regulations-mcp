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
