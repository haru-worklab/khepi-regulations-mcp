import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { verifiedOriginal } from './store.mjs';

// A link is valid only for this process and this edition. Recheck the live
// document policy on download, including when the user follows an old link.
export async function createOriginalReader(readStore) {
  const tokens = new Map();
  const links = new Map();
  let origin;

  const server = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    const missing = () => response.writeHead(404).end();
    try {
      if (request.headers.host !== new URL(origin).host ||
          (request.headers.origin && request.headers.origin !== origin)) return missing();
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return response.writeHead(405, { Allow: 'GET, HEAD' }).end();
      }
      const editionId = tokens.get(request.url);
      if (!editionId) return missing();
      const allowed = async () => (await readStore()).history.find(doc => doc.edition_id === editionId);
      const document = await allowed();
      const file = document && verifiedOriginal(document);
      if (!file) return missing();
      const bytes = await readFile(new URL(file));
      if (createHash('sha256').update(bytes).digest('hex') !== document.sha256 || !(await allowed())) return missing();

      // Two legacy files in the reference collection have an HWPX suffix but
      // contain HWP bytes. Use the verified format for the downloaded copy.
      const name = document.original_name.replace(/\.(hwp|hwpx)$/i, '') + '.' + document.original_format;
      const encoded = encodeURIComponent(name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16));
      response.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': "attachment; filename*=UTF-8''" + encoded,
        'Content-Length': bytes.length,
      });
      response.end(request.method === 'HEAD' ? undefined : bytes);
    } catch {
      missing();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  // Built from the address actually bound, so a link can never name an interface other than the one listening.
  const { address, port } = server.address();
  origin = 'http://' + address + ':' + port;
  return {
    linkFor(document) {
      if (!verifiedOriginal(document)) return null;
      let path = links.get(document.edition_id);
      if (!path) {
        path = '/original/' + randomBytes(32).toString('hex');
        links.set(document.edition_id, path);
        tokens.set(path, document.edition_id);
      }
      return origin + path;
    },
    close() {
      tokens.clear();
      links.clear();
      server.close();
      server.closeAllConnections();
    },
  };
}
