import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync,
} from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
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
  return realpathSync(dir);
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
      const hash = digest(readFileSync(child));
      const list = files.get(hash) ?? [];
      list.push(child);
      files.set(hash, list);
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
    requireValue(doc?.corpus_id === corpusId && isText(doc.id) && isText(doc.title) &&
      ['규정', '규칙', '지침'].includes(doc.document_type) && isText(doc.original_name) &&
      basename(doc.original_name) === doc.original_name && hexDigest.test(doc.sha256) &&
      ['hwp','hwpx'].includes(doc.original_format) && optionalTexts(doc.aliases) &&
      [doc.amended_on, doc.received_on, doc.effective_on, doc.final_confirmed_on, doc.repealed_on].every(validDate) &&
      (!doc.repealed_on || isText(doc.repeal_basis)) &&
      (doc.supersedes_sha256 == null || (hexDigest.test(doc.supersedes_sha256) && isText(doc.supersedes_basis))),
    '원문 등록 정보가 올바르지 않습니다.');
    requireValue(!groups.has(doc.id), '중복된 원문 식별자가 있습니다.');
    const candidates = files.get(doc.sha256) ?? [];
    const file = candidates.find(p => basename(p).normalize('NFC') === doc.original_name.normalize('NFC')) ??
      (candidates.length === 1 ? candidates[0] : null);
    requireValue(file, '규정 원본을 해시로 확인할 수 없습니다.');
    groups.set(doc.id, {doc, file, passages: []});
  }
  const ids = new Set();
  for (const p of data.passages) {
    requireValue(p?.corpus_id === corpusId && isText(p.id) && isText(p.heading) && isText(p.section_type) &&
      isText(p.text) && typeof p.requires_original_review === 'boolean' && groups.has(p.document_id) &&
      (p.article == null || typeof p.article === 'string') && optionalTexts(p.authority_roles) &&
      (p.tables === undefined || (Array.isArray(p.tables) && p.tables.every(validTable))),
    '조문 정보 또는 원문 참조가 올바르지 않습니다.');
    requireValue(!ids.has(p.id), '중복된 근거 식별자가 있습니다.');
    ids.add(p.id);
    groups.get(p.document_id).passages.push(p);
  }
  requireValue([...groups.values()].every(g => g.passages.length > 0), '검색 항목이 없는 문서가 있습니다.');
  return groups;
}

function openWriter(dir) {
  const path = join(dir, databaseName);
  if (existsSync(path)) requireValue(lstatSync(path).isFile(), '저장소 파일이 올바르지 않습니다.');
  const db = new DatabaseSync(path);
  try {
    chmodSync(path, 0o600);
    db.exec(`
      PRAGMA busy_timeout=10000;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS releases (
        seq INTEGER PRIMARY KEY, version TEXT UNIQUE NOT NULL, fingerprint TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS documents (
        release INTEGER NOT NULL REFERENCES releases(seq), regulation TEXT NOT NULL,
        metadata TEXT NOT NULL, passages TEXT NOT NULL, PRIMARY KEY (release, regulation)
      );
      CREATE TABLE IF NOT EXISTS identities (key TEXT PRIMARY KEY, regulation TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS active (slot INTEGER PRIMARY KEY CHECK(slot=1), release INTEGER NOT NULL REFERENCES releases(seq));
    `);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function activate(db, seq) {
  db.prepare('INSERT INTO active VALUES (1,?) ON CONFLICT(slot) DO UPDATE SET release=excluded.release').run(seq);
}

function identityFor(db, doc, alias) {
  const titleKey = [doc.document_type, doc.title.normalize('NFKC').replace(/\s+/g, '').toLowerCase()].join(':');
  const keys = ['source:' + doc.id, 'title:' + titleKey];
  const lookup = db.prepare('SELECT regulation FROM identities WHERE key=?');
  const knownIds = new Set(keys.map(key => lookup.get(key)?.regulation).filter(Boolean));
  if (alias !== undefined) {
    requireValue(typeof alias === 'string' && regulationId.test(alias) &&
      db.prepare('SELECT 1 FROM identities WHERE regulation=?').get(alias), '기존 규정 ID에만 새 이름을 연결할 수 있습니다.');
    knownIds.add(alias);
  }
  requireValue(knownIds.size <= 1, '규정명 또는 이전 식별자의 대응이 충돌합니다.');
  const id = [...knownIds][0] ?? 'reg-' + digest(titleKey).slice(0,24);
  const insert = db.prepare('INSERT OR IGNORE INTO identities VALUES (?,?)');
  for (const key of keys) insert.run(key, id);
  return id;
}

export async function importCorpus({ sourceIndex, originalsRoot, dataDir, aliases = {}, update = false }) {
  const raw = readFileSync(sourceIndex);
  const data = JSON.parse(raw);
  requireValue(update ? isText(data.base_version) && data.base_version !== data.version : !Object.hasOwn(data, 'base_version'),
    '부분 개정은 --update와 적용 대상 base_version, 새로운 version을 함께 지정하세요.');
  const root = realpathSync(originalsRoot);
  const groups = validateSource(data, originalFiles(root));
  requireValue(aliases && typeof aliases === 'object' && !Array.isArray(aliases) &&
    Object.keys(aliases).every(key => groups.has(key)), '이름 대응표의 원본 식별자를 확인하세요.');
  const db = openWriter(privateDirectory(dataDir, true));
  try {
    db.exec('BEGIN IMMEDIATE');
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
      const id = identityFor(db, doc, Object.hasOwn(aliases,doc.id) ? aliases[doc.id] : undefined);
      requireValue(!used.has(id), '한 자료 묶음에 같은 규정이 여러 판본으로 등록되어 있습니다.');
      used.add(id);
      const edition = id + '@' + doc.sha256;
      if (doc.supersedes_sha256) {
        const prior = db.prepare("SELECT 1 FROM documents WHERE regulation=? AND json_extract(metadata,'$.sha256')=?").get(id, doc.supersedes_sha256);
        requireValue(prior && doc.supersedes_sha256 !== doc.sha256, '대체 대상 판본을 같은 규정에서 확인할 수 없습니다.');
      }
      const metadata = {...doc, id, source_id:doc.id, edition_id:edition, original_path:file, original_root:root};
      // The upstream URL is meaningful only to its separately authorized web app.
      delete metadata.original_url;
      const indexed = passages.map(p => ({
        ...p, id:'p-' + digest(JSON.stringify([edition,p])), source_id:p.id, document_id:id, edition_id:edition,
      }));
      save.run(seq, id, JSON.stringify(metadata), JSON.stringify(indexed));
      docs.push({id, title:doc.title, edition_id:edition});
    }
    if (update) {
      const retained = db.prepare('SELECT metadata FROM documents WHERE release=?').all(seq);
      requireValue(retained.every(r => verifiedOriginal(JSON.parse(r.metadata))), '개정 자료 묶음의 원본 대조에 실패했습니다.');
    }
    activate(db, seq);
    db.exec('COMMIT');
    cachedView = undefined;
    return {version:data.version, documents:docs, passage_count:data.passages.length};
  } finally {
    db.close(); // SQLite rolls back an uncommitted transaction.
  }
}

export function activateVersion(dataDir, version) {
  const dir = privateDirectory(dataDir);
  requireValue(existsSync(join(dir, databaseName)), '등록된 자료 묶음이 없습니다.');
  const db = openWriter(dir);
  try {
    db.exec('BEGIN IMMEDIATE');
    const release = db.prepare('SELECT seq FROM releases WHERE version=?').get(version);
    requireValue(release, '등록된 색인 버전이 아닙니다.');
    const rows = db.prepare('SELECT metadata FROM documents WHERE release=?').all(release.seq);
    requireValue(rows.every(r => verifiedOriginal(JSON.parse(r.metadata))), '이전 버전의 원본을 확인할 수 없습니다.');
    activate(db, release.seq);
    db.exec('COMMIT');
    cachedView = undefined;
    return {version, document_count:rows.length};
  } finally {
    db.close();
  }
}

function makeView(version, rows, active) {
  const documents = [], passages = [], history = [];
  const editions = new Map();
  const citations = new Map();
  for (const row of rows) {
    const doc = JSON.parse(row.metadata);
    const entries = JSON.parse(row.passages);
    if (row.release === active && (doc.lifecycle ?? 'active') === 'active') {
      documents.push(doc);
      passages.push(...entries);
    }
    const edition = doc.edition_id;
    if (!editions.has(edition)) {
      editions.set(edition, entries);
      history.push(doc);
    }
    for (const p of entries) {
      const key = edition + '/' + p.id;
      if (!citations.has(key)) citations.set(key, {passage:p, entries});
    }
  }
  return {
    version, documents, passages, history,
    findPassage(editionId, passageId) {
      return citations.get(editionId + '/' + passageId)?.passage ?? null;
    },
    passagesForEdition(editionId, passageId) {
      if (passageId !== undefined) return citations.get(editionId + '/' + passageId)?.entries ?? [];
      return editions.get(editionId) ?? [];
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
  const stat = lstatSync(file);
  requireValue(stat.isFile(), '저장소 파일이 올바르지 않습니다.');
  const db = new DatabaseSync(file, {readOnly:true});
  try {
    db.exec('PRAGMA busy_timeout=10000; BEGIN');
    const active = db.prepare('SELECT seq,version FROM releases JOIN active ON seq=active.release WHERE slot=1').get();
    if (!active) return makeView(null, [], null);
    const newest = db.prepare('SELECT MAX(seq) AS seq FROM releases').get().seq;
    const key = JSON.stringify([dir, stat.ino, stat.mtimeMs, stat.ctimeMs, active.seq, newest, ids]);
    if (cachedView?.key === key) return cachedView.view;
    // Prefer the active rendition before archived renditions of the same original bytes.
    const rows = db.prepare(`SELECT release, metadata, passages FROM documents
      WHERE regulation IN (SELECT value FROM json_each(?))
      ORDER BY (release=?) DESC, release DESC, regulation`).all(JSON.stringify(ids),active.seq);
    const view = makeView(active.version, rows, active.seq);
    cachedView = {key,view};
    return view;
  } finally {
    db.close();
  }
}
