import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { importCorpus, loadStore } from '../store.mjs';

const script = fileURLToPath(new URL('../prepare_update.py', import.meta.url));
const xml = `<hs:sec xmlns:hs="http://www.hancom.co.kr/hwpml/2011/section"
 xmlns:hp="http://www.hancom.co.kr/hwpml/2011/paragraph">
 <hp:p><hp:run><hp:t>합성 검토 문단</hp:t></hp:run></hp:p>
 <hp:p><hp:run><hp:t>부칙</hp:t></hp:run></hp:p>
 <hp:p><hp:run><hp:t>제9조(인용한 조문)<hp:tab/>예시</hp:t>
 <hp:tbl><hp:tr><hp:tc><hp:subList><hp:p><hp:run><hp:t>합성 표 셀</hp:t></hp:run></hp:p></hp:subList></hp:tc></hp:tr></hp:tbl>
 </hp:run></hp:p></hs:sec>`;

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'reg-prepare-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const meta = join(root, 'meta.json'), output = join(root, 'update.json');
  writeFileSync(meta, JSON.stringify({ id: 'fixture', title: '합성규정', document_type: '규정', received_on: '2026-11-01' }));
  function prepare(original, ...extra) {
    return spawnSync(process.platform === 'win32' ? 'python' : 'python3', [script, '--original', original, '--metadata', meta,
      '--base-version', 'v1', '--version', 'v2', '--output', output, ...extra], { encoding: 'utf8' });
  }
  return { root, output, prepare };
}

test('HWPX 일반 문단과 표 안의 텍스트는 한 번씩 추출하고 부칙 인용은 구조 검수 대상으로 남긴다', async t => {
  const { root, output, prepare } = fixture(t);
  const original = join(root, 'demo.hwpx');
  const packed = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', 'import zipfile,sys\nwith zipfile.ZipFile(sys.argv[1],"w") as z: z.writestr("Contents/section0.xml",sys.stdin.buffer.read())', original], { input: xml });
  assert.equal(packed.status, 0);
  const run = prepare(original);
  assert.equal(run.status, 0, run.stderr);
  const patch = JSON.parse(readFileSync(output));
  if (process.platform !== 'win32') assert.equal(statSync(output).mode & 0o777, 0o600);
  assert.equal(patch.documents[0].original_format, 'hwpx');
  assert.equal(patch.passages.length, 3);
  assert.ok(patch.passages.every(p => p.section_type === 'section' && p.article === null && p.requires_original_review));
  const text = patch.passages.map(p => p.text).join('');
  assert.equal(text.split('합성 표 셀').length, 2);
  assert.ok(text.includes('제9조(인용한 조문)\t예시'));
  assert.notEqual(prepare(original).status, 0);
  const first = join(root, 'seed.json');
  const seed = spawnSync(process.platform === 'win32' ? 'python' : 'python3', [script,
    '--initial', '--original', original, '--metadata', join(root, 'meta.json'),
    '--version', 'v1', '--output', first], {encoding:'utf8'});
  assert.equal(seed.status, 0, seed.stderr);
  const settings = { originalsRoot: root, dataDir: join(root, 'private') };
  const initial = await importCorpus({ ...settings, sourceIndex: first });
  writeFileSync(join(settings.dataDir, 'access.json'), JSON.stringify({ allowed_regulations: [initial.documents[0].id] }));
  await importCorpus({ ...settings, sourceIndex: output, update: true });
  assert.equal(loadStore(settings.dataDir).version, 'v2');
});

test('HWP 확장자가 다른 파일에 대조 TXT나 해시가 지정된 검수 근거를 사용한다', t => {
  const { root, output, prepare } = fixture(t);
  const original = join(root, 'legacy.hwpx');
  const bytes = Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.from('HWP Document File')]);
  writeFileSync(original, bytes);
  assert.notEqual(prepare(original).status, 0);
  const companion = join(root, 'body.txt');
  writeFileSync(companion, '합성 첫줄\r\n합성 둘째줄');
  assert.equal(prepare(original, '--text', companion).status, 0);
  const generic = JSON.parse(readFileSync(output));
  assert.equal(generic.documents[0].original_format, 'hwp');
  assert.equal(generic.passages.map(p => p.text).join(''), '합성 첫줄\r\n합성 둘째줄');
  rmSync(output);
  const reviewed = join(root, 'review.json');
  const p = { heading: '합성 서식', section_type: 'appendix', text: '검수한 서식 본문', requires_original_review: false };
  writeFileSync(reviewed, JSON.stringify({ sha256: '0'.repeat(64), passages: [p] }));
  assert.notEqual(prepare(original, '--passages', reviewed).status, 0);
  writeFileSync(reviewed, JSON.stringify({ sha256: createHash('sha256').update(bytes).digest('hex'), passages: [p] }));
  assert.equal(prepare(original, '--passages', reviewed).status, 0);
  assert.equal(JSON.parse(readFileSync(output)).passages[0].section_type, 'appendix');
});
