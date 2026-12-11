import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync, copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, statSync,
  writeFileSync, symlinkSync, unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { activateVersion, discardVersion, importCorpus, loadStore, readJson, verifiedOriginal } from '../store.mjs';

const posix = process.platform !== 'win32';
const cli = fileURLToPath(new URL('../import.mjs', import.meta.url));
// File signatures of the two original formats: HWPX is a ZIP container, HWP 5 an OLE compound file.
const signature = {hwpx:Buffer.from('504b0304', 'hex'), hwp:Buffer.from('d0cf11e0a1b11ae1', 'hex')};

function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(), 'reg-store-'));
  t.after(() => rmSync(temp, {recursive:true,force:true}));
  const originalsRoot = join(temp, 'originals');
  const dataDir = join(temp, 'private');
  const sourceIndex = join(temp, 'source.json');
  const database = join(dataDir, 'regulations.sqlite');
  mkdirSync(originalsRoot);
  function material(name, title, marker, type = '규정', format = 'hwpx') {
    const path = join(originalsRoot, name + '.hwpx');
    const body = Buffer.concat([signature[format], Buffer.from('합성 원본 ' + marker)]);
    writeFileSync(path, body);
    const sha256 = createHash('sha256').update(body).digest('hex');
    const doc = {corpus_id:'internal_regulations', id:name, title, document_type:type, sha256,
      original_name:name + '.hwpx', original_format:format, lifecycle:'active'};
    const passage = {corpus_id:'internal_regulations', id:name + '-1', document_id:name,
      heading:'제1조', article:'제1조', section_type:'article', text:'합성 조문 ' + marker, requires_original_review:false};
    return {doc,passage,path};
  }
  function index(version, material, baseVersion) {
    return JSON.stringify({version,base_version:baseVersion,corpus_id:'internal_regulations',
      documents:material.map(m => m.doc), passages:material.map(m => m.passage)});
  }
  async function ingest(version, material, aliases, baseVersion) {
    writeFileSync(sourceIndex, index(version, material, baseVersion));
    return importCorpus({sourceIndex, originalsRoot, dataDir, aliases, update:baseVersion !== undefined});
  }
  function allow(...ids) {
    writeFileSync(join(dataDir,'access.json'), JSON.stringify({allowed_regulations:ids}), {mode:0o600});
  }
  // What a read-only connection sees, without the recovery that loadStore adds.
  function rawVersions() {
    const db = new DatabaseSync(database, {readOnly:true});
    try { return db.prepare('SELECT version FROM releases ORDER BY seq').all().map(row => row.version); } finally { db.close(); }
  }
  return {dataDir, originalsRoot, sourceIndex, database, temp, material, index, ingest, allow, rawVersions};
}

test('원본 해시와 실제 경로, 누락·교체·손상된 접근 목록', async t => {
  const f = fixture(t);
  const a = f.material('a', '합성규정', 'A');
  const b = f.material('b', '합성지침', 'B', '지침');
  a.doc.original_name = 'a.hwp'; // 같은 해시로 확장자 차이를 해결한다.
  const {documents} = await f.ingest('v1',[a,b]);
  const [first,second] = documents;
  assert.equal(loadStore(f.dataDir).documents.length, 0);
  f.allow(first.id);
  const active = loadStore(f.dataDir);
  assert.equal(active.documents.length, 1);
  assert.equal(active.history.length, 1);
  assert.equal(active.passages.length, 1);
  assert.equal(basename(fileURLToPath(verifiedOriginal(active.documents[0]))), 'a.hwpx');
  f.allow(second.id);
  const changed = loadStore(f.dataDir);
  assert.equal(changed.findPassage(first.edition_id, active.passages[0].id), null);
  assert.deepEqual(changed.passagesForEdition(first.edition_id), []);
  assert.deepEqual(changed.documents.map(d => d.title), ['합성지침']);
  f.allow(first.id, '*');
  assert.deepEqual(loadStore(f.dataDir).history, []);
  unlinkSync(a.path);
  if (process.platform !== 'win32') symlinkSync(b.path, a.path);
  assert.equal(verifiedOriginal(active.documents[0]), null);
});

test('개정·개명, 구판 인용, 실패한 색인과 직전 판본 복구', async t => {
  const f = fixture(t);
  const a = f.material('r1', '합성규정', 'A');
  const first = (await f.ingest('v1',[a])).documents[0];
  f.allow(first.id);
  const original = loadStore(f.dataDir).passages[0];
  const b = f.material('r2', '새 규정명', 'B');
  const later = (await f.ingest('v2',[b], {r2:first.id})).documents[0];
  assert.equal(later.id, first.id);
  assert.notEqual(later.edition_id, first.edition_id);
  const view = loadStore(f.dataDir);
  assert.equal(view.documents[0].title, '새 규정명');
  assert.equal(view.history.length, 2);
  assert.equal(view.findPassage(first.edition_id,original.id).text, a.passage.text);
  assert.equal(view.findPassage(later.edition_id,original.id), null);
  const invalid = {...b, doc:{...b.doc, sha256:'0'.repeat(64)}};
  await assert.rejects(f.ingest('invalid',[invalid]));
  const invalidTable = {...b, passage:{...b.passage,tables:[{locator:'합성 표',rows:0,columns:1,cells:[]}]}};
  await assert.rejects(f.ingest('invalid-table',[invalidTable]));
  const cell = {row:0,column:0,rowspan:1,colspan:1,text:'합성'};
  for (const cells of [[cell], [cell, cell]]) {
    const grid = {locator:'누락 또는 중복 셀',rows:1,columns:2,cells};
    await assert.rejects(f.ingest('invalid-grid',[{...b,passage:{...b.passage,tables:[grid]}}]));
  }
  const invalidDate = {...b, doc:{...b.doc, effective_on:'2026-02-30'}};
  await assert.rejects(f.ingest('invalid-date',[invalidDate]));
  assert.equal(loadStore(f.dataDir).version, 'v2');
  assert.throws(() => activateVersion(f.dataDir,'v-unknown'));
  activateVersion(f.dataDir,'v1');
  assert.equal(loadStore(f.dataDir).documents[0].title,'합성규정');
  assert.equal(loadStore(f.dataDir).history.length,2);
  writeFileSync(b.path,'교체된 내용');
  assert.throws(() => activateVersion(f.dataDir,'v2'));
  assert.equal(loadStore(f.dataDir).version,'v1');
});

test('동일 원본의 색인 보정 뒤에도 기존 근거는 원래 문구와 연결', async t => {
  const f = fixture(t);
  const a = f.material('r1','합성규정','A');
  const first = (await f.ingest('v1',[a])).documents[0];
  f.allow(first.id);
  const original = loadStore(f.dataDir).passages[0];
  const corrected = {...a,passage:{...a.passage,text:'같은 원문의 보정된 추출문'}};
  await assert.rejects(f.ingest('v1',[corrected]));
  await f.ingest('v2',[corrected]);
  const view = loadStore(f.dataDir);
  assert.equal(view.documents[0].edition_id, first.edition_id);
  assert.equal(view.history.length,1);
  assert.notEqual(view.passages[0].id,original.id);
  assert.equal(view.findPassage(first.edition_id,original.id).text, original.text);
  assert.equal(view.passagesForEdition(first.edition_id,original.id)[0].id,original.id);
  assert.equal(view.passagesForEdition(first.edition_id)[0].id,view.passages[0].id);
});

test('부분 개정이 나머지 규정과 구판 근거를 보존하고 오래된 기준판을 거부한다', async t => {
  const f = fixture(t);
  const first = f.material('v1-a', '첫째규정', 'A');
  const second = f.material('v1-b', '둘째규정', 'B');
  const initial = await f.ingest('v1', [first, second]);
  f.allow(...initial.documents.map(doc => doc.id));
  const saved = loadStore(f.dataDir).passages.find(p => p.text === first.passage.text);
  const revised = f.material('v2-a', '첫째규정', 'A2');
  revised.doc.supersedes_sha256 = first.doc.sha256;
  revised.doc.supersedes_basis = '합성 부칙';
  await f.ingest('v2', [revised], undefined, 'v1');
  await f.ingest('v2', [revised], undefined, 'v1');
  const view = loadStore(f.dataDir);
  assert.equal(view.documents.length, 2);
  assert.equal(view.history.length, 3);
  assert.ok(view.documents.some(doc => doc.sha256 === second.doc.sha256));
  assert.equal(view.findPassage(saved.edition_id, saved.id).text, first.passage.text);
  await assert.rejects(f.ingest('stale', [revised], undefined, 'v1'));
  const conflict = {...revised, doc:{...revised.doc, supersedes_sha256:second.doc.sha256}};
  await assert.rejects(f.ingest('invalid', [conflict], undefined, 'v2'));
  assert.equal(loadStore(f.dataDir).version, 'v2');
});

test('Windows에서 다른 사용자 그룹에 노출된 DB는 검색하지 않는다', {skip: process.platform !== 'win32'}, async t => {
  const {execFileSync} = await import('node:child_process');
  const f = fixture(t);
  const {documents} = await f.ingest('v1', [f.material('sample','합성규정','표본')]);
  f.allow(documents[0].id);
  assert.equal(loadStore(f.dataDir).documents.length, 1);
  execFileSync('icacls.exe', [join(f.dataDir, 'regulations.sqlite'), '/grant', '*S-1-1-0:(R)']);
  assert.throws(() => loadStore(f.dataDir));
});

const withId = (m, id) => ({...m, doc:{...m.doc, id}, passage:{...m.passage, document_id:id}});

test('이미 등록된 원천 문서 ID에 처음 보는 규정명은 대응 파일로 확인해야 연결한다', async t => {
  const f = fixture(t);
  const [first] = (await f.ingest('v1', [f.material('sample-1', '공개복무규정', 'PUBLIC')])).documents;
  assert.equal(first.identity, 'new');
  f.allow(first.id);
  // A different regulation whose metadata was copied with the id left unchanged.
  const audit = f.material('audit', '비공개감사규정', 'SECRET');
  const reused = withId(audit, 'sample-1');
  await assert.rejects(f.ingest('v2', [reused], undefined, 'v1'), /sample-1.*비공개감사규정.*이름 대응 파일/);
  await assert.rejects(f.ingest('v2', [reused]), /이름 대응 파일/);
  const retyped = {...reused, doc:{...reused.doc, title:'공개복무규정', document_type:'지침'}};
  await assert.rejects(f.ingest('v2', [retyped], undefined, 'v1'), /sample-1/);
  assert.deepEqual(f.rawVersions(), ['v1']);
  assert.deepEqual(loadStore(f.dataDir).history.map(d => d.title), ['공개복무규정']);
  // The refused imports bound nothing, so with its own id the regulation gets its own ID.
  const [separate] = (await f.ingest('v2', [audit], undefined, 'v1')).documents;
  assert.equal(separate.identity, 'new');
  assert.notEqual(separate.id, first.id);
  assert.deepEqual(loadStore(f.dataDir).documents.map(d => d.title), ['공개복무규정']);
  // A rename that keeps the source id is accepted only when the alias file confirms the existing ID.
  const renamed = withId(f.material('renamed', '공개근무규정', 'PUBLIC-2'), 'sample-1');
  await assert.rejects(f.ingest('v3', [renamed], {'sample-1':separate.id}, 'v2'));
  const [linked] = (await f.ingest('v3', [renamed], {'sample-1':first.id}, 'v2')).documents;
  assert.equal(linked.id, first.id);
  assert.equal(linked.identity, 'existing');
  assert.deepEqual(loadStore(f.dataDir).documents.map(d => d.title), ['공개근무규정']);
});

test('잘못 등록한 자료 묶음은 discard로 이력·식별자 대응·저장 파일에서 함께 지운다', async t => {
  const f = fixture(t);
  const a = f.material('a', '합성복무규정', 'A');
  const b = f.material('b', '합성보안지침', 'B', '지침');
  const initial = await f.ingest('v1', [a, b]);
  f.allow(...initial.documents.map(d => d.id));
  const kept = initial.documents[1].id;
  // v2: a wrong edition of the first regulation, and a rename of the second registered without the alias file.
  const wrong = f.material('a2', '합성복무규정', 'WRONG-EDITION-MARK');
  const renamed = f.material('b2', '합성정보보안지침', 'B2', '지침');
  const second = await f.ingest('v2', [wrong, renamed], undefined, 'v1');
  assert.equal(second.replaced_active, undefined);
  assert.equal(second.documents[1].identity, 'new');
  assert.throws(() => discardVersion(f.dataDir, 'v2'), /활성/);
  assert.throws(() => discardVersion(f.dataDir, 'v-unknown'), /등록된 색인 버전/);
  activateVersion(f.dataDir, 'v1');
  // Activation only switches the active release: the wrong edition stays in history and in the file, and the rename still conflicts.
  assert.equal(loadStore(f.dataDir).history.length, 3);
  assert.ok(readFileSync(f.database).includes('WRONG-EDITION-MARK'));
  await assert.rejects(f.ingest('v3', [renamed], {b2:kept}, 'v1'), /충돌/);
  assert.deepEqual(discardVersion(f.dataDir, 'v2'), {version:'v2', document_count:3, identity_count:3, warnings:[]});
  assert.deepEqual(f.rawVersions(), ['v1']);
  assert.deepEqual(loadStore(f.dataDir).history.map(d => d.sha256).sort(), [a.doc.sha256, b.doc.sha256].sort());
  assert.ok(!readFileSync(f.database).includes('WRONG-EDITION-MARK'));
  const [linked] = (await f.ingest('v3', [renamed], {b2:kept}, 'v1')).documents;
  assert.equal(linked.id, kept);
  assert.equal(linked.identity, 'existing');
});

test('오래된 자료 묶음을 지워도 남은 묶음이 쓰는 식별자 대응은 유지한다', async t => {
  const f = fixture(t);
  const [first] = (await f.ingest('v1', [f.material('x1', '첫이름규정', 'X1')])).documents;
  await f.ingest('v2', [f.material('x2', '새이름규정', 'X2')], {x2:first.id}, 'v1');
  await f.ingest('v3', [f.material('y', '다른규정', 'Y')], undefined, 'v2');
  // The new name came in with v2, and the document that v3 inherited still uses it.
  assert.equal(discardVersion(f.dataDir, 'v2').identity_count, 0);
  assert.equal(discardVersion(f.dataDir, 'v1').identity_count, 2);
  const [revised] = (await f.ingest('v4', [withId(f.material('x3', '새이름규정', 'X3'), 'x2')], undefined, 'v3')).documents;
  assert.equal(revised.id, first.id);
  assert.equal(revised.identity, 'existing');
  // The ID derived from the first name still belongs to the renamed regulation, so a new document under that name needs confirmation too.
  await assert.rejects(f.ingest('v5', [f.material('z', '첫이름규정', 'Z')], undefined, 'v4'), /이미 다른 이름의 규정/);
  assert.deepEqual(f.rawVersions(), ['v3', 'v4']);
});

test('release 열이 없던 저장소도 그대로 열고, 출처를 모르는 식별자 대응은 discard로 정리한다', async t => {
  const f = fixture(t);
  const [first] = (await f.ingest('v1', [f.material('sample-1', '공개복무규정', 'P')])).documents;
  const audit = f.material('audit', '비공개감사규정', 'S');
  // The state an earlier version left behind: a different regulation filed under an existing ID.
  await f.ingest('v2', [audit], {audit:first.id}, 'v1');
  const legacy = new DatabaseSync(f.database);
  legacy.exec('ALTER TABLE identities DROP COLUMN release');
  legacy.close();
  f.allow(first.id);
  assert.equal(loadStore(f.dataDir).documents[0].title, '비공개감사규정');
  activateVersion(f.dataDir, 'v1');
  const migrated = new DatabaseSync(f.database, {readOnly:true});
  assert.deepEqual(migrated.prepare('SELECT DISTINCT release FROM identities').all().map(row => row.release), [null]);
  migrated.close();
  assert.equal(discardVersion(f.dataDir, 'v2').identity_count, 2);
  const [own] = (await f.ingest('v3', [audit], undefined, 'v1')).documents;
  assert.equal(own.identity, 'new');
  assert.notEqual(own.id, first.id);
  assert.deepEqual(loadStore(f.dataDir).documents.map(d => d.title), ['공개복무규정']);
});

test('전체 교체로 빠진 규정은 구판과 근거 ID로도 열리지 않고 등록 결과가 빠진 건수를 알린다', async t => {
  const f = fixture(t);
  const a = f.material('a', '합성복무규정', 'A');
  const b = f.material('b', '합성보안지침', 'DROPPED', '지침');
  const initial = await f.ingest('v1', [a, b]);
  assert.equal(initial.replaced_active, undefined);
  f.allow(...initial.documents.map(d => d.id));
  const dropped = loadStore(f.dataDir).passages.find(p => p.text.includes('DROPPED'));
  assert.deepEqual((await f.ingest('v2', [a])).replaced_active, {version:'v1', removed_documents:1});
  assert.equal((await f.ingest('v2', [a])).replaced_active, undefined);
  const view = loadStore(f.dataDir);
  assert.deepEqual(view.history.map(d => d.title), ['합성복무규정']);
  assert.deepEqual(view.registered.map(d => d.title), ['합성복무규정']);
  assert.equal(view.findPassage(dropped.edition_id, dropped.id), null);
  assert.deepEqual(view.passagesForEdition(dropped.edition_id), []);
  assert.deepEqual(view.passagesForEdition(dropped.edition_id, dropped.id), []);
  assert.equal(view.passageRendition(dropped.edition_id, dropped.id), null);
  activateVersion(f.dataDir, 'v1');
  assert.equal(loadStore(f.dataDir).findPassage(dropped.edition_id, dropped.id).text, dropped.text);
});

test('lifecycle이 active가 아닌 문서는 기본 검색 대상에서 빠지고 registered와 등록 결과에 남는다', async t => {
  const f = fixture(t);
  const a = f.material('a', '합성복무규정', 'A');
  const w = f.material('w', '합성보안지침', 'WITHDRAWN-MARK', '지침');
  w.doc.lifecycle = 'withdrawn';
  const n = f.material('n', '합성여비규정', 'N');
  delete n.doc.lifecycle;
  const {documents} = await f.ingest('v1', [a, w, n]);
  assert.deepEqual(documents.map(d => d.lifecycle), [undefined, 'withdrawn', undefined]);
  assert.ok(!Object.hasOwn(documents[0], 'lifecycle'));
  f.allow(...documents.map(d => d.id));
  const view = loadStore(f.dataDir);
  assert.deepEqual(view.documents.map(d => d.title).sort(), ['합성복무규정', '합성여비규정']);
  assert.ok(view.passages.every(p => !p.text.includes('WITHDRAWN-MARK')));
  assert.deepEqual(view.registered.map(d => [d.title, d.lifecycle]).sort(),
    [['합성보안지침', 'withdrawn'], ['합성복무규정', 'active'], ['합성여비규정', undefined]]);
  f.allow(documents[0].id);
  assert.deepEqual(loadStore(f.dataDir).registered.map(d => d.title), ['합성복무규정']);
});

test('공개 여부와 검색 범위를 정하는 필드의 형식 오류는 문서 ID와 함께 거부한다', async t => {
  const f = fixture(t);
  const a = f.material('doc-a', '합성예산지침', 'A', '지침');
  const attempt = (version, doc, passage = {}) =>
    f.ingest(version, [{...a, doc:{...a.doc, ...doc}, passage:{...a.passage, ...passage}}]);
  for (const lifecycle of ['', ' active', 'active\n', true, 1]) await assert.rejects(attempt('v1', {lifecycle}), /lifecycle.*doc-a/);
  for (const budget_year of ['2026', 2026.5, true]) await assert.rejects(attempt('v1', {budget_year}), /budget_year.*doc-a/);
  await assert.rejects(attempt('v1', {focus_key:1}), /focus_key.*doc-a/);
  for (const field of ['budget_scope', 'source_locator', 'parent_task']) {
    await assert.rejects(attempt('v1', {}, {[field]:{a:1}}), new RegExp(field + '.*doc-a'));
  }
  assert.equal(existsSync(f.database), false);
  const accepted = await attempt('v1', {lifecycle:null, budget_year:2026, focus_key:'budget'},
    {budget_scope:'기관공통', source_locator:null, parent_task:'합성 업무'});
  assert.ok(!Object.hasOwn(accepted.documents[0], 'lifecycle'));
  // The set of values is open, so a typo is accepted; the import result is where it shows.
  assert.equal((await attempt('v2', {lifecycle:'Active'})).documents[0].lifecycle, 'Active');
});

test('보정 전 근거 ID는 자신이 속한 색인의 문서 정보와 교체 여부를 알려 준다', async t => {
  const f = fixture(t);
  const a = f.material('r1', '합성여비규정', 'A');
  a.doc.review_status = '미검수';
  const first = (await f.ingest('v1', [a])).documents[0];
  f.allow(first.id);
  const original = loadStore(f.dataDir).passages[0];
  assert.equal(loadStore(f.dataDir).passageRendition(first.edition_id, original.id).preferred, true);
  await f.ingest('v2', [{...a, doc:{...a.doc, review_status:'검수완료'}, passage:{...a.passage, text:'보정된 추출문'}}]);
  const view = loadStore(f.dataDir);
  const old = view.passageRendition(first.edition_id, original.id);
  assert.equal(old.preferred, false);
  assert.equal(old.document.review_status, '미검수');
  const current = view.passageRendition(first.edition_id, view.passages[0].id);
  assert.equal(current.preferred, true);
  assert.equal(current.document, view.documents[0]);
  assert.equal(current.document.review_status, '검수완료');
  assert.equal(view.passageRendition(first.edition_id, 'p-unknown'), null);
  assert.equal(view.passageRendition('unknown@edition', original.id), null);
  assert.equal(view.findPassage(first.edition_id, original.id).text, original.text);
});

test('여러 묶음이 승계한 같은 문서는 한 판본으로 읽고, 복구한 중간 묶음의 문서도 활성 목록에 남는다', async t => {
  const f = fixture(t);
  const initial = await f.ingest('v1', [f.material('keep', '유지규정', 'KEEP'), f.material('other-1', '개정규정', 'O1')]);
  f.allow(...initial.documents.map(d => d.id));
  const editions = [];
  for (const n of [2, 3, 4]) {
    editions[n] = f.material('other-' + n, '개정규정', 'O' + n);
    await f.ingest('v' + n, [editions[n]], undefined, 'v' + (n - 1));
  }
  const latest = loadStore(f.dataDir);
  assert.equal(latest.documents.length, 2);
  assert.equal(latest.history.length, 5);
  activateVersion(f.dataDir, 'v2');
  const view = loadStore(f.dataDir);
  assert.equal(view.version, 'v2');
  assert.deepEqual(view.documents.map(d => d.title).sort(), ['개정규정', '유지규정']);
  assert.equal(view.documents.find(d => d.title === '개정규정').sha256, editions[2].doc.sha256);
  assert.equal(view.passages.length, 2);
  assert.equal(view.history.length, 5);
  assert.equal(view.history.filter(d => d.title === '유지규정').length, 1);
  for (const doc of view.history) assert.equal(view.passagesForEdition(doc.edition_id).length, 1);
});

test('등록 도중 프로세스가 죽어 남은 저널은 읽을 때 되돌리고 직전 자료를 제공한다', async t => {
  const f = fixture(t);
  const {documents} = await f.ingest('v1', [f.material('a', '합성규정', 'A')]);
  f.allow(documents[0].id);
  // Kill a writer whose open transaction has already spilled pages into the database file.
  const script = join(f.temp, 'crash.cjs');
  writeFileSync(script, `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(process.argv[2]);
    db.exec('PRAGMA cache_size=2; BEGIN IMMEDIATE');
    db.prepare("INSERT INTO releases(version,fingerprint) VALUES ('crashed','-')").run();
    db.prepare('UPDATE documents SET passages = passages || ?').run(' '.repeat(1 << 21));
    console.log('spilled');
    setInterval(() => {}, 1000);`);
  const child = spawn(process.execPath, [script, f.database]);
  t.after(() => child.kill('SIGKILL'));
  await Promise.race([once(child.stdout, 'data'), once(child, 'exit')]);
  assert.equal(child.exitCode, null);
  child.kill('SIGKILL');
  await once(child, 'exit');
  assert.ok(statSync(f.database + '-journal').size > 0);
  // SQLITE_READONLY_ROLLBACK: a read-only connection cannot roll this journal back.
  assert.throws(() => f.rawVersions(), error => (error.errcode & 0xff) === 8);
  const view = loadStore(f.dataDir);
  assert.equal(view.version, 'v1');
  assert.equal(view.passages[0].text, '합성 조문 A');
  assert.equal(existsSync(f.database + '-journal'), false);
  assert.deepEqual(f.rawVersions(), ['v1']);
});

test('쓰기 오류로 실패한 등록은 뜨거운 저널을 남기지 않는다', {skip: !posix}, async t => {
  const f = fixture(t);
  const {documents} = await f.ingest('v1', [f.material('a', '합성규정', 'A')]);
  f.allow(documents[0].id);
  const big = f.material('big', '큰규정', 'BIG');
  big.passage.text = '합성 조문 '.repeat(1 << 19);
  writeFileSync(f.sourceIndex, f.index('v2', [big], 'v1'));
  // A file size limit stands in for a full disk: the write fails inside the transaction.
  const run = spawnSync('sh', ['-c', 'ulimit -f 4096 && exec "$@"', 'sh', process.execPath, cli, '--update',
    f.sourceIndex, f.originalsRoot, f.dataDir], {encoding:'utf8'});
  assert.equal(run.status, 1, run.stderr);
  assert.equal(existsSync(f.database + '-journal'), false);
  assert.deepEqual(f.rawVersions(), ['v1']);
  assert.equal(loadStore(f.dataDir).version, 'v1');
});

test('색인과 이름 대응 파일의 UTF-8 BOM은 받아들이고 다른 인코딩은 파일 이름과 함께 알린다', async t => {
  const f = fixture(t);
  const a = f.material('r1', '합성규정', 'A');
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const run = () => importCorpus({sourceIndex:f.sourceIndex, originalsRoot:f.originalsRoot, dataDir:f.dataDir});
  const named = pattern => error => error.message.includes(f.sourceIndex) && pattern.test(error.message);
  writeFileSync(f.sourceIndex, Buffer.concat([bom, Buffer.from(f.index('v1', [a]))]));
  const [first] = (await run()).documents;
  await run();
  // The fingerprint covers the raw bytes, so the same version without the BOM counts as changed content.
  writeFileSync(f.sourceIndex, f.index('v1', [a]));
  await assert.rejects(run(), /새 버전/);
  for (const encoding of ['utf16le', 'ucs2']) {
    const bytes = Buffer.from('﻿' + f.index('v2', [a]), encoding);
    writeFileSync(f.sourceIndex, encoding === 'ucs2' ? bytes.swap16() : bytes);
    await assert.rejects(run(), named(/UTF-16/));
  }
  // Bytes that are not UTF-8, as Korean text saved in CP949 would be, and truncated JSON.
  writeFileSync(f.sourceIndex, Buffer.concat([Buffer.from('{"version":"'), Buffer.from([0xc7, 0xd1]), Buffer.from('"}')]));
  await assert.rejects(run(), named(/UTF-8로 저장한 JSON/));
  writeFileSync(f.sourceIndex, '{"version":');
  await assert.rejects(run(), named(/UTF-8로 저장한 JSON/));
  assert.deepEqual(f.rawVersions(), ['v1']);
  const alias = join(f.temp, 'alias.json');
  writeFileSync(alias, Buffer.concat([bom, Buffer.from(JSON.stringify({r2:first.id}))]));
  assert.deepEqual(readJson(alias).data, {r2:first.id});
  writeFileSync(alias, Buffer.from('﻿{}', 'utf16le'));
  assert.throws(() => readJson(alias), error => error.message.includes(alias) && /UTF-16/.test(error.message));
  // access.json accepts a BOM; saved as UTF-16 it fails closed with zero documents.
  const access = join(f.dataDir, 'access.json');
  writeFileSync(access, '﻿' + JSON.stringify({allowed_regulations:[first.id]}), {mode:0o600});
  assert.equal(loadStore(f.dataDir).documents.length, 1);
  writeFileSync(access, Buffer.from('﻿' + JSON.stringify({allowed_regulations:[first.id]}), 'utf16le'), {mode:0o600});
  assert.deepEqual(loadStore(f.dataDir).documents, []);
});

test('import.mjs 명령으로 등록, 이름 대응, 복구, 삭제를 실행한다', async t => {
  const f = fixture(t);
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], {encoding:'utf8'});
  writeFileSync(f.sourceIndex, f.index('v1', [f.material('r1', '합성규정', 'A')]));
  const first = run(f.sourceIndex, f.originalsRoot, f.dataDir);
  assert.equal(first.status, 0, first.stderr);
  const [registered] = JSON.parse(first.stdout).documents;
  assert.equal(registered.identity, 'new');
  assert.ok(!Object.hasOwn(JSON.parse(first.stdout), 'warnings'));
  const update = join(f.temp, 'update.json'), alias = join(f.temp, 'alias.json');
  writeFileSync(update, f.index('v2', [f.material('r2', '새 규정명', 'B')], 'v1'));
  writeFileSync(alias, Buffer.from('﻿{}', 'utf16le'));
  const encoded = run('--update', update, f.originalsRoot, f.dataDir, alias);
  assert.equal(encoded.status, 1);
  assert.match(encoded.stderr, /UTF-16/);
  writeFileSync(alias, '﻿' + JSON.stringify({r2:registered.id}));
  const second = run('--update', update, f.originalsRoot, f.dataDir, alias);
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(JSON.parse(second.stdout).documents.map(d => [d.id, d.identity]), [[registered.id, 'existing']]);
  const refused = run('--discard', f.dataDir, 'v2');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /활성/);
  assert.equal(run('--activate', f.dataDir, 'v1').status, 0);
  const discarded = run('--discard', f.dataDir, 'v2');
  assert.equal(discarded.status, 0, discarded.stderr);
  assert.deepEqual(JSON.parse(discarded.stdout), {version:'v2', document_count:1, identity_count:2});
  assert.deepEqual(f.rawVersions(), ['v1']);
  const usage = run('--discard', f.dataDir);
  assert.equal(usage.status, 1);
  assert.match(usage.stderr, /--discard/);
});

test('다른 계정이 읽을 수 있는 원문 폴더는 등록 결과와 명령 출력에 경고로 알린다', {skip: !posix}, async t => {
  const f = fixture(t);
  const a = f.material('r1', '합성규정', 'A');
  assert.deepEqual((await f.ingest('v1', [a])).warnings, []);
  // Other accounts reach the originals only if every folder above the temp folder lets them through.
  let reachable = true;
  for (let dir = dirname(f.temp), last = f.temp; dir !== last; last = dir, dir = dirname(dir)) {
    reachable &&= (statSync(dir).mode & 0o001) !== 0;
  }
  chmodSync(f.temp, 0o755);
  chmodSync(f.originalsRoot, 0o755);
  const {warnings} = await f.ingest('v2', [a]);
  assert.equal(warnings.length, reachable ? 1 : 0);
  const run = spawnSync(process.execPath, [cli, f.sourceIndex, f.originalsRoot, f.dataDir], {encoding:'utf8'});
  assert.equal(run.status, 0, run.stderr);
  assert.ok(!Object.hasOwn(JSON.parse(run.stdout), 'warnings'));
  if (reachable) {
    assert.match(warnings[0], /원문 폴더.*다른 계정/);
    assert.match(run.stderr, /주의: 원문 폴더/);
  }
  chmodSync(f.originalsRoot, 0o711);
  assert.deepEqual((await f.ingest('v2', [a])).warnings, []);
});

test('원문 파일의 형식 표지가 original_format과 다르면 등록하지 않는다', async t => {
  const f = fixture(t);
  // A legacy file: HWPX suffix, HWP 5 content.
  const legacy = f.material('legacy', '합성구형규정', 'L', '규정', 'hwp');
  await assert.rejects(f.ingest('v1', [{...legacy, doc:{...legacy.doc, original_format:'hwpx'}}]), /hwp.*original_format.*legacy/);
  const zip = f.material('zip', '합성규정', 'Z');
  await assert.rejects(f.ingest('v1', [{...zip, doc:{...zip.doc, original_format:'hwp'}}]), /hwpx.*original_format.*zip/);
  assert.equal((await f.ingest('v1', [legacy, zip])).documents.length, 2);
});

test('등록 입력 검증: 경로가 든 원본 이름, 없는 대응 대상, 승계 원본 변경, 기준 버전 지정', async t => {
  const f = fixture(t);
  const a = f.material('a', '합성규정', 'A');
  const b = f.material('b', '합성지침', 'B', '지침');
  a.doc.original_url = 'https://example.invalid/original/a';
  for (const original_name of ['../a.hwpx', 'sub/a.hwpx']) {
    await assert.rejects(f.ingest('v1', [{...a, doc:{...a.doc, original_name}}]), /원문 등록 정보.*\(원천 문서 ID: a\)/);
  }
  await assert.rejects(importCorpus({sourceIndex:(writeFileSync(f.sourceIndex, f.index('v1', [a, b], 'v0')), f.sourceIndex),
    originalsRoot:f.originalsRoot, dataDir:f.dataDir}), /base_version/);
  const {documents} = await f.ingest('v1', [a, b]);
  f.allow(...documents.map(d => d.id));
  assert.ok(loadStore(f.dataDir).documents.every(d => !Object.hasOwn(d, 'original_url')));
  const c = f.material('c', '새 지침명', 'C', '지침');
  await assert.rejects(f.ingest('v2', [c], {c:'reg-' + '0'.repeat(24)}, 'v1'), /기존 규정 ID/);
  await assert.rejects(f.ingest('v2', [c], {missing:documents[1].id}, 'v1'), /이름 대응표/);
  await assert.rejects(importCorpus({sourceIndex:(writeFileSync(f.sourceIndex, f.index('v2', [c])), f.sourceIndex),
    originalsRoot:f.originalsRoot, dataDir:f.dataDir, update:true}), /base_version/);
  // An update re-verifies the originals of the documents it inherits.
  writeFileSync(b.path, '교체된 내용');
  await assert.rejects(f.ingest('v2', [f.material('a2', '합성규정', 'A2')], undefined, 'v1'), /원본 대조/);
  assert.equal(loadStore(f.dataDir).version, 'v1');
});

test('POSIX 권한: 열린 데이터 폴더, 남이 쓸 수 있거나 링크인 접근 목록, 원문 폴더 밖 원본', {skip: !posix}, async t => {
  const f = fixture(t);
  const a = f.material('a', '합성규정', 'A');
  const {documents} = await f.ingest('v1', [a]);
  f.allow(documents[0].id);
  const doc = loadStore(f.dataDir).documents[0];
  assert.equal(statSync(f.database).mode & 0o777, 0o600);
  for (const mode of [0o750, 0o705, 0o701]) {
    chmodSync(f.dataDir, mode);
    assert.throws(() => loadStore(f.dataDir), /0700/);
    assert.throws(() => activateVersion(f.dataDir, 'v1'), /0700/);
    await assert.rejects(f.ingest('v1', [a]), /0700/);
  }
  chmodSync(f.dataDir, 0o700);
  const access = join(f.dataDir, 'access.json');
  for (const mode of [0o664, 0o646]) {
    chmodSync(access, mode);
    const closed = loadStore(f.dataDir);
    assert.deepEqual([closed.documents, closed.registered, closed.history, closed.passages], [[], [], [], []]);
  }
  chmodSync(access, 0o600);
  assert.equal(loadStore(f.dataDir).documents.length, 1);
  const elsewhere = join(f.temp, 'access.json');
  renameSync(access, elsewhere);
  symlinkSync(elsewhere, access);
  assert.deepEqual(loadStore(f.dataDir).documents, []);
  // Same bytes, but outside the originals folder or reached through a link: not the registered original.
  assert.ok(verifiedOriginal(doc));
  const outside = join(dirname(doc.original_root), 'outside.hwpx');
  copyFileSync(doc.original_path, outside);
  assert.equal(verifiedOriginal({...doc, original_path:outside}), null);
  unlinkSync(doc.original_path);
  symlinkSync(outside, doc.original_path);
  assert.equal(verifiedOriginal(doc), null);
  const inside = join(doc.original_root, 'copy.hwpx');
  copyFileSync(outside, inside);
  unlinkSync(doc.original_path);
  symlinkSync(inside, doc.original_path);
  assert.equal(verifiedOriginal(doc), null);
  unlinkSync(doc.original_path);
  copyFileSync(outside, doc.original_path);
  assert.ok(verifiedOriginal(doc));
});

test('macOS에서 접근 허용 ACL이 붙은 데이터 폴더는 열지 않는다', {skip: process.platform !== 'darwin'}, async t => {
  const f = fixture(t);
  const {documents} = await f.ingest('v1', [f.material('sample','합성규정','표본')]);
  f.allow(documents[0].id);
  assert.equal(loadStore(f.dataDir).documents.length, 1);
  const acl = (...args) => spawnSync('/bin/chmod', [...args, f.dataDir], {encoding:'utf8'});
  try {
    // A deny entry does not widen access and is tolerated.
    assert.equal(acl('+a', 'everyone deny delete').status, 0);
    assert.equal(loadStore(f.dataDir).documents.length, 1);
    assert.equal(acl('+a', 'everyone allow list,search,readattr').status, 0);
    assert.throws(() => loadStore(f.dataDir), /ACL/);
    assert.throws(() => activateVersion(f.dataDir, 'v1'), /ACL/);
  } finally {
    acl('-N');
  }
  assert.equal(loadStore(f.dataDir).documents.length, 1);
});
