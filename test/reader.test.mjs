import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { connect } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOriginalReader } from '../originals.mjs';

test('원문 링크가 현재 권한과 원본 바이트를 재확인하고 세션 종료 시 만료된다', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'khepi-link-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bytes = Buffer.from('synthetic example original');
  const doc = {
    edition_id: 'fixture@01', original_name: '시험원문.hwpx', original_format: 'hwp',
    original_root: dir, original_path: join(dir, '시험원문.hwpx'),
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
  await writeFile(doc.original_path, bytes);
  let history = [doc];
  const reader = await createOriginalReader(() => ({ history }));
  t.after(() => reader.close());
  const link = reader.linkFor(doc);
  assert.equal(new URL(link).hostname, '127.0.0.1');
  assert.ok(!link.includes('fixture'));
  const valid = await fetch(link);
  assert.equal(valid.status, 200);
  assert.match(valid.headers.get('Content-Disposition'), /\.hwp$/);
  assert.deepEqual(Buffer.from(await valid.arrayBuffer()), bytes);
  assert.equal((await fetch(link, { method: 'HEAD' })).status, 200);

  // The link is built from the address the server is bound to: loopback only, never a name or another interface.
  const { hostname, port, pathname } = new URL(link);
  assert.equal(hostname, '127.0.0.1');
  // fetch() does not let the caller choose the Host header, so these requests are written by hand.
  const send = (headers = {}, method = 'GET') => new Promise((resolve, reject) => {
    request({ host: hostname, port, path: pathname, method, headers, agent: false }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk)).on('end', () =>
        resolve({ status: response.statusCode, allow: response.headers.allow, cache: response.headers['cache-control'],
          size: Buffer.concat(chunks).length }));
    }).on('error', reject).end();
  });
  assert.deepEqual(await send(), { status: 200, allow: undefined, cache: 'private, no-store', size: bytes.length });
  // A page on another site that resolves its own name to 127.0.0.1 still sends its own Host or Origin.
  for (const headers of [{ Host: 'attacker.example:' + port }, { Host: 'localhost:' + port }, { Host: '127.0.0.1' },
    { Host: '127.0.0.1:' + (Number(port) + 1) }, { Origin: 'http://attacker.example' }, { Origin: 'null' },
    { Origin: 'https://127.0.0.1:' + port }]) {
    assert.deepEqual(await send(headers), { status: 404, allow: undefined, cache: 'private, no-store', size: 0 }, JSON.stringify(headers));
  }
  assert.equal((await send({ Origin: 'http://127.0.0.1:' + port })).status, 200);
  for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) {
    assert.deepEqual(await send({}, method), { status: 405, allow: 'GET, HEAD', cache: 'private, no-store', size: 0 }, method);
  }
  // The Host check comes first: a foreign page learns nothing from the method either.
  assert.equal((await send({ Host: 'attacker.example' }, 'POST')).status, 404);
  assert.equal((await fetch(new URL('/original/' + '0'.repeat(64), link))).status, 404);
  // Nothing answers on this machine's other addresses.
  for (const { address } of Object.values(networkInterfaces()).flat().filter(item => item.family === 'IPv4' && !item.internal)) {
    const socket = connect({ host: address, port: Number(port), timeout: 1000 });
    const reached = await new Promise(resolve => socket.once('connect', () => resolve(true))
      .once('timeout', () => resolve(false)).once('error', () => resolve(false)));
    socket.destroy();
    assert.equal(reached, false, 'listening on a non-loopback address');
  }

  history = [];
  assert.equal((await fetch(link)).status, 404);
  history = [doc];
  await writeFile(doc.original_path, 'changed');
  assert.equal(reader.linkFor(doc), null);
  assert.equal((await fetch(link)).status, 404);
  reader.close();
  await assert.rejects(fetch(link));
});
