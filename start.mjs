import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createOriginalReader } from './originals.mjs';
import { createRegulationServer } from './server.mjs';
import { createStoreReader } from './store.mjs';

const base = process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support')
  : process.env.LOCALAPPDATA || process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
const dataDir = process.env.KHEPI_REGULATIONS_DATA || join(base, 'khepi-regulations-mcp');
if (!isAbsolute(dataDir)) throw new Error('KHEPI_REGULATIONS_DATA에는 절대경로를 지정하세요.');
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
