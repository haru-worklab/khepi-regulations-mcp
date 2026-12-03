import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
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
  history = [];
  assert.equal((await fetch(link)).status, 404);
  history = [doc];
  await writeFile(doc.original_path, 'changed');
  assert.equal(reader.linkFor(doc), null);
  assert.equal((await fetch(link)).status, 404);
  reader.close();
  await assert.rejects(fetch(link));
});
