import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import pkg from './package.json' with { type: 'json' };

const query = process.argv.slice(2).join(' ').trim();
if (query.length < 2 || query.length > 500) {
  console.error('사용법: node query.mjs "검색할 질문" (2~500자)');
  process.exitCode = 2;
} else {
  const client = new Client({ name: 'khepi-local-reader', version: pkg.version });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL('./start.mjs', import.meta.url))],
    env: process.env.KHEPI_REGULATIONS_DATA ? { KHEPI_REGULATIONS_DATA: process.env.KHEPI_REGULATIONS_DATA } : undefined,
  });
  let prompt;
  try {
    await client.connect(transport);
    const call = async (name, args) => (await client.callTool({ name, arguments: args })).structuredContent;
    const result = await call('search_regulations', { query });
    console.log(result.message);
    const hits = result.results ?? [];
    for (const [i, hit] of hits.entries()) {
      console.log('\n' + (i + 1) + '. ' + hit.title + ' · ' + hit.heading);
      console.log('시행일 ' + (hit.effective_on ?? '미확인') + (hit.requires_original_review ? ' · 원본 대조 필요' : ''));
      console.log(hit.quote);
    }
    if (result.status === 'store_unavailable') process.exitCode = 1;
    if (hits.length && process.stdin.isTTY && process.stdout.isTTY) {
      prompt = createInterface({ input: process.stdin, output: process.stdout });
      while (true) {
        const number = await prompt.question('\n본문을 볼 번호 (Enter로 종료) > ');
        if (!number.trim()) break;
        const hit = hits[Number(number) - 1];
        if (!hit) continue;
        const detail = await call('get_regulation_passage', { edition_id: hit.edition_id, passage_id: hit.passage_id });
        if (detail.status !== 'ok') { console.log(detail.message); continue; }
        console.log('\n' + detail.text);
        for (const link of detail.related) console.log('함께 볼 근거 · ' + link.heading);
        console.log(detail.original_url ? '원문 내려받기 (이 검색을 종료할 때까지 유효) ' + detail.original_url : '원본 해시 또는 접근 상태 확인 필요');
      }
    }
  } catch {
    console.error('로컬 검색을 실행할 수 없습니다. Node 실행 경로와 자료 등록 상태를 확인하세요.');
    process.exitCode = 1;
  } finally {
    prompt?.close();
    await client.close();
  }
}
