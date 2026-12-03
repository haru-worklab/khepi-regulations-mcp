import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { importCorpus } from '../store.mjs';

const corpus = 'internal_regulations';
const article = (number, text) => ({ article: '제' + number + '조', section_type: 'article', heading: '제' + number + '조', text });

describe('합성 자료의 실제 stdio 예외 검수', () => {
  let root, dataDir, client, ids, oldEdition;
  async function allow(names) {
    const path = join(dataDir, 'access.json');
    await writeFile(path + '.new', JSON.stringify({ allowed_regulations: names.map(name => ids.get(name)) }), { mode: 0o600 });
    await rename(path + '.new', path);
  }
  const visible = ['기한규정', '표본규정', '소모품지침', '배차규정'];
  async function call(name, args = {}) {
    const response = await client.callTool({ name, arguments: args });
    assert.ok(!response.isError, name);
    return response.structuredContent;
  }
  const search = (query, options = {}) => call('search_regulations', { query, ...options });
  const detail = hit => call('get_regulation_passage', { edition_id: hit.edition_id, passage_id: hit.passage_id });

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'khepi-protocol-'));
    dataDir = join(root, 'private');
    const originals = join(root, 'originals');
    await mkdir(originals);
    async function material(id, title, fields, entries) {
      const text = Buffer.from(title + '\n' + entries.map(p => p.text).join('\n'));
      const name = id + '.hwpx';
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
    const rest = [table, budget, delegation, restricted];
    async function release(version, materials) {
      const path = join(root, version + '.json');
      await writeFile(path, JSON.stringify({ corpus_id: corpus, version,
        documents: materials.map(m => m.doc), passages: materials.flatMap(m => m.passages) }));
      return importCorpus({ sourceIndex: path, originalsRoot: originals, dataDir });
    }
    const original = await release('initial', [first, ...rest]);
    oldEdition = original.documents.find(doc => doc.title === '기한규정').edition_id;
    const next = await release('revised', [revised, ...rest]);
    ids = new Map(next.documents.map(doc => [doc.title, doc.id]));
    await allow(visible);
    client = new Client({ name: 'synthetic-protocol-test', version: '1' });
    const server = fileURLToPath(new URL('../start.mjs', import.meta.url));
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [server],
      env: { KHEPI_REGULATIONS_DATA: dataDir }, stderr: 'pipe' }));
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
});
