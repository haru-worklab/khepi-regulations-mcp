import { after, before, describe, it, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { createRegulationServer } from '../server.mjs';
import { importCorpus, loadStore } from '../store.mjs';

const corpus = 'internal_regulations';
const article = (number, text) => ({ article: '제' + number + '조', section_type: 'article', heading: '제' + number + '조', text });

// HWPX is a ZIP container; the import refuses an original that does not start with this signature.
const zipSignature = Buffer.from('504b0304', 'hex');
// Longer than one default page, with a character outside the BMP every 40 so that a careless cut would split it.
const longText = Array.from({ length: 2000 }, (_, i) => '장문 ' + i + '행 한도 ' + (i + 1) * 1000 + '원 𠀀 표식').join('\n');
const unbroken = '가𠀀'.repeat(300);
const grid = (rows, columns, text) => ({ locator: '표 1', rows, columns,
  cells: Array.from({ length: rows * columns }, (_, i) => ({ row: Math.floor(i / columns), column: i % columns,
    rowspan: 1, colspan: 1, text: text + ' ' + i })) });

describe('합성 자료의 실제 stdio 예외 검수', () => {
  let root, dataDir, client, ids, oldEdition, oldLodging, serverLog = '';
  async function allow(names) {
    const path = join(dataDir, 'access.json');
    await writeFile(path + '.new', JSON.stringify({ allowed_regulations: names.map(name => ids.get(name)) }), { mode: 0o600 });
    await rename(path + '.new', path);
  }
  const visible = ['기한규정', '표본규정', '소모품지침', '배차규정', '휴면규정', '장문규정', '숙박규정'];
  async function call(name, args = {}) {
    const response = await client.callTool({ name, arguments: args });
    assert.ok(!response.isError, name);
    // Clients without structured output read the text block; both must say the same.
    assert.deepEqual(JSON.parse(response.content[0].text), response.structuredContent);
    return response.structuredContent;
  }
  const logged = async pattern => {
    for (let waited = 0; !pattern.test(serverLog) && waited < 10000; waited += 20) await new Promise(done => setTimeout(done, 20));
    return pattern.test(serverLog);
  };
  const search = (query, options = {}) => call('search_regulations', { query, ...options });
  const detail = hit => call('get_regulation_passage', { edition_id: hit.edition_id, passage_id: hit.passage_id });

  before(async () => {
    root = await mkdtemp(join(tmpdir(), '규정 MCP 시험-'));
    dataDir = join(root, 'private');
    const originals = join(root, 'originals');
    await mkdir(originals);
    async function material(id, title, fields, entries, body = title + '\n' + entries.map(p => p.text).join('\n'), name = id + '.hwpx') {
      const text = Buffer.concat([zipSignature, Buffer.from(body)]);
      await writeFile(join(originals, name), text);
      return {
        doc: { id, title, corpus_id: corpus, document_type: '규정', original_name: name,
          original_format: 'hwpx', sha256: createHash('sha256').update(text).digest('hex'), ...fields },
        passages: entries.map((p, index) => ({ id: id + '-' + index, document_id: id, corpus_id: corpus,
          requires_original_review: false, ...p })),
      };
    }
    const first = await material('clock-1', '기한규정', { effective_on: '2020-02-01' }, [article(1, '오래된 타이머 표식')]);
    const revised = await material('clock-2', '기한규정', { effective_on: '2025-02-01' }, [article(1, '새 타이머 표식')]);
    const table = await material('table', '표본규정', {}, [
      { section_type: 'appendix', heading: '별표 제1호', text: '칠판 단가 표본표', requires_original_review: true },
    ]);
    const budget = await material('supply', '소모품지침', { document_type: '지침', focus_key: 'budget', budget_year: 2025 }, [
      { section_type: 'section', heading: '시험 구매', text: '시험 구매에서 천 조각 정산', budget_scope: '정책연구' },
    ]);
    const delegation = await material('dispatch', '배차규정', { focus_key: 'delegation' }, [
      article(4, '모형 배차의 예외 절차'),
      ...['안쪽', '바깥'].map(direction => ({ section_type: 'authority_row', heading: '트럭 ' + direction,
        text: '트럭 배차 ' + direction, authority_roles: [direction] })),
    ]);
    const restricted = await material('restricted', '무지개보관규정', {}, [article(9, '샛별자물쇠 표식')]);
    const dormant = await material('dormant', '휴면규정', { lifecycle: 'withdrawn', effective_on: '2015-01-01' }, [article(1, '겨울잠 굴뚝 표식')]);
    const long = await material('long', '장문규정', {}, [
      { ...article(1, longText), tables: [grid(40, 5, '큰 표 칸')] },
      { ...article(2, unbroken), tables: [grid(1, 2, '작은 표 칸')] },
    ]);
    // The same original indexed twice: first with an extraction error, then corrected and reviewed.
    const lodging = (fields, text) => material('lodging', '숙박규정', fields, [article(1, text)], '숙박규정 원문', 'lodging.hwpx');
    const misread = await lodging({}, '숙박비 한도는 1박 10만원으로 한다.');
    const corrected = await lodging({ review_status: '검수완료' }, '숙박비 한도는 1박 7만원으로 한다.');
    const rest = [table, budget, delegation, restricted, dormant, long];
    async function release(version, materials) {
      const path = join(root, version + '.json');
      await writeFile(path, JSON.stringify({ corpus_id: corpus, version,
        documents: materials.map(m => m.doc), passages: materials.flatMap(m => m.passages) }));
      return importCorpus({ sourceIndex: path, originalsRoot: originals, dataDir });
    }
    const original = await release('initial', [first, misread, ...rest]);
    oldEdition = original.documents.find(doc => doc.title === '기한규정').edition_id;
    ids = new Map(original.documents.map(doc => [doc.title, doc.id]));
    await allow(['숙박규정']);
    oldLodging = loadStore(dataDir).passages.find(p => p.text.includes('10만원'));
    const next = await release('revised', [revised, corrected, ...rest]);
    ids = new Map(next.documents.map(doc => [doc.title, doc.id]));
    await allow(visible);
    client = new Client({ name: 'synthetic-protocol-test', version: '1' });
    const server = fileURLToPath(new URL('../start.mjs', import.meta.url));
    const transport = new StdioClientTransport({ command: process.execPath, args: [server],
      env: { KHEPI_REGULATIONS_DATA: dataDir }, stderr: 'pipe' });
    transport.stderr.setEncoding('utf8').on('data', text => { serverLog += text; });
    await client.connect(transport);
  });

  after(async () => {
    try { await client?.close(); } finally { if (root) await rm(root, { recursive: true, force: true }); }
  });

  it('판본 1 · 개정 사이 날짜는 구판을 인용하고 효력 판단을 유보한다', async () => {
    const response = await search('기한규정 제1조', { as_of: '2024-01-01' });
    assert.equal(response.status, 'date_unverified');
    assert.deepEqual(response.results.map(h => h.edition_id), [oldEdition]);
    assert.equal((await detail(response.results[0])).text, '오래된 타이머 표식');
  });
  it('판본 2 · 가장 이른 시행일 전에는 이후 조문을 제공하지 않는다', async () => {
    const response = await search('기한규정 제1조', { as_of: '2019-01-01' });
    assert.equal(response.status, 'date_unverified');
    assert.deepEqual(response.results, []);
  });
  it('판본 3 · 시행일 미확인 판본은 근거와 확인 상태를 함께 제공한다', async () => {
    const response = await search('표본규정 별표 제1호', { as_of: '2026-04-03' });
    assert.equal(response.status, 'date_unverified');
    assert.equal(response.results.length, 1);
    assert.equal(response.results[0].effective_on, null);
  });

  it('범위 1 · 공개 사업지침 질문은 원내규정으로 답하지 않는다', async () => {
    const response = await search('채움건강 활동량계');
    assert.equal(response.status, 'out_of_scope');
    assert.deepEqual(response.results, []);
  });
  it('범위 2 · 자료에 없는 검색어는 근거 없음으로 처리한다', async () => {
    const response = await search('오각성운가마솥');
    assert.equal(response.status, 'no_evidence');
    assert.deepEqual(response.results, []);
  });
  it('범위 3 · 허용 규정에 해당 번호가 없으면 다른 규정의 조문을 반환하지 않는다', async () => {
    const response = await search('기한규정 제4조');
    assert.equal(response.status, 'no_evidence');
    assert.deepEqual(response.results, []);
  });

  it('권한 1 · 비허용 문서명이 목록과 검색에 드러나지 않는다', async () => {
    assert.deepEqual((await call('list_regulations', { title: '무지개보관' })).documents, []);
    assert.deepEqual((await search('샛별자물쇠')).results, []);
    const denied = await search('제9조', { regulation_id: ids.get('무지개보관규정') });
    assert.deepEqual(denied, await search('제9조', { regulation_id: 'unknown-id' }));
    assert.equal(denied.status, 'not_found');
  });
  it('권한 2 · 직접 조회한 비허용 판본과 이력은 미등록 ID와 같은 결과를 준다', async () => {
    await allow([...visible, '무지개보관규정']);
    let hit;
    try { [hit] = (await search('무지개보관규정 제9조')).results; } finally { await allow(visible); }
    const denied = await detail(hit);
    assert.equal(denied.status, 'not_found');
    assert.deepEqual(denied, await detail({ ...hit, edition_id: 'unknown-edition' }));
    const history = await call('get_regulation_history', { regulation_id: hit.regulation_id });
    assert.equal(history.status, 'not_found');
    assert.deepEqual(history, await call('get_regulation_history', { regulation_id: 'unknown-id' }));
  });
  it('권한 3 · 진행 중 세션에서 권한을 회수하면 이전 원문 링크를 차단한다', async () => {
    const [hit] = (await search('기한규정 제1조')).results;
    const link = (await detail(hit)).original_url;
    assert.equal(new URL(link).hostname, '127.0.0.1');
    assert.equal((await fetch(link, { method: 'HEAD' })).status, 200);
    await allow(visible.filter(name => name !== '기한규정'));
    try {
      assert.deepEqual((await call('list_regulations', { title: '기한규정' })).documents, []);
      assert.equal((await search('제1조', { regulation_id: hit.regulation_id })).status, 'not_found');
      assert.equal((await detail(hit)).status, 'not_found');
      assert.equal((await call('get_regulation_history', { regulation_id: hit.regulation_id })).status, 'not_found');
      const denied = await fetch(link);
      assert.equal(denied.status, 404);
      assert.equal(await denied.text(), '');
    } finally { await allow(visible); }
  });

  it('조건 1 · 적용할 예산 범위를 지정하기 전에는 확인 질문을 반환한다', async () => {
    const response = await search('소모품지침 시험 구매');
    assert.equal(response.status, 'needs_clarification');
    assert.deepEqual(response.results, []);
  });
  it('조건 2 · 전결표 후보가 둘이면 두 행과 예외를 제시하고 결재자 선택을 유보한다', async () => {
    const response = await search('트럭 전결권자');
    assert.equal(response.status, 'needs_clarification');
    assert.equal(response.results.filter(hit => hit.section_type === 'authority_row').length, 2);
    assert.ok(response.results.some(hit => hit.heading === '제4조'));
  });
  it('조건 3 · 미검수 표는 원문 대조 표시를 검색과 상세에서 유지한다', async () => {
    const { results } = await search('표본규정 별표 제1호');
    assert.equal(results[0].requires_original_review, true);
    const found = await detail(results[0]);
    assert.equal(found.requires_original_review, true);
    assert.match(found.review_note, /원문/);
    assert.deepEqual(found.tables, []);
  });

  it('등록 상태 · 현행이 아닌 등록 규정은 실제 상태와 함께 목록·이력·본문에 나오고 기본 검색에서는 빠진다', async () => {
    const listed = await call('list_regulations');
    assert.deepEqual([listed.total, listed.documents.length, listed.next_offset], [visible.length, visible.length, null]);
    const dormant = listed.documents.find(doc => doc.title === '휴면규정');
    assert.equal(dormant.registry_status, 'withdrawn');
    assert.ok(listed.documents.every(doc => doc === dormant || doc.registry_status === 'active'));
    assert.equal((await search('제1조', { regulation_id: dormant.regulation_id })).status, 'not_found');
    assert.deepEqual((await search('겨울잠 굴뚝')).results, []);
    // It is the registered edition, so a question about a previous edition must not present it as one.
    assert.deepEqual((await search('휴면규정 구판 제1조')).results, []);
    const dated = await search('휴면규정 제1조', { as_of: '2016-01-01' });
    assert.deepEqual(dated.results.map(hit => [hit.title, hit.registry_status, hit.repealed_on]), [['휴면규정', 'withdrawn', null]]);
    assert.equal((await detail(dated.results[0])).registry_status, 'withdrawn');
    const history = await call('get_regulation_history', { regulation_id: dormant.regulation_id });
    assert.deepEqual([history.registry_status, history.active_edition_id, history.registered_edition_id],
      ['withdrawn', null, dormant.edition_id]);
    const current = await call('get_regulation_history', { regulation_id: ids.get('기한규정') });
    assert.deepEqual([current.registry_status, current.editions.length], ['active', 2]);
    assert.equal(current.active_edition_id, current.registered_edition_id);
    const [hit] = (await search('기한규정 제1조')).results;
    assert.deepEqual([hit.registry_status, hit.repealed_on, hit.edition_id], ['active', null, current.active_edition_id]);
  });
  it('목록 나누기 · limit과 offset으로 나누어 받은 목록을 이으면 전체 목록과 같다', async () => {
    const whole = await call('list_regulations');
    const pages = [];
    for (let offset = 0; offset != null;) {
      const page = await call('list_regulations', { limit: 3, offset });
      assert.equal(page.total, whole.total);
      assert.ok(page.documents.length <= 3);
      pages.push(...page.documents);
      offset = page.next_offset;
    }
    assert.deepEqual(pages, whole.documents);
    const guidelines = await call('list_regulations', { document_type: '지침', limit: 1 });
    assert.deepEqual([guidelines.total, guidelines.documents.length, guidelines.next_offset], [1, 1, null]);
    const beyond = await call('list_regulations', { offset: 999 });
    assert.deepEqual([beyond.total, beyond.documents, beyond.next_offset], [whole.total, [], null]);
  });
  it('본문 나누기 1 · 긴 본문은 줄 끝에서 끊어 주고 이으면 원문과 같으며 큰 표는 첫 구간에만 싣는다', async () => {
    const [hit] = (await search('장문규정 제1조')).results;
    const first = await detail(hit);
    assert.deepEqual([first.offset, first.total_chars, first.truncated], [0, Array.from(longText).length, true]);
    const size = Array.from(first.text).length;
    assert.ok(size <= 20000 && size > 19800 && first.text.endsWith('\n'));
    assert.equal(first.next_offset, size);
    assert.deepEqual([first.tables.length, first.tables[0].cells.length, first.table_count, first.tables_omitted], [1, 200, 1, false]);
    let text = first.text, page = first, pages = 1;
    while (page.next_offset != null) {
      page = await call('get_regulation_passage', { edition_id: hit.edition_id, passage_id: hit.passage_id, offset: page.next_offset });
      assert.deepEqual([page.status, page.tables, page.table_count, page.tables_omitted], ['ok', [], 1, true]);
      text += page.text;
      pages++;
    }
    assert.equal(text, longText);
    assert.deepEqual([page.truncated, pages], [false, 3]);
    const past = await call('get_regulation_passage', { edition_id: hit.edition_id, passage_id: hit.passage_id, offset: first.total_chars + 5 });
    assert.deepEqual([past.status, past.text, past.truncated, past.next_offset], ['ok', '', false, null]);
  });
  it('본문 나누기 2 · 끊을 공백이 없으면 글자 단위로 끊고 대리 쌍을 가르지 않으며 작은 표는 구간마다 싣는다', async () => {
    const [hit] = (await search('장문규정 제2조')).results;
    const whole = await detail(hit);
    assert.deepEqual([whole.text, whole.total_chars, whole.truncated, whole.next_offset], [unbroken, 600, false, null]);
    let text = '';
    for (let offset = 0; offset != null;) {
      const page = await call('get_regulation_passage', { edition_id: hit.edition_id, passage_id: hit.passage_id, offset, max_chars: 101 });
      assert.ok(page.text.isWellFormed());
      assert.equal(Array.from(page.text).length, Math.min(101, 600 - offset));
      assert.deepEqual([page.tables.length, page.table_count, page.tables_omitted], [1, 1, false]);
      text += page.text;
      offset = page.next_offset;
    }
    assert.equal(text, unbroken);
  });
  it('색인 보정 · 보정 전 근거 ID는 교체된 문구임을 알리고 그 색인의 검수 상태를 보인다', async () => {
    const [hit] = (await search('숙박규정 제1조')).results;
    const current = await detail(hit);
    assert.deepEqual([current.text, current.review_status, current.superseded_rendition, current.superseded_note],
      ['숙박비 한도는 1박 7만원으로 한다.', '검수완료', false, null]);
    assert.equal(oldLodging.edition_id, hit.edition_id);
    assert.notEqual(oldLodging.id, hit.passage_id);
    const old = await detail({ edition_id: oldLodging.edition_id, passage_id: oldLodging.id });
    assert.deepEqual([old.status, old.text, old.review_status, old.superseded_rendition],
      ['ok', '숙박비 한도는 1박 10만원으로 한다.', null, true]);
    assert.match(old.superseded_note, /다시 검색/);
    assert.equal((await fetch(old.original_url, { method: 'HEAD' })).status, 200);
  });

  it('새 도구 · 실제 저장소에서 목차, 판본 비교, 인용 법령, 최근 개정, 수록 현황을 돌려준다', async () => {
    const regulation_id = ids.get('기한규정');
    const outline = await call('get_regulation_outline', { regulation_id });
    assert.equal(outline.status, 'ok');
    assert.ok(outline.rows.length >= 1 && outline.rows.every(row => row.passage_id && row.key));
    assert.equal((await detail({ edition_id: outline.edition_id, passage_id: outline.rows[0].passage_id })).status, 'ok');
    const diff = await call('compare_regulation_editions', { regulation_id, article: '제1조' });
    assert.equal(diff.status, 'ok');
    assert.equal(diff.from.edition_id, oldEdition);
    assert.equal(diff.matches[0].change, 'changed');
    assert.equal(diff.matches[0].before_text.text, '오래된 타이머 표식');
    assert.notEqual(diff.matches[0].after_text.text, diff.matches[0].before_text.text);
    assert.equal((await call('get_regulation_law_references', { regulation_id })).status, 'ok');
    const recent = await call('list_recent_revisions', { limit: 100 });
    assert.ok(recent.revisions.some(row => row.edition_id === oldEdition && !row.is_registered_edition));
    const summary = await call('get_corpus_overview');
    assert.equal(summary.regulation_count, (await call('list_regulations')).total);
    // A regulation outside the access list is as absent here as everywhere else.
    await allow(visible.filter(name => name !== '기한규정'));
    try {
      for (const name of ['get_regulation_outline', 'compare_regulation_editions', 'get_regulation_law_references'])
        assert.equal((await call(name, { regulation_id })).status, 'not_found', name);
      assert.ok(!(await call('list_recent_revisions', { limit: 100 })).revisions.some(row => row.regulation_id === regulation_id));
      assert.equal((await call('get_corpus_overview')).regulation_count, summary.regulation_count - 1);
    } finally { await allow(visible); }
  });

  it('입력 검증 · 정의되지 않은 입력값과 범위를 넘는 값은 검증 오류로 거부한다', async () => {
    for (const [name, args] of [
      ['list_regulations', { unknown: true }], ['list_regulations', { limit: 501 }],
      ['search_regulations', { query: '기한규정 제1조', extra: 1 }],
      ['get_regulation_passage', { edition_id: oldEdition, passage_id: 'p', max_chars: 50001 }],
    ]) {
      const response = await client.callTool({ name, arguments: args });
      assert.equal(response.isError, true, name);
      assert.match(response.content[0].text, /Input validation error/);
      assert.equal(response.structuredContent, undefined);
    }
  });
  it('입력 검증 · arguments 없이 호출한 목록 조회도 응답한다', async () => {
    const response = await client.request({ method: 'tools/call', params: { name: 'list_regulations' } }, CallToolResultSchema);
    assert.ok(!response.isError);
    assert.deepEqual([response.structuredContent.status, response.structuredContent.total], ['ok', visible.length]);
  });
  it('자료 오류 · 다른 계정에 열린 데이터 폴더는 store_unavailable로 답하고 원인은 서버 기록에만 남긴다', { skip: process.platform === 'win32' }, async () => {
    await chmod(dataDir, 0o755);
    try {
      const response = await client.callTool({ name: 'search_regulations', arguments: { query: '기한규정 제1조 타이머' } });
      assert.equal(response.isError, true);
      assert.equal(response.structuredContent.status, 'store_unavailable');
      assert.match(response.structuredContent.message, /현재 사용자만/);
      assert.deepEqual(JSON.parse(response.content[0].text), response.structuredContent);
      assert.ok(!JSON.stringify(response).includes('private'));
      assert.ok(await logged(/\[khepi-regulations\] search_regulations 자료 읽기 실패: .*0700/));
    } finally { await chmod(dataDir, 0o700); }
    assert.equal((await search('기한규정 제1조')).status, 'ok');
  });
  // Keep this one last: it reads everything the server logged during the tests above.
  it('서버 기록 · 데이터 폴더와 시작 점검 결과를 남기고 질문과 규정 본문은 남기지 않는다', async () => {
    assert.ok(await logged(new RegExp('시작 점검: 색인 버전 revised, 열람 가능한 등록 규정 ' + visible.length + '건')));
    assert.ok(serverLog.includes('[khepi-regulations] 데이터 폴더: ' + dataDir + ' (KHEPI_REGULATIONS_DATA 설정값)'));
    for (const marker of ['타이머', '샛별자물쇠', '오각성운가마솥', '겨울잠', '10만원']) assert.ok(!serverLog.includes(marker), marker);
  });
});

test('자료를 읽지 못하면 원인 분류만 응답하고 서버 기록에는 자료에서 온 글을 옮기지 않는다', async t => {
  const lines = [];
  t.mock.method(console, 'error', line => { lines.push(line); });
  const store = { version: 'v1', documents: [], registered: [], history: [], passages: [] };
  let failure;
  const server = createRegulationServer(() => { if (failure) throw failure; return store; }, { linkFor: () => null });
  const client = new Client({ name: 'failing-store-test', version: '1' });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  t.after(() => client.close());
  const list = () => client.callTool({ name: 'list_regulations', arguments: {} });
  assert.equal((await list()).structuredContent.status, 'ok');
  let parseError;
  try { JSON.parse('본문 금액 삼만원'); } catch (error) { parseError = error; }
  assert.match(parseError.message, /삼만원/);
  for (const [error, message, logLine] of [
    [Object.assign(new Error("ENOENT: no such file or directory, lstat '/숨은 폴더'"), { code: 'ENOENT', syscall: 'lstat' }),
      /^데이터 폴더를 찾을 수 없습니다\. /, /list_regulations 자료 읽기 실패: ENOENT: .*숨은 폴더/],
    [Object.assign(new Error("EACCES: permission denied, open '/숨은 폴더/regulations.sqlite'"), { code: 'EACCES', syscall: 'open' }),
      /^데이터 폴더나 그 안의 파일을 읽을 권한이 없습니다\. /, /자료 읽기 실패: EACCES: /],
    [Object.assign(new Error('spawnSync /숨은 폴더/helper ENOENT'), { code: 'ENOENT', syscall: 'spawnSync /숨은 폴더/helper' }),
      /^로컬 규정 색인과 접근 설정을 확인하세요\. /, /자료 읽기 실패: spawnSync .* ENOENT$/],
    [new Error('Windows 데이터 폴더 접근권한을 확인하세요.'), /^데이터 폴더가 /, /자료 읽기 실패: Windows 데이터 폴더 접근권한을 확인하세요\.$/],
    [Object.assign(new Error('file is not a database'), { code: 'ERR_SQLITE_ERROR' }),
      /^색인 파일을 읽을 수 없습니다\. /, /자료 읽기 실패: ERR_SQLITE_ERROR: file is not a database$/],
    [parseError, /^로컬 규정 색인과 접근 설정을 확인하세요\. /, /자료 읽기 실패: SyntaxError /],
    ['문자열로 던진 본문 삼만원', /^로컬 규정 색인과 접근 설정을 확인하세요\. /, /자료 읽기 실패: 원인을 알 수 없는 오류$/],
  ]) {
    failure = error;
    lines.length = 0;
    const response = await list();
    assert.equal(response.isError, true);
    assert.equal(response.structuredContent.status, 'store_unavailable');
    assert.match(response.structuredContent.message, message);
    assert.ok(!response.content[0].text.includes('숨은 폴더'));
    assert.equal(lines.length, 1);
    assert.match(lines[0], logLine);
    assert.ok(lines[0].startsWith('[khepi-regulations] ') && !lines[0].includes('삼만원'));
  }
  // A fault after the store was read is not a store problem; the result says so and the log says where.
  failure = undefined;
  store.registered = null;
  lines.length = 0;
  const broken = await list();
  assert.deepEqual([broken.isError, broken.structuredContent.status], [true, 'store_unavailable']);
  assert.match(broken.structuredContent.message, /^요청을 처리하는 중 서버 내부 오류/);
  assert.match(lines[0], /list_regulations 처리 실패: TypeError at .*server\.mjs/);
});
