import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';
import { importCorpus, loadStore } from '../store.mjs';

const script = fileURLToPath(new URL('../prepare_update.py', import.meta.url));
const python = process.platform === 'win32' ? 'python' : 'python3';
const metadata = { id: 'fixture', title: '합성규정', document_type: '규정', received_on: '2026-11-01' };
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
  writeFileSync(meta, JSON.stringify(metadata));
  const run = (...args) => spawnSync(python, args, { encoding: 'utf8' });
  // argparse keeps the last value of a repeated option, so `extra` can override any of these.
  const prepare = (original, ...extra) => run(script, '--original', original, '--metadata', meta,
    '--base-version', 'v1', '--version', 'v2', '--output', output, ...extra);
  const file = (name, data) => (writeFileSync(join(root, name), data), join(root, name));
  return { root, meta, output, run, prepare, file };
}

const section = body => `<hs:sec xmlns:hs="http://www.hancom.co.kr/hwpml/2011/section"
 xmlns:hp="http://www.hancom.co.kr/hwpml/2011/paragraph">${body}</hs:sec>`;
const para = text => `<hp:p><hp:run><hp:t>${text}</hp:t></hp:run></hp:p>`;
const sub = (tag, text) => `<hp:ctrl><hp:${tag}><hp:subList>${para(text)}</hp:subList></hp:${tag}></hp:ctrl>`;

// A minimal ZIP writer: the failure cases need entries that no archiver produces
// (a forged size, an encryption flag, an unknown method, a damaged stream).
function zip(entries) {
  const locals = [], directory = [];
  let offset = 0;
  for (const { name, data = '', method = 0, flags = 0, stored, size } of entries) {
    const plain = Buffer.from(data), packed = stored ?? (method === 8 ? deflateRawSync(plain) : plain);
    const shared = Buffer.alloc(26); // "version needed" through "extra length", identical in both headers
    shared.writeUInt16LE(20, 0); shared.writeUInt16LE(flags, 2); shared.writeUInt16LE(method, 4);
    shared.writeUInt16LE(0x21, 8); shared.writeUInt32LE(crc32(plain), 10); shared.writeUInt32LE(packed.length, 14);
    shared.writeUInt32LE(size ?? plain.length, 18); shared.writeUInt16LE(Buffer.byteLength(name), 22);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    const local = Buffer.concat([Buffer.from('PK\x03\x04'), shared, Buffer.from(name), packed]);
    directory.push(Buffer.from('PK\x01\x02\x14\x00'), shared, tail, Buffer.from(name));
    locals.push(local);
    offset += local.length;
  }
  const end = Buffer.alloc(22), listing = Buffer.concat(directory);
  end.write('PK\x05\x06', 'latin1'); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(listing.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, listing, end]);
}
const hwpx = (...sections) => zip(sections.map((data, i) => ({ name: `Contents/section${i}.xml`, data, method: 8 })));

// An expected failure is one Korean line that names the file: exit code 1, no traceback, nothing written.
function refused(run, output, message, named) {
  assert.equal(run.status, 1, run.stderr);
  assert.ok(!existsSync(output));
  assert.doesNotMatch(run.stderr, /Traceback/);
  assert.equal(run.stderr.trim().split('\n').length, 1, run.stderr);
  assert.match(run.stderr, message);
  if (named) assert.ok(run.stderr.includes(basename(named)), run.stderr);
}

test('HWPX 일반 문단과 표 안의 텍스트는 한 번씩 추출하고 부칙 인용은 구조 검수 대상으로 남긴다', async t => {
  const { root, output, prepare } = fixture(t);
  const original = join(root, 'demo.hwpx');
  const packed = spawnSync(python, ['-c', 'import zipfile,sys\nwith zipfile.ZipFile(sys.argv[1],"w") as z: z.writestr("Contents/section0.xml",sys.stdin.buffer.read())', original], { input: xml });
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
  const seed = spawnSync(python, [script,
    '--initial', '--original', original, '--metadata', join(root, 'meta.json'),
    '--version', 'v1', '--output', first], {encoding:'utf8'});
  assert.equal(seed.status, 0, seed.stderr);
  const settings = { originalsRoot: root, dataDir: join(root, 'private') };
  const initial = await importCorpus({ ...settings, sourceIndex: first });
  // An explicit mode: under umask 002 the default would be group-writable, which the store rejects.
  writeFileSync(join(settings.dataDir, 'access.json'), JSON.stringify({ allowed_regulations: [initial.documents[0].id] }), { mode: 0o600 });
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

test('HWPX 묶음 빈칸과 고정폭 빈칸은 일반 빈칸으로 남긴다', t => {
  const f = fixture(t);
  const original = f.file('spaces.hwpx', hwpx(section(para('제1조<hp:nbSpace/>(목적)<hp:fwSpace/>이 규정은'))));
  assert.equal(f.prepare(original).status, 0);
  const [passage] = JSON.parse(readFileSync(f.output)).passages;
  assert.equal(passage.text, '제1조 (목적) 이 규정은\n');
  assert.equal(passage.heading, '제1조 (목적) 이 규정은');
});

test('HWPX 머리말과 꼬리말은 본문과 제목에 넣지 않는다', t => {
  const f = fixture(t);
  const first = `<hp:p><hp:run>${sub('header', '머리말 기관명')}${sub('footer', '- 쪽 -')}<hp:t>제1장 총칙</hp:t></hp:run></hp:p>`;
  const only = `<hp:p><hp:run>${sub('header', '짝수 쪽 머리말')}</hp:run></hp:p>`;
  const original = f.file('furniture.hwpx', hwpx(section(first + only + para('제1조(목적)'))));
  assert.equal(f.prepare(original).status, 0);
  const { passages } = JSON.parse(readFileSync(f.output));
  assert.deepEqual(passages.map(p => [p.heading, p.text, p.source_locator]), [
    ['제1장 총칙', '제1장 총칙\n', 'section0.xml · 문단 1'],
    ['제1조(목적)', '제1조(목적)\n', 'section0.xml · 문단 3']]);
});

test('HWPX 각주, 미주, 숨은 설명은 문장 사이에 끼워 넣지 않는다', t => {
  const f = fixture(t);
  const body = `<hp:p><hp:run><hp:t>본문</hp:t>${sub('footNote', '각주 내용')}<hp:t>이어짐</hp:t>${sub('endNote', '미주 내용')}
    <hp:t>끝</hp:t>${sub('hiddenComment', '숨은 설명')}</hp:run></hp:p>`;
  const original = f.file('notes.hwpx', hwpx(section(body)));
  assert.equal(f.prepare(original).status, 0);
  assert.deepEqual(JSON.parse(readFileSync(f.output)).passages.map(p => p.text), ['본문이어짐끝\n']);
});

test('HWPX에 변경 내용 추적 표시가 남아 있으면 어느 쪽이 현행인지 추측하지 않고 중단한다', t => {
  const f = fixture(t);
  for (const marker of ['deleteBegin', 'deleteEnd', 'insertBegin', 'insertEnd']) {
    const original = f.file(`${marker}.hwpx`, hwpx(section(para('제1조')), section(para(`금액은 100만원<hp:${marker} Id="1" TcId="1"/>200만원으로 한다`))));
    refused(f.prepare(original), f.output, /변경 내용 추적/, original);
  }
});

test('HWPX 구역은 압축 파일 안의 순서와 관계없이 번호순으로 추출한다', t => {
  const f = fixture(t);
  const entry = (number, body) => ({ name: `Contents/section${number}.xml`, data: section(body), method: 8 });
  const original = f.file('ordered.hwpx', zip([entry(10, para('셋째 구역')), entry(2, '<hp:p/>' + para('둘째 구역')),
    { name: 'Contents/header.xml', data: '<head/>' }, entry(0, para('첫째 구역'))]));
  assert.equal(f.prepare(original).status, 0);
  assert.deepEqual(JSON.parse(readFileSync(f.output)).passages.map(p => [p.source_locator, p.text]), [
    ['section0.xml · 문단 1', '첫째 구역\n'], ['section2.xml · 문단 2', '둘째 구역\n'], ['section10.xml · 문단 1', '셋째 구역\n']]);
});

test('BOM이 붙은 메타데이터, 대조 TXT, 검수 근거를 읽는다', t => {
  const f = fixture(t);
  const original = f.file('bom.hwpx', hwpx(section(para('합성 문단'))));
  writeFileSync(f.meta, '\ufeff' + JSON.stringify(metadata));
  assert.equal(f.prepare(original, '--text', f.file('body.txt', '\ufeff합성 첫줄\n')).status, 0);
  assert.deepEqual(JSON.parse(readFileSync(f.output)).passages.map(p => [p.heading, p.text]), [['합성 첫줄', '합성 첫줄\n']]);
  rmSync(f.output);
  const reviewed = [{ heading: '제1조', section_type: 'article', text: '검수한 본문', requires_original_review: false }];
  assert.equal(f.prepare(original, '--passages', f.file('review.json', '\ufeff' + JSON.stringify(reviewed))).status, 0);
  assert.equal(JSON.parse(readFileSync(f.output)).passages[0].id, 'fixture-s1');
});

// Each case changes one thing in a run that otherwise succeeds. A change returns the file that
// the message has to name (if any), followed by the arguments to add.
{
  const good = hwpx(section(para('합성 문단')));
  const item = { heading: '제1조', section_type: 'article', text: '검수한 본문', requires_original_review: false };
  const nested = '<hp:run>'.repeat(3000) + '<hp:t>깊은 문단</hp:t>' + '</hp:run>'.repeat(3000);
  const broken = Buffer.from(good);
  broken.write('XX', broken.indexOf('PK\x01\x02'), 'latin1');
  const long = section(para('합성 문단'.repeat(200))), stream = deflateRawSync(long);
  const one = (data, more) => zip([{ name: 'Contents/section0.xml', data, ...more }]);
  const meta = change => f => [f.file('meta.json', typeof change === 'string' ? change : JSON.stringify({ ...metadata, ...change }))];
  const original = data => f => [f.file('demo.hwpx', data)];
  const passed = (flag, name, data) => f => [f.file(name, data), flag, join(f.root, name)];
  const review = data => passed('--passages', 'review.json', typeof data === 'string' ? data : JSON.stringify(data));
  const cases = {
    '규정 구분이 목록에 없음': [/구분/, meta({ document_type: '내규' })],
    '규정 ID가 빈 문자열': [/규정 ID/, meta({ id: ' ' })],
    '달력에 없는 수신일': [/달력에 없는/, meta({ received_on: '2026-02-30' })],
    '구분 기호 없는 수신일': [/YYYY-MM-DD/, meta({ received_on: '20260110' })],
    '메타데이터 해시 불일치': [/해시/, meta({ sha256: '0'.repeat(64) })],
    'UTF-16 메타데이터': [/UTF-8/, f => [f.file('meta.json', Buffer.from('\ufeff' + JSON.stringify(metadata), 'utf16le'))]],
    'JSON이 아닌 메타데이터': [/JSON 형식/, meta('{"id":')],
    '끝없이 중첩된 메타데이터': [/JSON/, meta('['.repeat(100000))],
    '없는 메타데이터 파일': [/찾을 수 없습니다/, f => [join(f.root, 'missing.json'), '--metadata', join(f.root, 'missing.json')]],
    '기준 버전과 같은 새 버전': [/서로 다른 새 버전/, () => [null, '--base-version', 'v2']],
    '빈 새 버전': [/서로 다른 새 버전/, () => [null, '--version', ' ']],
    'TXT 확장자 원문': [/확장자/, passed('--original', 'demo.txt', good)],
    '없는 원문 파일': [/찾을 수 없습니다/, f => [join(f.root, 'missing.hwpx'), '--original', join(f.root, 'missing.hwpx')]],
    'HWPX도 HWP도 아닌 원문': [/형식이 아닙니다/, original('합성 문단')],
    '본문 구역이 없는 압축 파일': [/본문 구역/, original(zip([{ name: 'Contents/header.xml', data: '<head/>' }]))],
    '자릿수가 지나치게 긴 구역 번호': [/본문 구역/, original(zip([{ name: `Contents/section${'1'.repeat(5000)}.xml`, data: section(para('합성 문단')) }]))],
    '번호가 겹치는 구역': [/본문 구역/, original(zip(['1', '01'].map(n => ({ name: `Contents/section${n}.xml`, data: section(para('합성 문단')) }))))],
    '구역이 아닌 루트 요소': [/구역 XML 형식/, original(one(section(para('합성 문단')).replaceAll('hs:sec', 'hs:body')))],
    '닫히지 않은 구역 XML': [/XML을 해석할 수 없습니다/, original(one('<hs:sec'))],
    '지원하지 않는 XML 인코딩 선언': [/XML을 해석할 수 없습니다/, original(one('<?xml version="1.0" encoding="euc-kr"?>' + section(para('abc'))))],
    '지나치게 깊은 중첩': [/깊게 중첩/, original(one(section(`<hp:p>${nested}</hp:p>`), { method: 8 }))],
    // The forged size comes with a damaged stream: had the entry been read, the message would be about the archive.
    '64MB를 넘는다고 기록된 구역': [/64MB/, original(one('', { method: 8, stored: Buffer.from('damaged'), size: 64 * 1024 * 1024 + 1 }))],
    '깨진 압축 목록': [/압축 구조/, original(broken)],
    '체크섬이 다른 구역': [/압축 구조/, original(one(section(para('합성 문단')), { stored: Buffer.from(section(para('바뀐 문단'))) }))],
    '손상된 압축 스트림': [/압축 구조/, original(one(section(para('합성 문단')), { method: 8, stored: Buffer.from('damaged stream') }))],
    '중간에 끊긴 압축 스트림': [/압축 구조/, original(one(long, { method: 8, stored: stream.subarray(0, stream.length >> 1) }))],
    'ZIP 암호가 걸린 구역': [/압축 구조/, original(one(section(para('합성 문단')), { flags: 1 }))],
    '지원하지 않는 압축 방식': [/압축 구조/, original(one(section(para('합성 문단')), { method: 99 }))],
    'CP949 대조 TXT': [/UTF-8/, passed('--text', 'body.txt', Buffer.from('c7d5bcba20b9aeb4dc', 'hex'))],
    '빈 대조 TXT': [/본문이 비어/, passed('--text', 'body.txt', ' \n')],
    'JSON이 아닌 검수 근거': [/JSON 형식/, review('[{')],
    '빈 검수 근거 배열': [/근거 배열/, review([])],
    '원본 확인 표시가 없는 근거': [/원본 확인 표시/, review([{ ...item, requires_original_review: undefined }])],
    '원본 확인 표시가 문자열인 근거': [/원본 확인 표시/, review([{ ...item, requires_original_review: 'false' }])],
    '중복된 근거 ID': [/중복/, review([{ ...item, id: 'same' }, { ...item, id: 'same' }])],
    '원본 해시가 다른 근거 묶음': [/해시/, review({ sha256: '0'.repeat(64), passages: [item] })],
    '출력 폴더 자리에 있는 파일': [/폴더가 있어야 할 자리/, f => [f.meta, '--output', join(f.meta, 'index.json')]],
  };
  test('아래 실패 사례의 기준이 되는 실행은 성공한다', t => {
    const f = fixture(t);
    const run = f.prepare(f.file('demo.hwpx', good));
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stderr, '');
  });
  for (const [name, [message, change]] of Object.entries(cases)) test(`색인을 쓰지 않고 한 줄 안내로 끝낸다: ${name}`, t => {
    const f = fixture(t);
    const [named, ...extra] = change(Object.assign(f, { original: f.file('demo.hwpx', good) }));
    refused(f.prepare(f.original, ...extra), f.output, message, named);
  });
}

test('이미 있는 출력 파일은 하드 링크를 쓸 수 없는 드라이브에서도 덮어쓰지 않고 쓰다 만 파일도 남기지 않는다', t => {
  const f = fixture(t);
  const original = f.file('demo.hwpx', hwpx(section(para('합성 문단'))));
  // Patches applied before the script runs. `nolink` stands in for FAT/exFAT, where os.link fails;
  // `late` hides the output from the early check, as if it appeared while the script was running.
  const patched = (...patches) => ['-c', ['import errno, os, runpy, sys', ...patches,
    'sys.argv = sys.argv[1:]', 'runpy.run_path(sys.argv[0], run_name="__main__")'].join('\n')];
  const nolink = 'def link(*a, **k): raise OSError(errno.EPERM, "no hard links")\nos.link = link';
  const late = 'os.path.lexists = lambda path: False';
  const args = [script, '--original', original, '--metadata', f.meta, '--base-version', 'v1', '--version', 'v2', '--output', f.output];
  for (const first of [[], patched(nolink)]) {
    writeFileSync(original, hwpx(section(para('합성 문단'))));
    const run = f.run(...first, ...args);
    assert.equal(run.status, 0, run.stderr);
    if (process.platform !== 'win32') assert.equal(statSync(f.output).mode & 0o777, 0o600);
    const written = readFileSync(f.output, 'utf8');
    assert.equal(JSON.parse(written).passages[0].text, '합성 문단\n');
    // A later run with other content leaves the first result as it is, however the file is published.
    writeFileSync(original, hwpx(section(para('바뀐 문단'))));
    for (const again of [[], patched(late), patched(late, nolink)]) {
      const second = f.run(...again, ...args);
      assert.equal(second.status, 1, second.stderr);
      assert.match(second.stderr, /update\.json: .*덮어쓰지 않았습니다/);
      assert.doesNotMatch(second.stderr, /Traceback/);
      assert.equal(readFileSync(f.output, 'utf8'), written);
      // No staged copy of the regulation text stays behind.
      assert.deepEqual(readdirSync(f.root).sort(), ['demo.hwpx', 'meta.json', 'update.json']);
    }
    rmSync(f.output);
  }
  // A disk that fills up while writing leaves neither a partial output nor a staged copy.
  const full = at => `seen = []\nfsync = os.fsync\ndef failing(fd):\n    seen.append(fd)\n` +
    `    if len(seen) == ${at}: raise OSError(errno.ENOSPC, "full")\n    return fsync(fd)\nos.fsync = failing`;
  for (const patches of [[full(1)], [nolink, full(2)]]) {
    const run = f.run(...patched(...patches), ...args);
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /update\.json: .*쓸 수 없습니다.*ENOSPC/);
    assert.doesNotMatch(run.stderr, /Traceback/);
    assert.deepEqual(readdirSync(f.root).sort(), ['demo.hwpx', 'meta.json']);
  }
});
