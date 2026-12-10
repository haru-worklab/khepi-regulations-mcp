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
    stderr: 'pipe',
  });
  // The server's log names the data folder and the cause. It is shown only when the search fails.
  let serverLog = '';
  transport.stderr.setEncoding('utf8').on('data', text => { serverLog = (serverLog + text).slice(-8000); });
  let prompt, failed;
  let step = '검색 서버를 시작하지 못했습니다. Node 실행 경로와 설치 상태를 확인하세요.';
  try {
    await client.connect(transport);
    step = '검색 서버가 요청을 처리하지 못했습니다.';
    const call = async (name, args) => {
      const response = await client.callTool({ name, arguments: args });
      if (!response.structuredContent) throw new Error(response.content?.find(part => part.type === 'text')?.text ?? '응답 내용 없음');
      return response.structuredContent;
    };
    const result = await call('search_regulations', { query });
    const hits = result.results ?? [];
    if (result.status === 'store_unavailable') {
      failed = ['등록 자료를 읽을 수 없습니다.', result.message];
    } else {
      console.log(result.message);
      for (const [i, hit] of hits.entries()) {
        console.log('\n' + (i + 1) + '. ' + hit.title + ' · ' + hit.heading);
        console.log('시행일 ' + (hit.effective_on ?? '미확인') + (hit.repealed_on ? ' · 폐지 ' + hit.repealed_on : '') +
          ((hit.registry_status ?? 'active') !== 'active' ? ' · 등록 상태 ' + hit.registry_status : '') +
          (hit.requires_original_review ? ' · 원본 대조 필요' : ''));
        console.log(hit.quote);
      }
    }
    if (!failed && hits.length && process.stdin.isTTY && process.stdout.isTTY) {
      prompt = createInterface({ input: process.stdin, output: process.stdout });
      // Ctrl+C and Ctrl+D close the prompt. Leaving that way is as ordinary as pressing Enter.
      const closed = new Promise(resolve => prompt.once('close', () => resolve(null)));
      while (true) {
        const number = await Promise.race([prompt.question('\n본문을 볼 번호 (Enter로 종료) > ').catch(() => null), closed]);
        if (number === null) console.log();
        if (!number?.trim()) break;
        const hit = hits[Number(number) - 1];
        if (!hit) continue;
        const page = offset => call('get_regulation_passage', { edition_id: hit.edition_id, passage_id: hit.passage_id, offset, max_chars: 50000 });
        let detail = await page(0);
        let text = detail.text;
        // A long passage comes in pages; the terminal shows it whole.
        while (detail.status === 'ok' && detail.next_offset != null) {
          detail = await page(detail.next_offset);
          text += detail.text ?? '';
        }
        if (detail.status !== 'ok') { console.log(detail.message); continue; }
        console.log('\n' + text);
        for (const link of detail.related) console.log('함께 볼 근거 · ' + link.heading);
        console.log(detail.original_url ? '원문 내려받기 (이 검색을 종료할 때까지 유효) ' + detail.original_url : '원본 해시 또는 접근 상태 확인 필요');
      }
    }
  } catch (error) {
    failed = [step, error?.message];
  } finally {
    prompt?.close();
    await client.close();
  }
  if (failed) {
    // Let the last of the server's log arrive after its process has ended.
    await new Promise(resolve => setImmediate(resolve));
    console.error('로컬 검색을 실행할 수 없습니다. 원인: ' + failed[0]);
    if (failed[1]) console.error(failed[1]);
    const lines = serverLog.split('\n').filter(line => line.trim() && !/ExperimentalWarning|--trace-warnings/u.test(line));
    if (lines.length) console.error(lines.join('\n'));
    process.exitCode = 1;
  }
}
