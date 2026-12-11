// Read-only acceptance test for the 2026-10-01 KHEPI pilot snapshot.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const { values } = parseArgs({ options: {
  originals: { type: 'string' },
  'focus-validator': { type: 'string' },
  scope: { type: 'string' },
  'public-mcp': { type: 'string' },
  help: { type: 'boolean' },
} });
if (values.help || !process.env.KHEPI_REGULATIONS_DATA || (values.scope && !['pilot', 'full'].includes(values.scope))) {
  console.log('KHEPI_REGULATIONS_DATA=<directory> node qa-local.mjs [--scope pilot|full] [--originals <originals-directory>] [--focus-validator <validate-regulation-focus.py>] [--public-mcp <start.mjs>]');
  process.exit(values.help ? 0 : 2);
}

const checks = [];
async function check(name, run) {
  let passed = false;
  try { await run(); passed = true; } catch {
    // SDK and assertion errors may contain excerpts. Print the check name only.
  }
  checks.push(passed);
  console.log(passed ? 'PASS' : 'FAIL', name);
}
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
async function * originalFiles(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const child = path.join(directory, entry.name);
    if (entry.isDirectory()) yield * originalFiles(child);
    else if (entry.isFile() && /\.hwpx?$/i.test(entry.name)) yield child;
  }
}

async function connect(entry, env = {}) {
  const client = new Client({ name: 'local-regulations-qa', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [entry], cwd: path.dirname(entry), env, stderr: 'ignore',
  });
  try { await client.connect(transport); } catch (err) {
    await transport.close();
    throw err;
  }
  return client;
}
async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  if (result.structuredContent) return result.structuredContent;
  return JSON.parse(result.content.find(part => part.type === 'text').text);
}

const names = ['list_regulations', 'search_regulations', 'get_regulation_passage', 'get_regulation_history',
  'get_regulation_outline', 'compare_regulation_editions', 'get_regulation_law_references', 'list_recent_revisions', 'get_corpus_overview'];
const localEntry = fileURLToPath(new URL('./start.mjs', import.meta.url));
const otherEntry = values['public-mcp'] ? path.resolve(values['public-mcp']) :
  fileURLToPath(new URL('../mobile-health-guidelines-mcp/start.mjs', import.meta.url));
let regs, publicGuide;
try {
  regs = await connect(localEntry, { KHEPI_REGULATIONS_DATA: path.resolve(process.env.KHEPI_REGULATIONS_DATA) });
  const ask = (query, extra = {}) => call(regs, 'search_regulations', { query, ...extra });
  const detail = hit => call(regs, 'get_regulation_passage', { edition_id: hit.edition_id, passage_id: hit.passage_id });
  const { documents } = await call(regs, 'list_regulations');
  const pilot = values.scope ? values.scope === 'pilot' : documents.length === 3;
  const expectedCount = pilot ? 3 : 61;
  const research = documents.find(doc => doc.title === '연구관리규정');
  const delegation = documents.find(doc => doc.title === '위임전결규정');
  const budget = documents.find(doc => doc.title.includes('예산편성') && doc.title.includes('집행지침'));
  const getSource = async (hit, doc) => {
    const data = await detail(hit);
    assert.equal(data.status, 'ok');
    assert.equal(hit.edition_id, doc.edition_id);
    assert.ok(hit.quote && data.text.includes(hit.quote));
    const url = new URL(data.original_url);
    assert.equal(url.protocol, 'http:');
    assert.equal(url.hostname, '127.0.0.1');
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10000) });
    assert.equal(response.status, 200);
    assert.equal(digest(new Uint8Array(await response.arrayBuffer())), doc.sha256);
    return data;
  };
  await check('도구 9종과 읽기 전용 선언', async () => {
    const { tools } = await regs.listTools();
    assert.deepEqual(tools.map(tool => tool.name).sort(), [...names].sort());
    assert.ok(tools.every(tool => tool.annotations?.readOnlyHint));
  });
  await check(`열람 가능 판본 ${expectedCount}건과 시행일 확인 상태`, () => {
    assert.ok(research && delegation && budget);
    assert.equal(documents.length, expectedCount);
    assert.equal(new Set(documents.map(doc => doc.regulation_id)).size, expectedCount);
    assert.equal(new Set(documents.map(doc => doc.edition_id)).size, expectedCount);
    assert.equal(documents.filter(doc => doc.effective_on).length, 1);
    assert.equal(research.effective_on, '2026-03-03');
  });
  await check('종류와 제목으로 목록 찾기', async () => {
    const expectedByType = pilot ? { 규정: 2, 규칙: 0, 지침: 1 } : { 규정: 26, 규칙: 8, 지침: 27 };
    for (const [type, count] of Object.entries(expectedByType)) {
      const listed = await call(regs, 'list_regulations', { document_type: type });
      assert.equal(listed.documents.length, count);
      assert.ok(listed.documents.every(doc => doc.document_type === type));
    }
    const listed = await call(regs, 'list_regulations', { title: '연구관리규정' });
    assert.ok(listed.documents.some(doc => doc.regulation_id === research.regulation_id));
    assert.ok(listed.documents.every(doc => doc.title.includes('연구관리규정')));
  });
  if (values.originals) await check(`열람 가능한 원문 ${expectedCount}건 SHA-256 대조`, async () => {
    const actual = [];
    for await (const file of originalFiles(values.originals)) actual.push(digest(await readFile(file)));
    assert.equal(actual.length, 61);
    const visible = documents.map(doc => doc.sha256);
    assert.equal(new Set(visible).size, expectedCount);
    assert.ok(visible.every(hash => actual.includes(hash)));
  });
  if (values['focus-validator']) await check('기준 색인 표 좌표·서식·예산 범위의 원문 XML 대조', async () => {
    const { stdout } = await promisify(execFile)(process.platform === 'win32' ? 'python' : 'python3', ['-B', path.resolve(values['focus-validator'])], { timeout: 60000 });
    const passed = stdout.split('\n').filter(line => line.startsWith('PASS '));
    assert.equal(passed.length, 3);
    for (const doc of [research, delegation, budget]) {
      assert.ok(passed.some(line => line.startsWith('PASS ' + doc.title + ':')));
    }
  });
  await check('자연어 연구 변경 질문에서 조문과 서식 회수', async () => {
    const { results } = await ask('내부연구의 연구책임자를 바꾸려면 어느 서식을 써야 하나요?');
    assert.ok(results.length <= 5);
    assert.ok(results.some(h => h.regulation_id === research.regulation_id && /^제\s*22\s*조/.test(h.heading)));
    assert.ok(results.some(h => h.regulation_id === research.regulation_id && /서식\s*제\s*8\s*호/.test(h.heading)));
  });
  await check('명시 조문 상세·동일판본 서식·원문 다운로드', async () => {
    const { results } = await ask('연구관리규정 제22조', { regulation_id: research.regulation_id });
    assert.match(results[0].heading, /^제\s*22\s*조/);
    const data = await getSource(results[0], research);
    const form = data.related.find(item => /서식\s*제\s*8\s*호/.test(item.heading));
    assert.equal(form.edition_id, research.edition_id);
    assert.match((await detail(form)).heading, /서식\s*제\s*8\s*호/);
  });
  await check('전결표 행·표시 열·예외 조문·원문 다운로드', async () => {
    const { results } = await ask('중장기 경영목표 수립 전결권자', { regulation_id: delegation.regulation_id });
    const hit = results.find(row => row.section_type === 'authority_row' && row.heading.includes('경영목표'));
    const data = await getSource(hit, delegation);
    const table = data.tables.find(t => t.cells.some(cell => cell.text.includes('○')));
    const mark = table.cells.find(cell => cell.text.includes('○'));
    assert.ok(table.cells.some(cell => cell.row < mark.row && cell.column === mark.column && cell.text.trim()));
    assert.ok(data.related.some(item => /^제\s*4\s*조/.test(item.heading) && item.edition_id === delegation.edition_id));
  });
  await check('정책연구 예산 범위·판본·원문 다운로드', async () => {
    const { results } = await ask('인건비 연구원 인건비', { regulation_id: budget.regulation_id, budget_scope: '정책연구' });
    assert.ok(results.length && results.every(hit => hit.regulation_id === budget.regulation_id));
    assert.ok(results.every(hit => ['정책연구', '공통'].includes(hit.budget_scope)));
    const hit = results.find(hit => hit.budget_scope === '정책연구');
    await getSource(hit, budget);
  });
  await check('예산 범위·전결 업무 조건 재질문', async () => {
    const vagueBudget = await ask('연구사업 예산을 집행할 때 어느 기준을 봐야 하나요?', { regulation_id: budget.regulation_id });
    assert.equal(vagueBudget.status, 'needs_clarification');
    const vagueTask = await ask('이 업무의 전결권자는 누구인가요?');
    assert.equal(vagueTask.status, 'needs_clarification');
  });
  await check('적용기준일·미보유 예산연도 판단 유보', async () => {
    const dated = await ask('위임전결규정 제4조', { regulation_id: delegation.regulation_id, as_of: '2026-01-01' });
    assert.equal(dated.status, 'date_unverified');
    const wrongYear = await ask('2026년 예산편성 및 집행지침 인건비', { regulation_id: budget.regulation_id, budget_scope: '정책연구' });
    assert.equal(wrongYear.status, 'out_of_scope');
    assert.equal(wrongYear.results.length, 0);
  });
  await check('등록된 판본 이력', async () => {
    const data = await call(regs, 'get_regulation_history', { regulation_id: research.regulation_id });
    assert.ok(data.editions.some(doc => doc.edition_id === research.edition_id && doc.effective_on === research.effective_on));
  });
  await check('미등록 근거 및 다른 판본 직접 조회', async () => {
    const selected = (await ask('연구관리규정 제22조', { regulation_id: research.regulation_id })).results[0];
    for (const args of [{ edition_id: research.edition_id, passage_id: 'missing-fixture' }, { edition_id: delegation.edition_id, passage_id: selected.passage_id }]) {
      const res = await call(regs, 'get_regulation_passage', args);
      assert.ok(res.status === 'not_found' && !res.text && !res.original_url);
    }
  });
  await check('검색 근거 없음 및 사업지침 자료군 구분', async () => {
    const absent = await ask('xyzqqznovalue987654');
    assert.equal(absent.status, 'no_evidence');
    assert.equal(absent.results.length, 0);
    const out = await ask('채움건강 앱에서 사업을 신청하는 방법');
    assert.equal(out.status, 'out_of_scope');
    assert.equal(out.results.length, 0);
  });
  if (values['public-mcp'] || existsSync(otherEntry)) await check('기존 공개지침 MCP 동시 연결과 근거 회수', async () => {
    publicGuide = await connect(otherEntry);
    const publicTools = await publicGuide.listTools();
    assert.ok(publicTools.tools.every(tool => !names.includes(tool.name)));
    const guide = await call(publicGuide, 'search_guidelines', { query: '채움건강에서 사업을 신청하는 순서', document_id: 'app-chaeum-2026' });
    const hit = guide.results.find(row => row.id === 'app-chaeum-2026-p008');
    assert.equal((await call(publicGuide, 'get_passage', { id: hit.id })).document_id, 'app-chaeum-2026');
    assert.ok((await call(regs, 'list_regulations', { title: '연구관리규정' })).documents.length);
  });
} catch {
  checks.push(false);
  console.log('FAIL 로컬 MCP 연결과 초기 목록');
} finally {
  await Promise.allSettled([regs?.close(), publicGuide?.close()]);
}
console.log(`결과 ${checks.filter(Boolean).length}/${checks.length} 통과`);
if (checks.includes(false)) process.exitCode = 1;
