import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The two commands a user types. test/store.test.mjs runs the options of import.mjs one by one;
// here both commands run as separate processes against one data folder, as in the README.
const script = name => fileURLToPath(new URL('../' + name, import.meta.url));
const corpus = 'internal_regulations';
// HWPX is a ZIP container; the import refuses an original that does not start with this signature.
const zipSignature = Buffer.from('504b0304', 'hex');
const python = process.platform === 'win32' ? null
  : ['python3', 'python'].find(name => spawnSync(name, ['-c', 'import pty'], { stdio: 'ignore' }).status === 0);

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'reg-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const originals = join(root, 'originals'), dataDir = join(root, 'private');
  mkdirSync(originals);
  function material(id, title, text, fields = {}, bytes = Buffer.concat([zipSignature, Buffer.from(title + ' ' + text)])) {
    writeFileSync(join(originals, id + '.hwpx'), bytes);
    return {
      doc: { id, title, corpus_id: corpus, document_type: '규정', original_name: id + '.hwpx', original_format: 'hwpx',
        sha256: createHash('sha256').update(bytes).digest('hex'), ...fields },
      passage: { id: id + '-1', document_id: id, corpus_id: corpus, heading: '제1조', article: '제1조',
        section_type: 'article', text, requires_original_review: false },
    };
  }
  function index(version, materials, base_version) {
    const path = join(root, version + '.json');
    writeFileSync(path, JSON.stringify({ corpus_id: corpus, version, base_version,
      documents: materials.map(m => m.doc), passages: materials.map(m => m.passage) }));
    return path;
  }
  const run = (name, args, options = {}) => spawnSync(process.execPath, [script(name), ...args],
    { encoding: 'utf8', timeout: 60000, ...options, env: { ...process.env, KHEPI_REGULATIONS_DATA: dataDir, ...options.env } });
  const importer = (...args) => run('import.mjs', args);
  const query = (question, options) => run('query.mjs', [question], options);
  const allow = ids => writeFileSync(join(dataDir, 'access.json'), JSON.stringify({ allowed_regulations: ids }), { mode: 0o600 });
  return { root, originals, dataDir, material, index, importer, query, allow };
}

test('import.mjs를 입력값 없이 실행하면 사용법을 알리고 종료 코드 1로 끝난다', t => {
  const f = fixture(t);
  const usage = f.importer();
  assert.equal(usage.status, 1);
  assert.equal(usage.stdout, '');
  for (const line of [/사용법: node import\.mjs \[--update\]/, /--activate/, /--discard/]) assert.match(usage.stderr, line);
  // Two arguments are not an import either, and nothing may be created on the way to the usage text.
  assert.equal(f.importer(f.root, f.originals).status, 1);
  assert.equal(f.importer('--activate', f.dataDir).status, 1);
  assert.throws(() => f.allow([]), { code: 'ENOENT' });
});

test('HWPX도 HWP도 아닌 원문은 import.mjs가 등록하지 않는다', t => {
  const f = fixture(t);
  const plain = f.material('plain', '표지없는규정', '해시만 맞는 파일', {}, Buffer.from('서명 없는 합성 원본'));
  const refused = f.importer(f.index('v1', [plain]), f.originals, f.dataDir);
  assert.equal(refused.status, 1);
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /HWPX나 HWP 형식이 아닙니다.*\(원천 문서 ID: plain\)/);
});

test('import.mjs로 등록·부분 개정·복구·삭제한 자료를 query.mjs가 그대로 찾는다', t => {
  const f = fixture(t);
  const leave = f.material('leave-1', '휴가규정', '연차 신청은 사흘 전까지 한다.', { effective_on: '2020-01-01' });
  const closed = f.material('closed', '폐지규정', '폐지된 등불 관리 절차', { repealed_on: '2021-06-30', repeal_basis: '합성 폐지 근거' });
  const dormant = f.material('dormant', '휴면규정', '겨울잠 굴뚝 점검 절차', { lifecycle: 'withdrawn', effective_on: '2015-01-01' });
  const full = f.importer(f.index('v1', [leave, closed, dormant]), f.originals, f.dataDir);
  assert.equal(full.status, 0, full.stderr);
  const first = JSON.parse(full.stdout);
  assert.equal(first.version, 'v1');
  assert.equal(first.documents.length, 3);
  f.allow(first.documents.map(doc => doc.id));

  const found = f.query('휴가규정 제1조');
  assert.equal(found.status, 0, found.stderr);
  assert.equal(found.stderr, '');
  assert.match(found.stdout, /^1\. 휴가규정 · 제1조$/m);
  assert.match(found.stdout, /^시행일 2020-01-01$/m);
  assert.match(found.stdout, /^연차 신청은 사흘 전까지 한다\.$/m);
  // Not a terminal: no prompt is shown and the command ends by itself.
  assert.ok(!found.stdout.includes('본문을 볼 번호'));
  assert.match(f.query('폐지규정 제1조').stdout, /^시행일 미확인 · 폐지 2021-06-30$/m);
  assert.match(f.query('휴면규정 제1조 2016-01-01').stdout, /^시행일 2015-01-01 · 등록 상태 withdrawn$/m);
  const absent = f.query('휴면규정 제1조');
  assert.equal(absent.status, 0, absent.stderr);
  assert.ok(!/^1\. /m.test(absent.stdout));

  const revised = f.material('leave-2', '휴가규정', '연차 신청은 이레 전까지 한다.', { effective_on: '2025-01-01' });
  const update = f.importer('--update', f.index('v2', [revised], 'v1'), f.originals, f.dataDir);
  assert.equal(update.status, 0, update.stderr);
  assert.deepEqual([JSON.parse(update.stdout).version, f.query('휴가규정 제1조').stdout.match(/^연차 신청은 .*$/m)?.[0]],
    ['v2', '연차 신청은 이레 전까지 한다.']);
  // The untouched regulations came along with the update.
  assert.match(f.query('폐지규정 제1조').stdout, /^1\. 폐지규정 · 제1조$/m);

  // Swapped arguments must not pass for a recovery.
  assert.equal(f.importer('--activate', 'v1', f.dataDir).status, 1);
  const restored = f.importer('--activate', f.dataDir, 'v1');
  assert.equal(restored.status, 0, restored.stderr);
  assert.match(f.query('휴가규정 제1조').stdout, /^연차 신청은 사흘 전까지 한다\.$/m);
  const discarded = f.importer('--discard', f.dataDir, 'v2');
  assert.equal(discarded.status, 0, discarded.stderr);
  assert.equal(JSON.parse(discarded.stdout).version, 'v2');
  assert.equal(f.importer('--activate', f.dataDir, 'v2').status, 1);
  assert.match(f.query('휴가규정 제1조').stdout, /^연차 신청은 사흘 전까지 한다\.$/m);
});

test('query.mjs는 질문이 없으면 사용법을, 자료를 읽지 못하면 원인과 데이터 폴더를 알린다', t => {
  const f = fixture(t);
  const usage = f.query('');
  assert.deepEqual([usage.status, usage.stdout], [2, '']);
  assert.match(usage.stderr, /사용법: node query\.mjs/);
  // The data folder was never created.
  const failed = f.query('휴가규정 제1조');
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, '');
  assert.match(failed.stderr, /^로컬 검색을 실행할 수 없습니다\. 원인: 등록 자료를 읽을 수 없습니다\.$/m);
  // Windows reports a missing folder and a failed access check with one combined reason.
  assert.match(failed.stderr, process.platform === 'win32' ? /데이터 폴더가 없거나 접근 권한 검사를 통과하지 못했습니다/ : /데이터 폴더를 찾을 수 없습니다/);
  assert.ok(failed.stderr.includes('[khepi-regulations] 데이터 폴더: ' + (process.platform === 'win32' ? '' : f.dataDir)));
  assert.match(failed.stderr, /search_regulations 자료 읽기 실패: /);
  assert.ok(!failed.stderr.includes('ExperimentalWarning'));
});

// A terminal is needed for the prompt. Python's pty module provides one on macOS and Linux.
test('query.mjs 입력 대기 중 Ctrl+C, Ctrl+D, Enter는 모두 오류 없이 종료 코드 0으로 끝난다', { skip: !python }, t => {
  const f = fixture(t);
  const text = '연차 신청은 사흘 전까지 한다.';
  const full = f.importer(f.index('v1', [f.material('leave-1', '휴가규정', text)]), f.originals, f.dataDir);
  assert.equal(full.status, 0, full.stderr);
  f.allow(JSON.parse(full.stdout).documents.map(doc => doc.id));
  // Starts the command on a pseudo-terminal, sends each key once another prompt has appeared, prints output and exit code.
  const driver = `
import os, pty, select, sys, time
keys = [bytes.fromhex(k) for k in sys.argv[1].split(',')]
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[2], sys.argv[2:])
seen, sent, deadline = b'', 0, time.time() + 50
while time.time() < deadline:
    if not select.select([fd], [], [], 0.2)[0]:
        continue
    try:
        chunk = os.read(fd, 4096)
    except OSError:
        break
    if not chunk:
        break
    seen += chunk
    if sent < len(keys) and seen.count(b' > ') > sent:
        os.write(fd, keys[sent])
        sent += 1
else:
    os.kill(pid, 9)
status = os.waitpid(pid, 0)[1]
sys.stdout.buffer.write(seen + b'\\nEXIT ' + str(os.WEXITSTATUS(status) if os.WIFEXITED(status) else -1).encode() + b'\\n')
`;
  const session = (...keys) => spawnSync(python, ['-c', driver, keys.join(','), process.execPath, script('query.mjs'), '휴가규정 제1조'],
    { encoding: 'utf8', timeout: 60000, env: { ...process.env, KHEPI_REGULATIONS_DATA: f.dataDir } }).stdout;
  for (const [name, keys] of [['Ctrl+C', ['03']], ['Ctrl+D', ['04']], ['Enter', ['0d']], ['본문을 본 뒤 Ctrl+C', ['310d', '03']]]) {
    const output = session(...keys);
    assert.match(output, /본문을 볼 번호/, name);
    assert.match(output, /\nEXIT 0\n$/, name);
    assert.ok(!output.includes('로컬 검색을 실행할 수 없습니다'), name);
    // The quote shows the text once; opening the passage shows it again.
    assert.equal(output.split(text).length - 1, keys.length, name);
  }
});
