import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createRegulationServer } from '../server.mjs';
import { searchRegulations } from '../search.mjs';
import { citedLaws, compareEditions, passageKey, suggestTitles } from '../insights.mjs';

// A synthetic store shaped like the view store.mjs returns. Two editions of one regulation and two other regulations.
const doc = (id, title, edition, fields = {}) => ({ id, title, edition_id: id + '@' + edition, document_type: '규정', sha256: edition.repeat(64).slice(0, 64), ...fields });
const passage = (document, key, heading, text, fields = {}) => ({
  id: 'p-' + document.edition_id + '-' + key, document_id: document.id, edition_id: document.edition_id,
  heading, section_type: 'article', text, requires_original_review: false, ...fields });

const travelOld = doc('reg-travel', '합성출장규정', 'a', { received_on: '2023-01-10', amended_on: '2023-01-02', effective_on: '2023-01-02' });
const travelNew = doc('reg-travel', '합성출장규정', 'b', { received_on: '2025-03-05', amended_on: '2025-03-01', effective_on: '2025-03-01' });
const leave = doc('reg-leave', '합성휴가규정', 'c', { received_on: '2024-06-01', amended_on: '2024-05-20' });
const audit = doc('reg-audit', '합성감사규칙', 'd', { document_type: '규칙', received_on: '2022-02-02', lifecycle: 'withdrawn' });

const editions = new Map([
  [travelOld.edition_id, [
    passage(travelOld, 1, '제1조(목적)', '이 규정은 「공무원 여비 규정」 제16조에 준하여 출장 여비를 정한다.', { article: '제1조' }),
    passage(travelOld, 2, '제2조(숙박비)', '숙박비는 1박 7만원을 한도로 한다.', { article: '제2조' }),
    passage(travelOld, 3, '제3조(정산)', '출장 후 7일 이내에 정산한다.', { article: '제3조' }),
  ]],
  [travelNew.edition_id, [
    passage(travelNew, 1, '제1조(목적)', '이 규정은  「공무원 여비 규정」 제16조에 준하여\n출장 여비를 정한다.', { article: '제1조' }),
    passage(travelNew, 2, '제2조(숙박비)', '숙박비는 1박 10만원을 한도로 한다. 다만, 「국가재정법」 제5조 및 제6조와 같은 법 시행령 제3조에 따른 경우는 예외로 한다.', { article: '제2조' }),
    passage(travelNew, 4, '제4조(국외 출장)', '국외 출장은 공공기관의 운영에 관한 법률 제26조와 합성휴가규정 제3조를 따른다. 「합성휴가규정」 제5조도 같다.', { article: '제4조' }),
    passage(travelNew, 5, '[별표 1] 여비 지급표', '등급별 지급액', { section_type: 'appendix', requires_original_review: true }),
  ]],
  [leave.edition_id, [passage(leave, 1, '제1조(목적)', '휴가에 관한 사항을 정한다. 근로기준법 제60조를 따른다.')]],
  [audit.edition_id, [passage(audit, 1, '제1조(목적)', '감사에 관한 사항을 정한다.', { article: '제1조' })]],
]);
const store = {
  version: 'v-test', documents: [travelNew, leave], registered: [travelNew, leave, audit],
  history: [travelNew, leave, audit, travelOld],
  passages: [...editions.get(travelNew.edition_id), ...editions.get(leave.edition_id)],
  passagesForEdition: id => editions.get(id) ?? [],
  findPassage: () => null, passageRendition: () => null,
};

async function connect(t) {
  const server = createRegulationServer(async () => store, { linkFor: () => null });
  const client = new Client({ name: 'insights-test', version: '0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  t.after(() => client.close());
  return async (name, args = {}) => {
    const response = await client.callTool({ name, arguments: args });
    assert.ok(!response.isError, name + ': ' + response.content?.[0]?.text);
    assert.deepEqual(JSON.parse(response.content[0].text), response.structuredContent);
    return response.structuredContent;
  };
}

test('조문 키는 article 필드가 없어도 제목의 조문 번호로 정하고, 별표는 제목으로 구분한다', () => {
  assert.equal(passageKey({ article: '제 10 조의2', heading: 'x', section_type: 'article' }), '제10조의2');
  assert.equal(passageKey({ heading: '제3조(정산)', section_type: 'section' }), '제3조');
  assert.equal(passageKey({ heading: '[별표 1] 여비 지급표', section_type: 'appendix' }), 'appendix:[별표1]여비지급표');
  // A form that quotes an article number in its title is still a form.
  assert.equal(passageKey({ heading: '제3조 관련 서식', section_type: 'appendix' }), 'appendix:제3조관련서식');
});

test('판본 비교는 공백 차이를 변경으로 세지 않고 신설·삭제·변경을 가린다', () => {
  const rows = compareEditions(editions.get(travelOld.edition_id), editions.get(travelNew.edition_id));
  const byKey = Object.fromEntries(rows.map(r => [r.key, r.change]));
  assert.deepEqual(byKey, { '제1조': 'unchanged', '제2조': 'changed', '제4조': 'added', 'appendix:[별표1]여비지급표': 'added', '제3조': 'removed' });
  // Two passages under one key are compared in order, not collapsed.
  const twice = compareEditions([{ heading: '부칙', section_type: 'supplement', text: '가' }, { heading: '부칙', section_type: 'supplement', text: '나' }],
    [{ heading: '부칙', section_type: 'supplement', text: '가' }, { heading: '부칙', section_type: 'supplement', text: '다' }, { heading: '부칙', section_type: 'supplement', text: '라' }]);
  assert.deepEqual(twice.map(r => r.change), ['unchanged', 'changed', 'added']);
});

test('법령 인용은 낫표 안 이름과 조문 번호가 따르는 법령명을 잡고, 원내 규정과 상대 지칭은 가른다', () => {
  const laws = citedLaws(editions.get(travelNew.edition_id), ['합성출장규정', '합성휴가규정']);
  const found = Object.fromEntries(laws.map(l => [l.name, l]));
  assert.deepEqual(Object.keys(found).sort(), ['공공기관의 운영에 관한 법률', '공무원 여비 규정', '국가재정법', '합성휴가규정'].sort());
  assert.equal(found['국가재정법'].kind, 'statute');
  assert.deepEqual(found['국가재정법'].articles, ['제5조', '제6조']);
  assert.equal(found['공공기관의 운영에 관한 법률'].kind, 'statute');
  assert.deepEqual(found['공공기관의 운영에 관한 법률'].articles, ['제26조']);
  // A bracketed name that is not a statute and not a readable regulation is reported, but not as a statute.
  assert.equal(found['공무원 여비 규정'].kind, 'internal');
  assert.equal(found['합성휴가규정'].kind, 'internal');
  assert.deepEqual(found['합성휴가규정'].articles, ['제5조']);
  // "같은 법 시행령" names no statute by itself.
  assert.ok(!laws.some(l => /같은/u.test(l.name)));
  assert.equal(laws[0].kind, 'statute');
  // Sentence words before an unbracketed name are not part of it.
  const plain = citedLaws([{ id: 'x', text: '위원회는 다음 각 호에 따라 개인정보 보호법 제15조제1항을 준수한다. 관련 법 제3조는 제외한다.' }]);
  assert.deepEqual(plain.map(l => [l.name, l.articles]), [['개인정보 보호법', ['제15조']]]);
  assert.deepEqual(citedLaws([{ id: 'y', text: '법령이 정하는 바에 따른다. 방법 제1조.' }]).map(l => l.name), ['방법'].filter(() => false));
});

test('이름 후보는 비슷한 순으로 주고 무관한 이름은 주지 않는다', () => {
  assert.deepEqual(suggestTitles(store.registered, '합성 출장 규칙').map(d => d.title)[0], '합성출장규정');
  assert.deepEqual(suggestTitles(store.registered, '주차장 운영'), []);
});

test('검색은 규정명이 둘 이상에 해당하면 후보를 함께 돌려준다', () => {
  const result = searchRegulations(store, { query: '합성출장규정과 합성휴가규정의 목적' });
  assert.equal(result.status, 'needs_clarification');
  assert.deepEqual(result.candidates.map(c => c.title).sort(), ['합성출장규정', '합성휴가규정']);
  assert.ok(result.candidates.every(c => c.regulation_id && c.document_type));
});

test('새 도구는 MCP로 목차·판본 비교·인용 법령·최근 개정·수록 현황을 돌려준다', async t => {
  const call = await connect(t);

  const outline = await call('get_regulation_outline', { regulation_id: 'reg-travel' });
  assert.equal(outline.status, 'ok');
  assert.equal(outline.edition_id, travelNew.edition_id);
  assert.deepEqual(outline.section_counts, { article: 3, appendix: 1 });
  assert.equal(outline.requires_original_review_count, 1);
  assert.deepEqual(outline.rows.map(r => r.key), ['제1조', '제2조', '제4조', 'appendix:[별표1]여비지급표']);
  assert.ok(outline.rows.every(r => r.passage_id && !('text' in r)));
  const paged = await call('get_regulation_outline', { regulation_id: 'reg-travel', edition_id: travelOld.edition_id, limit: 2 });
  assert.deepEqual([paged.total, paged.next_offset, paged.rows.length], [3, 2, 2]);
  assert.equal((await call('get_regulation_outline', { regulation_id: 'reg-none' })).status, 'not_found');
  assert.equal((await call('get_regulation_outline', { regulation_id: 'reg-travel', edition_id: leave.edition_id })).status, 'not_found');

  const diff = await call('compare_regulation_editions', { regulation_id: 'reg-travel' });
  assert.equal(diff.status, 'ok');
  assert.deepEqual([diff.from.edition_id, diff.to.edition_id], [travelOld.edition_id, travelNew.edition_id]);
  assert.deepEqual(diff.counts, { added: 2, removed: 1, changed: 1, unchanged: 1 });
  assert.deepEqual(diff.changes.map(c => c.key + ':' + c.change).sort(), ['appendix:[별표1]여비지급표:added', '제2조:changed', '제3조:removed', '제4조:added'].sort());
  const one = await call('compare_regulation_editions', { regulation_id: 'reg-travel', article: '제 2조' });
  assert.equal(one.article, '제2조');
  assert.match(one.matches[0].before_text.text, /7만원/);
  assert.match(one.matches[0].after_text.text, /10만원/);
  const short = await call('compare_regulation_editions', { regulation_id: 'reg-travel', article: '제2조', max_chars: 200 });
  assert.equal(short.matches[0].after_text.truncated, false);
  assert.equal((await call('compare_regulation_editions', { regulation_id: 'reg-travel', article: '제99조' })).matches.length, 0);
  // Reversed order is honoured as given, and the same edition twice is not a comparison.
  const reversed = await call('compare_regulation_editions', { regulation_id: 'reg-travel', from_edition_id: travelNew.edition_id, to_edition_id: travelOld.edition_id });
  assert.deepEqual(reversed.counts, { added: 1, removed: 2, changed: 1, unchanged: 1 });
  assert.equal((await call('compare_regulation_editions', { regulation_id: 'reg-travel', from_edition_id: travelNew.edition_id, to_edition_id: travelNew.edition_id })).status, 'not_comparable');
  assert.equal((await call('compare_regulation_editions', { regulation_id: 'reg-leave' })).status, 'not_comparable');
  assert.equal((await call('compare_regulation_editions', { regulation_id: 'reg-travel', from_edition_id: leave.edition_id })).status, 'not_found');

  const laws = await call('get_regulation_law_references', { regulation_id: 'reg-travel' });
  assert.equal(laws.status, 'ok');
  const statute = laws.references.find(r => r.name === '국가재정법');
  assert.deepEqual([statute.kind, statute.articles, statute.location_count], ['statute', ['제5조', '제6조'], 1]);
  assert.match(statute.locations[0].heading, /제2조/);
  // Regulation text is not part of this answer; only names, article numbers and locations are.
  assert.ok(!JSON.stringify(laws).includes('10만원'));
  const none = await call('get_regulation_law_references', { regulation_id: 'reg-audit' });
  assert.deepEqual([none.total, none.registry_status], [0, 'withdrawn']);
  assert.match(none.message, /인용이 없다는 뜻은 아닙니다/);

  const recent = await call('list_recent_revisions', { since: '2024-01-01' });
  assert.deepEqual(recent.revisions.map(r => [r.title, r.revised_on, r.revised_on_basis, r.is_registered_edition]),
    [['합성출장규정', '2025-03-01', 'amended_on', true], ['합성휴가규정', '2024-05-20', 'amended_on', true]]);
  const all = await call('list_recent_revisions', { limit: 3 });
  assert.equal(all.total, 4);
  assert.deepEqual(all.revisions.map(r => r.revised_on), ['2025-03-01', '2024-05-20', '2023-01-02']);
  assert.equal(all.revisions[2].is_registered_edition, false);

  const summary = await call('get_corpus_overview');
  assert.deepEqual([summary.version, summary.regulation_count, summary.searchable_count, summary.held_edition_count], ['v-test', 3, 2, 4]);
  assert.deepEqual(summary.by_document_type, { 규정: 2, 규칙: 1 });
  assert.deepEqual(summary.by_registry_status, { active: 2, withdrawn: 1 });
  assert.deepEqual([summary.passage_count, summary.requires_original_review_count], [5, 1]);
  assert.deepEqual([summary.oldest_revision_on, summary.latest_revision_on], ['2022-02-02', '2025-03-01']);

  const near = await call('list_regulations', { title: '합성 출장 규칙' });
  assert.deepEqual([near.total, near.suggestions[0].title], [0, '합성출장규정']);
  assert.deepEqual((await call('list_regulations', { title: '출장' })).suggestions, []);
});

test('법령 인용은 상대 지칭과 조문 번호 뒤에 이어진 이름을 잘못 잡지 않는다', () => {
  const names = text => citedLaws([{ id: 'x', text }]).map(l => [l.name, l.articles]);
  assert.deepEqual(names('이 법 제3조, 같은 법 시행령 제4조, 법 제5조 및 동법 제6조, 제5조 및 국가재정법 제7조'), [['국가재정법', ['제7조']]]);
  assert.deepEqual(names('원장은 남녀고용평등과 일ㆍ가정 양립 지원에 관한 법률 제19조에 따라 허가한다.'),
    [['남녀고용평등과 일ㆍ가정 양립 지원에 관한 법률', ['제19조']]]);
  assert.deepEqual(names('「공공기관의 운영에 관한 법률」 제26조, 제27조 및 같은 법 시행령 제3조'), [['공공기관의 운영에 관한 법률', ['제26조', '제27조']]]);
  // An unbracketed name without an article number is too weak a signal to report.
  assert.deepEqual(names('관계 법령과 근로기준법을 준수한다.'), []);
});
