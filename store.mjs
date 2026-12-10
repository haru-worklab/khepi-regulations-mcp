import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync,
} from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createInterface } from 'node:readline';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const corpusId = 'internal_regulations';
const hexDigest = /^[a-f0-9]{64}$/;
const regulationId = /^reg-[a-f0-9]{24}$/;
const databaseName = 'regulations.sqlite';
const digest = (value) => createHash('sha256').update(value).digest('hex');
const isText = (value) => typeof value === 'string' && value.trim().length > 0;
const optionalString = (value) => value == null || typeof value === 'string';
const signatures = [['hwp', Buffer.from('d0cf11e0a1b11ae1', 'hex')], ['hwpx', Buffer.from('504b0304', 'hex')]];
const titleKey = (doc) => [doc.document_type, doc.title.normalize('NFKC').replace(/\s+/g, '').toLowerCase()].join(':');
const identityKeys = (source, doc) => ['source:' + source, 'title:' + titleKey(doc)];
let cachedView;

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

function windowsCommand(dir) {
  const command = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = fileURLToPath(new URL('./windows-acl.ps1', import.meta.url));
  return [command, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Directory', dir]];
}

// Each request gets a fresh NTFS access check; reuse only the OS process.
export function createStoreReader(dir) {
  if (process.platform !== 'win32') return {read: () => loadStore(dir), close() {}};
  let worker;
  function start() {
    const [command, args] = windowsCommand(dir);
    const child = spawn(command, [...args, '-Serve'], {windowsHide:true, stdio:['pipe','pipe','ignore']});
    const pending = [];
    const current = {child, pending};
    function stop() {
      if (worker === current) worker = undefined;
      for (const done of pending.splice(0)) done(false);
      child.kill();
    }
    createInterface({input:child.stdout}).on('line', line => pending.shift()?.(line === 'OK'));
    child.on('error', stop);
    child.stdin.on('error', stop);
    child.once('exit', stop);
    current.stop = stop;
    return current;
  }
  return {
    async read() {
      const active = worker ??= start();
      await new Promise((resolve, reject) => {
        const timer = setTimeout(active.stop, 20000);
        active.pending.push(ok => {
          clearTimeout(timer);
          if (ok) resolve();
          else reject(new Error('Windows 데이터 폴더 접근권한을 확인하세요.'));
        });
        active.child.stdin.write('check\n');
      });
      return readPrivateStore(realpathSync(dir));
    },
    close() { worker?.stop(); },
  };
}

function privateDirectory(path, create = false) {
  const dir = resolve(path);
  const created = create && mkdirSync(dir, {recursive: true, mode: 0o700});
  const stat = lstatSync(dir);
  if (process.platform === 'win32') {
    requireValue(stat.isDirectory(), '데이터 디렉터리를 확인하세요.');
    const [command, args] = windowsCommand(dir);
    execFileSync(command, [...args, ...(created ? ['-Initialize'] : [])], {windowsHide:true, timeout:20000});
    return realpathSync(dir);
  }
  requireValue(stat.isDirectory() && (stat.mode & 0o077) === 0 &&
    (typeof process.getuid !== 'function' || stat.uid === process.getuid()),
  '데이터 폴더는 현재 사용자 소유의 비공개 디렉터리(0700)여야 합니다.');
  if (process.platform === 'darwin') {
    requireValue(!hasAllowEntry(dir),
      '데이터 폴더의 ACL을 확인할 수 없거나 접근을 허용하는(allow) ACL 항목이 있습니다. "chmod -N <데이터 폴더>"로 ACL을 지운 뒤 다시 실행하세요.');
  }
  return realpathSync(dir);
}

// macOS ACL entries are not part of the mode bits: an allow entry opens a 0700 folder to another account.
// Deny entries only narrow access. Anything that cannot be read as a clean listing counts as open.
function hasAllowEntry(dir) {
  try {
    const listing = execFileSync('/bin/ls', ['-lde', dir],
      {encoding:'utf8', timeout:10000, env:{LC_ALL:'C'}, stdio:['ignore','pipe','ignore']});
    return listing.split('\n').slice(1).some(line => /^\s*\d+:.*\ballow\b/.test(line));
  } catch {
    return true;
  }
}

// The server keeps serving originals from this folder after the import. Mode bits only: the root is
// readable by group or others and every folder above it lets that same class pass through.
function openToOtherAccounts(root) {
  if (process.platform === 'win32') return false;
  try {
    const above = [];
    for (let dir = dirname(root), last = root; dir !== last; last = dir, dir = dirname(dir)) above.push(statSync(dir).mode);
    const mode = statSync(root).mode;
    return [[0o040, 0o010], [0o004, 0o001]].some(([read, enter]) => mode & read && above.every(m => m & enter));
  } catch {
    return false;
  }
}

// Hand-written JSON on Windows often carries a BOM or is UTF-16. Name the file and the encoding
// instead of passing on a parser error; callers fingerprint the raw bytes.
export function readJson(path) {
  const raw = readFileSync(path);
  requireValue(!(raw[0] === 0xff && raw[1] === 0xfe) && !(raw[0] === 0xfe && raw[1] === 0xff),
    `${path} 파일은 UTF-16으로 저장되어 있습니다. UTF-16은 지원하지 않으니 UTF-8로 다시 저장하세요.`);
  try {
    return {raw, data: JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(raw))};
  } catch {
    throw new Error(`${path} 파일을 읽을 수 없습니다. UTF-8로 저장한 JSON이어야 합니다.`);
  }
}

function allowedIds(dir) {
  try {
    const path = join(dir, 'access.json');
    const stat = lstatSync(path);
    if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o022) !== 0)) return [];
    const access = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
    const ids = access?.allowed_regulations;
    if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string' && regulationId.test(id))) return [];
    return [...new Set(ids)].sort();
  } catch {
    return [];
  }
}

function originalFiles(dir) {
  const files = new Map();
  function visit(path) {
    for (const item of readdirSync(path, {withFileTypes: true})) {
      const child = join(path, item.name);
      if (item.isDirectory()) visit(child);
      if (!item.isFile() || !['.hwp', '.hwpx'].includes(extname(item.name).toLowerCase())) continue;
      const bytes = readFileSync(child);
      const hash = digest(bytes);
      const found = files.get(hash) ?? {paths: [],
        format: signatures.find(([, magic]) => bytes.subarray(0, magic.length).equals(magic))?.[0] ?? null};
      found.paths.push(child);
      files.set(hash, found);
    }
  }
  visit(dir);
  return files;
}

export function verifiedOriginal(doc) {
  try {
    const path = realpathSync(doc.original_path);
    const root = realpathSync(doc.original_root);
    const distance = relative(root, path);
    if (!distance || distance === '..' || distance.startsWith('..' + sep) || isAbsolute(distance)) return null;
    if (path !== doc.original_path || root !== doc.original_root || !lstatSync(path).isFile()) return null;
    if (digest(readFileSync(path)) !== doc.sha256) return null;
    return pathToFileURL(path).href;
  } catch {
    return null;
  }
}

function validDate(value) {
  if (value == null) return true;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(value + 'T');
}

function validTable(table) {
  if (!isText(table?.locator) || !Number.isInteger(table.rows) || table.rows < 1 ||
      !Number.isInteger(table.columns) || table.columns < 1 || !Number.isSafeInteger(table.rows * table.columns) ||
      !Array.isArray(table.cells)) return false;
  const inBounds = table.cells.every(cell => cell && typeof cell.text === 'string' &&
    Number.isInteger(cell.row) && cell.row >= 0 && Number.isInteger(cell.rowspan) && cell.rowspan > 0 &&
    Number.isInteger(cell.column) && cell.column >= 0 && Number.isInteger(cell.colspan) && cell.colspan > 0 &&
    cell.row + cell.rowspan <= table.rows && cell.column + cell.colspan <= table.columns);
  if (!inBounds) return false;
  let active = [];
  let area = 0;
  for (const cell of [...table.cells].sort((a, b) => a.row - b.row)) {
    active = active.filter(other => other.row + other.rowspan > cell.row);
    if (active.some(other => other.column < cell.column + cell.colspan &&
      cell.column < other.column + other.colspan)) return false;
    active.push(cell);
    area += cell.rowspan * cell.colspan;
  }
  return area === table.rows * table.columns;
}

function optionalTexts(value) {
  return value === undefined || (Array.isArray(value) && value.every(isText));
}

function validateSource(data, files) {
  requireValue(data?.corpus_id === corpusId && isText(data.version), '기관 규정 색인의 자료군 또는 버전이 올바르지 않습니다.');
  requireValue(Array.isArray(data.documents) && data.documents.length > 0 && Array.isArray(data.passages),
    '규정 등록부와 조문 목록이 필요합니다.');
  const groups = new Map();
  for (const doc of data.documents) {
    const where = isText(doc?.id) ? ` (원천 문서 ID: ${doc.id})` : '';
    requireValue(doc?.corpus_id === corpusId && isText(doc.id) && isText(doc.title) &&
      ['규정', '규칙', '지침'].includes(doc.document_type) && isText(doc.original_name) &&
      basename(doc.original_name) === doc.original_name && hexDigest.test(doc.sha256) &&
      ['hwp','hwpx'].includes(doc.original_format) && optionalTexts(doc.aliases) &&
      [doc.amended_on, doc.received_on, doc.effective_on, doc.final_confirmed_on, doc.repealed_on].every(validDate) &&
      (!doc.repealed_on || isText(doc.repeal_basis)) &&
      (doc.supersedes_sha256 == null || (hexDigest.test(doc.supersedes_sha256) && isText(doc.supersedes_basis))),
    '원문 등록 정보가 올바르지 않습니다.' + where);
    // These fields decide visibility and search scope, so a wrong type must not pass as a successful import.
    requireValue(doc.lifecycle == null || (isText(doc.lifecycle) && doc.lifecycle === doc.lifecycle.trim()),
      'lifecycle 값은 앞뒤 공백이 없는 문자열이어야 합니다.' + where);
    requireValue(doc.budget_year == null || Number.isInteger(doc.budget_year),
      'budget_year 값은 따옴표 없는 정수여야 합니다.' + where);
    requireValue(optionalString(doc.focus_key), 'focus_key 값은 문자열이어야 합니다.' + where);
    requireValue(!groups.has(doc.id), '중복된 원문 식별자가 있습니다.' + where);
    const {paths = [], format} = files.get(doc.sha256) ?? {};
    const file = paths.find(p => basename(p).normalize('NFC') === doc.original_name.normalize('NFC')) ??
      (paths.length === 1 ? paths[0] : null);
    requireValue(file, '규정 원본을 해시로 확인할 수 없습니다.' + where);
    // The download name relies on original_format, so the bytes must carry that format's signature.
    requireValue(format, '원문 파일이 HWPX나 HWP 형식이 아닙니다.' + where);
    requireValue(format === doc.original_format,
      `원문 파일의 실제 형식은 ${format}인데 original_format은 ${doc.original_format}입니다.` + where);
    groups.set(doc.id, {doc, file, passages: []});
  }
  const ids = new Set();
  for (const p of data.passages) {
    const where = isText(p?.document_id) && isText(p.id) ? ` (원천 문서 ID: ${p.document_id}, 근거 ID: ${p.id})` : '';
    requireValue(p?.corpus_id === corpusId && isText(p.id) && isText(p.heading) && isText(p.section_type) &&
      isText(p.text) && typeof p.requires_original_review === 'boolean' && groups.has(p.document_id) &&
      (p.article == null || typeof p.article === 'string') && optionalTexts(p.authority_roles) &&
      (p.tables === undefined || (Array.isArray(p.tables) && p.tables.every(validTable))),
    '조문 정보 또는 원문 참조가 올바르지 않습니다.' + where);
    requireValue([p.budget_scope, p.source_locator, p.parent_task].every(optionalString),
      'budget_scope, source_locator, parent_task 값은 문자열이어야 합니다.' + where);
    requireValue(!ids.has(p.id), '중복된 근거 식별자가 있습니다.' + where);
    ids.add(p.id);
    groups.get(p.document_id).passages.push(p);
  }
  for (const {doc, passages} of groups.values()) {
    requireValue(passages.length > 0, `검색 항목이 없는 문서가 있습니다 (원천 문서 ID: ${doc.id}).`);
  }
  return groups;
}

function openWriter(dir) {
  const path = join(dir, databaseName);
  if (existsSync(path)) requireValue(lstatSync(path).isFile(), '저장소 파일이 올바르지 않습니다.');
  const db = new DatabaseSync(path);
  try {
    chmodSync(path, 0o600);
    // temp_store: statement journals and the VACUUM copy hold regulation text; keep them out of the shared temp folder.
    db.exec(`
      PRAGMA busy_timeout=10000;
      PRAGMA foreign_keys=ON;
      PRAGMA temp_store=MEMORY;
      CREATE TABLE IF NOT EXISTS releases (
        seq INTEGER PRIMARY KEY, version TEXT UNIQUE NOT NULL, fingerprint TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS documents (
        release INTEGER NOT NULL REFERENCES releases(seq), regulation TEXT NOT NULL,
        metadata TEXT NOT NULL, passages TEXT NOT NULL, PRIMARY KEY (release, regulation)
      );
      CREATE TABLE IF NOT EXISTS identities (key TEXT PRIMARY KEY, regulation TEXT NOT NULL, release INTEGER);
      CREATE TABLE IF NOT EXISTS active (slot INTEGER PRIMARY KEY CHECK(slot=1), release INTEGER NOT NULL REFERENCES releases(seq));
      BEGIN IMMEDIATE;
    `);
    // Stores written before releases were recorded keep NULL: the release that introduced the key is unknown.
    if (!db.prepare("SELECT 1 FROM pragma_table_info('identities') WHERE name='release'").get()) {
      db.exec('ALTER TABLE identities ADD COLUMN release INTEGER');
    }
    db.exec('COMMIT');
    return db;
  } catch (error) {
    closeAfterFailure(db, path);
    throw error;
  }
}

// A read-only handle cannot roll a hot journal back; a read-write opener does it on its first read.
function rollBackJournal(file) {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=10000; SELECT count(*) FROM sqlite_master');
  } finally {
    db.close();
  }
}

// close() rolls an open transaction back, except after a write error (disk full): then the journal
// stays hot and read-only readers fail until a writer reopens the database.
function closeAfterFailure(db, file) {
  db.close();
  if (!existsSync(file + '-journal')) return;
  try { rollBackJournal(file); } catch { /* the caller reports the original error */ }
}

function transact(dir, work) {
  const db = openWriter(dir);
  let committed = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    const result = work(db);
    db.exec('COMMIT');
    committed = true;
    cachedView = undefined;
    return result;
  } finally {
    if (committed) db.close();
    else closeAfterFailure(db, join(dir, databaseName));
  }
}

function activate(db, seq) {
  db.prepare('INSERT INTO active VALUES (1,?) ON CONFLICT(slot) DO UPDATE SET release=excluded.release').run(seq);
}

function identityFor(db, seq, doc, alias) {
  const keys = identityKeys(doc.id, doc);
  const lookup = db.prepare('SELECT regulation FROM identities WHERE key=?');
  const [bySource, byTitle] = keys.map(key => lookup.get(key)?.regulation);
  const inUse = db.prepare('SELECT 1 FROM identities WHERE regulation=?');
  if (alias !== undefined) {
    requireValue(typeof alias === 'string' && regulationId.test(alias) && inUse.get(alias),
      '기존 규정 ID에만 새 이름을 연결할 수 있습니다.');
  }
  // A reused source id with a title never seen before is either a rename or a different regulation
  // filed by mistake under an ID that may already be on the access list. Only the alias file tells.
  requireValue(!bySource || byTitle || alias === bySource,
    `이미 등록된 원천 문서 ID "${doc.id}"에 처음 보는 규정명 "${doc.title}"이(가) 지정되었습니다. ` +
    `다른 규정이면 고유한 id를 쓰고, 같은 규정의 개명이면 이름 대응 파일에 {"${doc.id}":"${bySource}"}를 넣어 다시 등록하세요.`);
  const knownIds = new Set([bySource, byTitle, alias].filter(Boolean));
  requireValue(knownIds.size <= 1, `규정명 또는 이전 식별자의 대응이 충돌합니다 (원천 문서 ID: ${doc.id}).`);
  const id = [...knownIds][0] ?? 'reg-' + digest(titleKey(doc)).slice(0,24);
  // The ID derived from a title can still belong to a regulation that has since been renamed.
  requireValue(knownIds.size || !inUse.get(id),
    `규정명 "${doc.title}"에서 만든 규정 ID ${id}는 이미 다른 이름의 규정에 쓰이고 있습니다. ` +
    `같은 규정이면 이름 대응 파일에 {"${doc.id}":"${id}"}를 넣어 다시 등록하세요.`);
  const insert = db.prepare('INSERT OR IGNORE INTO identities VALUES (?,?,?)');
  for (const key of keys) insert.run(key, id, seq);
  return {id, identity: knownIds.size ? 'existing' : 'new'};
}

export async function importCorpus({ sourceIndex, originalsRoot, dataDir, aliases = {}, update = false }) {
  const {raw, data} = readJson(sourceIndex);
  requireValue(update ? isText(data?.base_version) && data.base_version !== data.version
    : !(data && typeof data === 'object' && Object.hasOwn(data, 'base_version')),
  '부분 개정은 --update와 적용 대상 base_version, 새로운 version을 함께 지정하세요.');
  const root = realpathSync(originalsRoot);
  const groups = validateSource(data, originalFiles(root));
  requireValue(aliases && typeof aliases === 'object' && !Array.isArray(aliases) &&
    Object.keys(aliases).every(key => groups.has(key)), '이름 대응표의 원본 식별자를 확인하세요.');
  const warnings = openToOtherAccounts(root) ? [`원문 폴더 ${root}는 이 컴퓨터의 다른 계정도 읽을 수 있습니다. ` +
    '등록한 뒤에도 원문은 이 폴더에서 제공하므로, 데이터 폴더처럼 현재 사용자만 열 수 있게 권한을 바꾸세요 (예: chmod 700 <원문 폴더>).'] : [];
  return transact(privateDirectory(dataDir, true), db => {
    const previous = db.prepare('SELECT seq,fingerprint FROM releases WHERE version=?').get(data.version);
    const base = db.prepare('SELECT seq, version FROM releases JOIN active ON seq=active.release WHERE slot=1').get();
    if (update) {
      requireValue(base && (base.version === data.base_version || previous?.seq === base.seq),
        '활성 판본과 개정의 기준 판본이 다릅니다. 변경 내용을 다시 대조하세요.');
    }
    const fingerprint = digest(raw);
    requireValue(!previous || previous.fingerprint === fingerprint, '같은 색인 버전의 내용이 변경되었습니다. 새 버전을 지정하세요.');
    const seq = previous?.seq ?? db.prepare('INSERT INTO releases(version,fingerprint) VALUES (?,?)')
      .run(data.version, fingerprint).lastInsertRowid;
    if (update && !previous) {
      db.prepare('INSERT INTO documents SELECT ?, regulation, metadata, passages FROM documents WHERE release=?').run(seq, base.seq);
    }
    const save = db.prepare('INSERT INTO documents VALUES (?,?,?,?) ON CONFLICT(release,regulation) DO UPDATE SET metadata=excluded.metadata, passages=excluded.passages');
    const docs = [];
    const used = new Set();
    for (const {doc, file, passages} of groups.values()) {
      const {id, identity} = identityFor(db, seq, doc, Object.hasOwn(aliases,doc.id) ? aliases[doc.id] : undefined);
      requireValue(!used.has(id), `한 자료 묶음에 같은 규정이 여러 판본으로 등록되어 있습니다 (원천 문서 ID: ${doc.id}).`);
      used.add(id);
      const edition = id + '@' + doc.sha256;
      if (doc.supersedes_sha256) {
        const prior = db.prepare("SELECT 1 FROM documents WHERE regulation=? AND json_extract(metadata,'$.sha256')=?").get(id, doc.supersedes_sha256);
        requireValue(prior && doc.supersedes_sha256 !== doc.sha256, `대체 대상 판본을 같은 규정에서 확인할 수 없습니다 (원천 문서 ID: ${doc.id}).`);
      }
      const metadata = {...doc, id, source_id:doc.id, edition_id:edition, original_path:file, original_root:root};
      // The upstream URL is meaningful only to its separately authorized web app.
      delete metadata.original_url;
      const indexed = passages.map(p => ({
        ...p, id:'p-' + digest(JSON.stringify([edition,p])), source_id:p.id, document_id:id, edition_id:edition,
      }));
      save.run(seq, id, JSON.stringify(metadata), JSON.stringify(indexed));
      // A lifecycle other than active keeps the document out of the default search set; show it at import time.
      const lifecycle = doc.lifecycle ?? 'active';
      docs.push({id, title:doc.title, edition_id:edition, identity, ...(lifecycle !== 'active' && {lifecycle})});
    }
    if (update) {
      const retained = db.prepare('SELECT metadata FROM documents WHERE release=?').all(seq);
      requireValue(retained.every(r => verifiedOriginal(JSON.parse(r.metadata))), '개정 자료 묶음의 원본 대조에 실패했습니다.');
    }
    const result = {version:data.version, documents:docs, passage_count:data.passages.length};
    // A full index replaces the whole active set; say how many regulations it leaves behind.
    if (!update && base && base.seq !== seq) {
      const {count} = db.prepare(`SELECT count(*) AS count FROM documents WHERE release=?
        AND regulation NOT IN (SELECT regulation FROM documents WHERE release=?)`).get(base.seq, seq);
      result.replaced_active = {version:base.version, removed_documents:count};
    }
    activate(db, seq);
    return {...result, warnings};
  });
}

export function activateVersion(dataDir, version) {
  const dir = privateDirectory(dataDir);
  requireValue(existsSync(join(dir, databaseName)), '등록된 자료 묶음이 없습니다.');
  return transact(dir, db => {
    const release = db.prepare('SELECT seq FROM releases WHERE version=?').get(version);
    requireValue(release, '등록된 색인 버전이 아닙니다.');
    const rows = db.prepare('SELECT metadata FROM documents WHERE release=?').all(release.seq);
    requireValue(rows.every(r => verifiedOriginal(JSON.parse(r.metadata))), '이전 버전의 원본을 확인할 수 없습니다.');
    activate(db, release.seq);
    return {version, document_count:rows.length};
  });
}

// Remove a release that is not active, together with the identity keys that only it used, so that
// a wrongly registered release leaves the evidence base and its bindings do not catch later imports.
export function discardVersion(dataDir, version) {
  const dir = privateDirectory(dataDir);
  requireValue(existsSync(join(dir, databaseName)), '등록된 자료 묶음이 없습니다.');
  const result = transact(dir, db => {
    // Zero the freed rows too: if the VACUUM below cannot run, only stale fragments are left behind.
    db.exec('PRAGMA secure_delete=ON');
    const release = db.prepare('SELECT seq FROM releases WHERE version=?').get(version);
    requireValue(release, '등록된 색인 버전이 아닙니다.');
    requireValue(!db.prepare('SELECT 1 FROM active WHERE slot=1 AND release=?').get(release.seq),
      '활성 자료 묶음은 삭제할 수 없습니다. 먼저 --activate로 다른 버전을 활성화하세요.');
    const fields = "regulation, release, json_extract(metadata,'$.source_id') AS source, " +
      "json_extract(metadata,'$.title') AS title, json_extract(metadata,'$.document_type') AS document_type";
    const keysOf = row => [isText(row.source) && 'source:' + row.source,
      isText(row.title) && isText(row.document_type) && 'title:' + titleKey(row)].filter(Boolean);
    const dropped = db.prepare(`SELECT ${fields} FROM documents WHERE release=?`).all(release.seq);
    db.prepare('DELETE FROM documents WHERE release=?').run(release.seq);
    // A key that a remaining release still uses for the same regulation stays, attributed to the
    // earliest such release; otherwise discarding an old release would unbind regulations still held.
    const kept = new Map();
    for (const row of db.prepare(`SELECT ${fields} FROM documents ORDER BY release`).all()) {
      for (const key of keysOf(row)) if (!kept.has(key + '\n' + row.regulation)) kept.set(key + '\n' + row.regulation, row.release);
    }
    const move = db.prepare('UPDATE identities SET release=? WHERE key=? AND regulation=? AND release=?');
    // NULL marks keys written before releases were recorded; one that only this release used was introduced by it.
    const remove = db.prepare('DELETE FROM identities WHERE key=? AND regulation=? AND (release=? OR release IS NULL)');
    let identities = 0;
    for (const row of dropped) {
      for (const key of keysOf(row)) {
        const later = kept.get(key + '\n' + row.regulation);
        if (later !== undefined) move.run(later, key, row.regulation, release.seq);
        else identities += Number(remove.run(key, row.regulation, release.seq).changes);
      }
    }
    identities += Number(db.prepare('DELETE FROM identities WHERE release=?').run(release.seq).changes);
    db.prepare('DELETE FROM releases WHERE seq=?').run(release.seq);
    return {version, document_count:dropped.length, identity_count:identities, warnings:[]};
  });
  // Deleting frees pages inside the file and earlier page splits leave copies; only a rebuild removes the text.
  try {
    const db = openWriter(dir);
    try {
      db.exec('VACUUM');
      db.close();
    } catch (error) {
      closeAfterFailure(db, join(dir, databaseName));
      throw error;
    }
  } catch {
    result.warnings.push('자료 묶음은 삭제했지만 저장소 파일을 정리하지 못했습니다. 지운 본문의 일부가 파일 안에 남아 있을 수 있습니다. ' +
      '디스크 여유 공간을 확보하세요. 이후 다른 버전을 --discard할 때 함께 정리됩니다.');
  }
  cachedView = undefined;
  return result;
}

function makeView(version, rows, active) {
  const documents = [], registered = [], passages = [], history = [];
  const editions = new Map();
  const citations = new Map();
  for (const row of rows) {
    const doc = JSON.parse(row.metadata);
    const entries = JSON.parse(row.passages);
    if (row.release === active) {
      registered.push(doc);
      if ((doc.lifecycle ?? 'active') === 'active') {
        documents.push(doc);
        passages.push(...entries);
      }
    }
    const edition = doc.edition_id;
    if (!editions.has(edition)) {
      editions.set(edition, entries);
      history.push(doc);
    }
    for (const p of entries) {
      const key = edition + '/' + p.id;
      if (!citations.has(key)) citations.set(key, {passage:p, entries, document:doc});
    }
  }
  return {
    // documents: the default search set. registered: every document of the active release, whatever its lifecycle.
    version, documents, registered, passages, history,
    findPassage(editionId, passageId) {
      return citations.get(editionId + '/' + passageId)?.passage ?? null;
    },
    passagesForEdition(editionId, passageId) {
      if (passageId !== undefined) return citations.get(editionId + '/' + passageId)?.entries ?? [];
      return editions.get(editionId) ?? [];
    },
    // An old passage ID can belong to a rendition that a corrected index has since replaced.
    passageRendition(editionId, passageId) {
      const found = citations.get(editionId + '/' + passageId);
      return found ? {document:found.document, preferred:found.entries === editions.get(editionId)} : null;
    },
  };
}

export function loadStore(dataDir) {
  return readPrivateStore(privateDirectory(dataDir));
}

function readPrivateStore(dir) {
  const ids = allowedIds(dir);
  const file = join(dir, databaseName);
  if (!ids.length || !existsSync(file)) return makeView(null, [], null);
  try {
    return readView(dir, file, ids);
  } catch (error) {
    // SQLITE_READONLY_ROLLBACK (776, primary code 8): an import died inside its transaction and
    // left a hot journal. Roll it back once with a read-write handle, then read again.
    if ((error?.errcode & 0xff) !== 8 || !existsSync(file + '-journal')) throw error;
    rollBackJournal(file);
    return readView(dir, file, ids);
  }
}

function readView(dir, file, ids) {
  const stat = lstatSync(file);
  requireValue(stat.isFile(), '저장소 파일이 올바르지 않습니다.');
  const db = new DatabaseSync(file, {readOnly:true});
  try {
    db.exec('PRAGMA busy_timeout=10000; PRAGMA temp_store=MEMORY; BEGIN');
    const active = db.prepare('SELECT seq,version FROM releases JOIN active ON seq=active.release WHERE slot=1').get();
    if (!active) return makeView(null, [], null);
    const newest = db.prepare('SELECT MAX(seq) AS seq FROM releases').get().seq;
    const key = JSON.stringify([dir, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs, active.seq, newest, ids]);
    if (cachedView?.key === key) return cachedView.view;
    // Only regulations held in the active release are served, so a regulation dropped by a full
    // replacement is not answerable through its old editions. An update copies every unchanged
    // document into the new release; a row identical to the same regulation's row in the next
    // release that holds it adds nothing and is left unread.
    // Plain ? placeholders: Node 22.13 cannot bind numbered ones (?1, ?2) by position.
    const rows = db.prepare(`SELECT d.release, d.regulation, d.metadata, d.passages FROM documents d
      WHERE d.regulation IN (SELECT value FROM json_each(?))
        AND d.regulation IN (SELECT regulation FROM documents WHERE release=?)
        AND (d.release=? OR NOT EXISTS (SELECT 1 FROM documents n WHERE n.regulation=d.regulation
          AND n.release=(SELECT MIN(release) FROM documents WHERE regulation=d.regulation AND release>d.release)
          AND n.metadata=d.metadata AND n.passages=d.passages))`).all(JSON.stringify(ids), active.seq, active.seq);
    // Prefer the active rendition before archived renditions of the same original bytes.
    rows.sort((a, b) => (b.release === active.seq) - (a.release === active.seq) || b.release - a.release ||
      (a.regulation < b.regulation ? -1 : 1));
    const view = makeView(active.version, rows, active.seq);
    cachedView = {key,view};
    return view;
  } finally {
    db.close();
  }
}
