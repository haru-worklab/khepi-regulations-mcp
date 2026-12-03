import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { activateVersion, importCorpus, loadStore, verifiedOriginal } from '../store.mjs';

function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(), 'reg-store-'));
  t.after(() => rmSync(temp, {recursive:true,force:true}));
  const originalsRoot = join(temp, 'originals');
  const dataDir = join(temp, 'private');
  const sourceIndex = join(temp, 'source.json');
  mkdirSync(originalsRoot);
  function material(name, title, marker, type = '규정') {
    const path = join(originalsRoot, name + '.hwpx');
    const body = Buffer.from('합성 원본 ' + marker);
    writeFileSync(path, body);
    const sha256 = createHash('sha256').update(body).digest('hex');
    const doc = {corpus_id:'internal_regulations', id:name, title, document_type:type, sha256,
      original_name:name + '.hwpx', original_format:'hwpx', lifecycle:'active'};
    const passage = {corpus_id:'internal_regulations', id:name + '-1', document_id:name,
      heading:'제1조', article:'제1조', section_type:'article', text:'합성 조문 ' + marker, requires_original_review:false};
    return {doc,passage,path};
  }
  async function ingest(version, material, aliases, baseVersion) {
    writeFileSync(sourceIndex, JSON.stringify({version,base_version:baseVersion,corpus_id:'internal_regulations',
      documents:material.map(m => m.doc), passages:material.map(m => m.passage)}));
    return importCorpus({sourceIndex, originalsRoot, dataDir, aliases, update:baseVersion !== undefined});
  }
  function allow(...ids) {
    writeFileSync(join(dataDir,'access.json'), JSON.stringify({allowed_regulations:ids}), {mode:0o600});
  }
  return {dataDir, originalsRoot, temp, material, ingest, allow};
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
