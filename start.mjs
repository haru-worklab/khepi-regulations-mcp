import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createOriginalReader } from './originals.mjs';
import { cause, createRegulationServer, log } from './server.mjs';
import { createStoreReader } from './store.mjs';

// A client that stops reading the log must not take the server down with it.
process.stderr.on('error', () => {});
const base = process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support')
  : process.env.LOCALAPPDATA || process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
const configured = process.env.KHEPI_REGULATIONS_DATA;
const dataDir = configured || join(base, 'khepi-regulations-mcp');
if (!isAbsolute(dataDir)) throw new Error('KHEPI_REGULATIONS_DATA에는 절대경로를 지정하세요.');
// Which folder this process reads is the first thing to check when every call fails.
log('데이터 폴더: ' + dataDir + (configured ? ' (KHEPI_REGULATIONS_DATA 설정값)' : ' (KHEPI_REGULATIONS_DATA가 없어 기본 위치 사용)'));
const store = createStoreReader(dataDir);
const readStore = store.read;
const reader = await createOriginalReader(readStore);
const server = createRegulationServer(readStore, reader);
server.server.onclose = () => { reader.close(); store.close(); };
process.stdin.once('end', () => { void server.close(); });
try {
  await server.connect(new StdioServerTransport());
} catch (error) {
  reader.close();
  throw error;
}
// One read at start-up puts a configuration mistake into the client's log before the first question.
// The server keeps running either way: the folder can be repaired while the client stays connected.
try {
  const view = await readStore();
  log(view.version == null ? '시작 점검: 등록된 색인이 없거나 access.json에 열람을 허용한 규정이 없습니다. 도구는 빈 결과로 응답합니다.'
    : '시작 점검: 색인 버전 ' + view.version + ', 열람 가능한 등록 규정 ' + view.registered.length + '건');
} catch (error) {
  log('시작 점검 실패: ' + cause(error) + ' (고치기 전까지 도구는 store_unavailable로 응답합니다)');
}
