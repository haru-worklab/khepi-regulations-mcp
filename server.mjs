import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { relatedPassages, searchRegulations } from './search.mjs';
import pkg from './package.json' with { type: 'json' };

const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const id = z.string().min(1).max(300);
const editionId = id.describe('판본 ID. 검색 결과나 목록의 edition_id를 그대로 넣습니다.');
const regulationId = id.describe('규정 ID. list_regulations 결과의 regulation_id를 그대로 넣습니다.');
const unavailable = () => ({ status: 'not_found', message: '열람 가능한 등록 근거를 찾지 못했습니다.' });
const normalize = value => value.normalize('NFKC').replace(/\s+/g, '').toLowerCase();
const inactiveStatus = 'active가 아닌 값은 등록부가 현행이 아니라고 표시한 규정이라는 뜻입니다(값은 등록부 표기 그대로).';
// Tables repeat on later pages of a long passage only when their JSON is at most this long.
const smallTables = 4000;

// stderr is the log channel of a stdio server. It gets the tool name and the cause, never a question or regulation text.
export const log = text => console.error('[khepi-regulations] ' + text);

/** One log line for a caught error. Paths and system causes may appear, text that came from data may not. */
export function cause(error) {
  if (!(error instanceof Error)) return '원인을 알 수 없는 오류';
  const code = typeof error.code === 'string' ? error.code : '';
  // Messages written in store.mjs, file-system errors and SQLite errors describe the cause without quoting data.
  if (error.constructor === Error && (!code || error.syscall || code.startsWith('ERR_SQLITE'))) {
    const text = error.message.split('\n')[0].slice(0, 300);
    return code && !text.includes(code) ? code + ': ' + text : text;
  }
  // Other messages can quote their input (a JSON.parse error shows the stored text): log where, not what.
  const at = error.stack?.split('\n').find(line => /^\s+at .*[\\/]/u.test(line))?.trim();
  return [error.name, code, at].filter(Boolean).join(' ');
}

// The tool result gets a coarse reason only; folder paths stay in the server log.
function failure(error, reading) {
  const code = String(error?.code ?? '');
  const text = error instanceof Error && error.constructor === Error ? error.message : '';
  const reason = !reading ? '요청을 처리하는 중 서버 내부 오류가 났습니다.'
    // A helper program that cannot be started also reports ENOENT; that is not a missing folder.
    : (code === 'ENOENT' || code === 'ENOTDIR') && !String(error.syscall ?? '').startsWith('spawn') ? '데이터 폴더를 찾을 수 없습니다.'
    : code === 'EACCES' || code === 'EPERM' ? '데이터 폴더나 그 안의 파일을 읽을 권한이 없습니다.'
    : /데이터 (?:폴더|디렉터리)/u.test(text)
      ? (process.platform === 'win32' ? '데이터 폴더가 없거나 접근 권한 검사를 통과하지 못했습니다.' : '데이터 폴더가 현재 사용자만 접근할 수 있는 상태가 아닙니다.')
    : code.startsWith('ERR_SQLITE') || /저장소 파일/u.test(text) ? '색인 파일을 읽을 수 없습니다.' : '';
  return { status: 'store_unavailable', message: (reason && reason + ' ') + '로컬 규정 색인과 접근 설정을 확인하세요. ' +
    '설정을 고치기 전에는 다시 호출해도 같으니 사용자에게 알리세요. 자세한 원인은 이 서버의 오류 기록(stderr)에 남습니다.' };
}

function metadata(doc) {
  return {
    regulation_id: doc.id, edition_id: doc.edition_id, title: doc.title,
    document_type: doc.document_type, number: doc.number ?? null,
    received_on: doc.received_on ?? null, amended_on: doc.amended_on ?? null,
    amended_on_basis: doc.amended_on_basis ?? null, effective_on: doc.effective_on ?? null,
    effective_on_basis: doc.effective_on_basis ?? null, budget_year: doc.budget_year ?? null,
    review_status: doc.review_status ?? null, publication_note: doc.publication_note ?? null,
    sha256: doc.sha256, current_applicability: 'unverified',
    registry_status: doc.lifecycle ?? 'active', repealed_on: doc.repealed_on ?? null,
    repeal_basis: doc.repeal_basis ?? null, supersedes_sha256: doc.supersedes_sha256 ?? null,
    supersedes_basis: doc.supersedes_basis ?? null,
  };
}

function reference(p) {
  return {
    regulation_id: p.document_id, edition_id: p.edition_id, passage_id: p.id,
    heading: p.heading, section_type: p.section_type, locator: p.source_locator || p.heading,
    requires_original_review: p.requires_original_review,
  };
}

// Offsets count code points, so a page never splits a surrogate pair. A cut moves back to a line break
// or a space near the end of the page: an amount split across two pages is easy to misread.
function pageOf(text, offset, size) {
  const points = Array.from(text);
  let end = Math.min(points.length, offset + size);
  if (end < points.length) {
    const floor = end - Math.min(200, size >> 2);
    let at = points.lastIndexOf('\n', end - 1);
    if (at < floor) for (at = end - 1; at >= floor && !/\s/u.test(points[at]); at--);
    if (at >= floor) end = at + 1;
  }
  const more = end < points.length;
  return { text: points.slice(offset, end).join(''), offset, total_chars: points.length, truncated: more, next_offset: more ? end : null };
}

export function createRegulationServer(readStore, reader) {
  const server = new McpServer({ name: 'khepi-regulations', version: pkg.version }, {
    instructions: '한국건강증진개발원 원내규정의 보유 판본 검색. 조문·표·서식과 판본을 함께 인용하세요. 시행일과 현행 여부를 구분하고, 근거 부족·미검수 표·적용 범위 불명일 때는 판단을 유보하세요. 개인정보를 입력하지 마세요. ' +
      '사용 순서: search_regulations로 근거를 찾고, 결과의 edition_id와 passage_id로 get_regulation_passage를 호출해 본문 전체와 연결 서식을 확인한 뒤 답하세요. 검색 결과의 quote는 일부 발췌이므로 quote만으로 금액·기한·결재권자를 단정하지 마세요. ' +
      '본문 응답의 truncated가 true이면 next_offset으로 이어서 끝까지 읽으세요. ' +
      'status가 needs_clarification이면 message가 요구하는 조건(규정명, 예산 범위와 연도, 전결 업무, 기준일)을 사용자에게 물어 다시 검색하세요. ' +
      'repealed_on이 있거나 registry_status가 active가 아닌 규정은 현행 근거로 단정하지 말고 그 사실을 함께 알리세요. ' +
      'status가 store_unavailable이면 서버를 실행한 기기의 자료 설정 문제이니 답을 지어내지 말고 사용자에게 알리세요. 보건소 모바일 헬스케어 사업지침은 이 서버에 없습니다.',
  });
  function tool(name, title, description, shape, execute) {
    server.registerTool(name, { title, description, inputSchema: z.strictObject(shape), annotations }, async args => {
      let reading = true;
      try {
        const store = await readStore();
        reading = false;
        const result = await execute(store, args);
        return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
      } catch (error) {
        log(name + (reading ? ' 자료 읽기 실패: ' : ' 처리 실패: ') + cause(error));
        const result = failure(error, reading);
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
      }
    });
  }

  tool('list_regulations', '원내규정 목록', '열람할 수 있는 등록 규정의 보유 판본과 날짜, 확인 상태를 조회합니다. 규정명이 정확하지 않거나 regulation_id가 필요할 때 먼저 호출합니다. 목록에 없는 규정은 이 사용자의 열람 범위 밖이거나 등록되지 않은 자료입니다. ' +
    'registry_status 읽는 법: active=기본 검색 대상. ' + inactiveStatus + ' 그런 규정은 기본 검색에 나오지 않으므로, 내용이 필요하면 search_regulations에 그 규정이 시행 중이던 날짜를 as_of로 지정해 찾거나 get_regulation_history로 판본을 확인하고, 현행 근거로 쓰지 않습니다. ' +
    'current_applicability가 unverified이면 현행 여부를 확인하지 못한 판본이라는 뜻이고, repealed_on이 있으면 폐지 기록이 있는 규정입니다. ' +
    'total은 조건에 맞는 전체 건수입니다. 한 번에 limit건까지 반환하며, next_offset이 null이 아니면 그 값을 offset에 넣어 이어서 조회합니다.', {
    title: z.string().trim().min(1).max(200).optional().describe('규정명의 일부. 띄어쓰기와 대소문자는 구분하지 않습니다. 예: 연구관리, 위임전결'),
    document_type: z.enum(['규정', '규칙', '지침']).optional().describe('문서 종류로 좁힐 때 지정합니다. 생략하면 전체'),
    limit: z.number().int().min(1).max(500).optional().describe('한 번에 받을 건수. 기본 200, 최대 500'),
    offset: z.number().int().min(0).optional().describe('건너뛸 건수. 기본 0. 앞 응답의 next_offset을 그대로 넣습니다.'),
  }, (store, { title, document_type, limit = 200, offset = 0 }) => {
    const found = store.registered.filter(d =>
      (!document_type || d.document_type === document_type) &&
      (!title || [d.title, ...(d.aliases ?? [])].some(t => normalize(t).includes(normalize(title)))));
    const documents = found.slice(offset, offset + limit).map(metadata);
    const next = offset + documents.length;
    return { status: 'ok', version: store.version, total: found.length, next_offset: next < found.length ? next : null, documents };
  });
  tool('search_regulations', '기관 규정 검색', '질문에 해당하는 조문·전결표 행·서식을 찾아 규정명, 판본, 근거 ID와 짧은 발췌(quote)를 반환합니다. 본문 전체는 get_regulation_passage로 조회합니다. ' +
    'status 읽는 법: ok=근거를 찾음. needs_clarification=조건이 부족하거나 후보를 하나로 정할 수 없음(message가 요구하는 내용을 보완해 다시 검색. 후보 results가 함께 올 수 있으나 확정된 답이 아님). ' +
    'date_unverified=근거는 찾았지만 해당 시점의 효력은 확인하지 못함(results는 사용하되 효력 판단은 유보). 기준일·구판·현행 여부를 물었을 때, 그리고 결과에 폐지 기록(repealed_on)이 있는 규정이 들어 있을 때 이 상태이며, get_regulation_history로 판본 이력을 확인합니다. ' +
    'out_of_scope=사업지침이나 미보유 예산연도 등 자료 범위 밖. no_evidence=열람 가능한 자료에 근거 없음. not_found=지정한 규정 ID가 없거나 기본 검색 대상이 아님. ' +
    '결과 항목의 repealed_on은 폐지일(없으면 null), registry_status는 등록 상태입니다. registry_status가 ' + inactiveStatus + ' ' +
    'message 끝에 검색 방식이나 제외한 근거에 대한 안내가 붙으면 답변에 반영합니다. 결과의 requires_original_review가 true이면 표·단위·각주를 한글 원문에서 대조해야 합니다. 결과는 판단이 아닌 원문 근거입니다.', {
    query: z.string().trim().min(2).max(500).describe('한국어 질문(2~500자). 한 번에 한 가지 업무만 적습니다. 아는 규정명은 질문에 함께 적으면 그 규정 안에서 찾습니다(규정명을 둘 이상 적으면 needs_clarification). 전결권자 질문은 상위·하위 업무와 금액 등 조건을 함께 적습니다. "제22조", "서식 제8호"처럼 번호로 찾을 때는 규정명을 함께 적거나 regulation_id를 지정합니다. "제10조와 제11조"처럼 번호를 여러 개 적으면 적은 순서대로 모두 찾고, 찾지 못한 번호는 message에 적어 줍니다.'),
    regulation_id: regulationId.optional().describe('한 규정 안에서만 찾을 때 지정합니다. list_regulations 결과의 regulation_id를 그대로 넣습니다. 생략하면 열람 가능한 전체에서 찾습니다. registry_status가 active가 아닌 규정은 as_of를 함께 지정해야 찾으며, 없으면 not_found입니다.'),
    as_of: z.iso.date().optional().describe('효력을 확인하려는 기준일(YYYY-MM-DD). 과거 특정 시점의 규정을 물을 때만 지정하고 일반 검색에서는 생략합니다. 지정하면 과거 판본까지 살피고, 근거를 찾아도 그 시점의 효력까지는 확인하지 못하므로 date_unverified로 응답합니다. 생략해도 질문에 날짜가 있으면(2024-03-01, 2024년 3월 1일, 2024.3.1, 2024/3/1) 그 날짜를 기준일로 씁니다. 질문에 서로 다른 날짜가 둘 이상이면 needs_clarification으로 하나를 되묻습니다. 이 값을 지정하면 질문 속 날짜보다 우선합니다.'),
    budget_scope: z.enum(['기관공통', 'R&D', '정책연구']).optional().describe('예산편성 및 집행지침 질문에만 지정하는 사업 구분. 예산지침에 근거가 있는 질문(회의비, 업무추진비, 강사료, 자문료 등)은 이 값이나 질문 속 구분이 없으면 needs_clarification으로 응답하므로, 사용자가 밝히지 않았으면 먼저 물어봅니다. 예산지침이 여러 연도분 등록되어 있는데 질문에 예산연도가 없을 때도 needs_clarification으로 연도를 되묻습니다(보유 연도는 message에 있음). 지정한 범위의 예산지침에서 근거를 찾지 못하면 needs_clarification과 함께 다른 규정에서 찾은 후보를 results로 돌려주므로, 예산 질문이 아니면 이 값을 빼고 다시 검색합니다. 예산지침이 아닌 규정을 지정한 채 이 값을 넣으면 후보 없이 needs_clarification입니다.'),
    limit: z.number().int().min(1).max(10).optional().describe('결과 수. 기본 5, 최대 10'),
  }, (store, args) => ({ ...searchRegulations(store, args), version: store.version }));

  tool('get_regulation_passage', '규정 근거와 원문 열기', '검색 결과 한 건의 본문(text), 검수된 표의 행·열(tables), 같은 판본에서 연결된 조문·서식(related), 한글 원본 내려받기 링크(original_url)를 반환합니다. 답변 전에 호출해 발췌가 아닌 본문으로 확인합니다. ' +
    '긴 본문은 나누어 줍니다. total_chars는 본문 전체 글자 수이고, truncated가 true이면 뒤에 본문이 더 있습니다. 그때는 next_offset 값을 offset에 넣어 다시 호출하고, next_offset이 null이 될 때까지 읽은 뒤에 금액·기한·결재권자를 답합니다. 글자 수는 유니코드 문자 단위이며, 구간은 되도록 줄바꿈이나 공백에서 끊습니다. ' +
    'tables는 첫 구간(offset 0)에서 모두 반환합니다. 이어지는 구간에서는 표 전체가 작을 때(JSON ' + smallTables + '자 이하)만 다시 싣고, 그렇지 않으면 tables는 빈 배열, tables_omitted는 true이므로 첫 구간의 표를 씁니다. table_count는 이 근거에 딸린 표의 수입니다. ' +
    'superseded_rendition이 true이면 같은 원문을 다시 색인하면서 교체된 이전 색인의 문구입니다. 본문과 검수 상태가 지금 색인과 다를 수 있으니 답변 근거로 쓰지 말고 search_regulations로 다시 검색해 현재 문구를 확인합니다. ' +
    'registry_status가 ' + inactiveStatus + ' repealed_on이 있으면 폐지 기록이 있는 규정입니다. ' +
    'original_url은 이 서버가 실행 중인 기기에서 해당 세션 동안만 열리는 로컬 링크이므로 답변에는 규정명과 조문·서식 번호를 함께 적습니다. original_status가 unavailable이면 원본 파일이나 열람 권한을 확인할 수 없는 상태입니다. review_note가 있으면 표·단위·각주를 원문에서 대조합니다. ' +
    'status가 not_found이면 ID가 맞지 않거나 열람할 수 없는 근거이니 다시 검색합니다.', {
    edition_id: editionId, passage_id: id.describe('근거 ID. 검색 결과의 passage_id 또는 related 항목의 passage_id를 그대로 넣습니다.'),
    offset: z.number().int().min(0).optional().describe('본문에서 건너뛸 글자 수. 기본 0. 앞 응답의 next_offset을 그대로 넣습니다.'),
    max_chars: z.number().int().min(1).max(50000).optional().describe('한 번에 받을 본문 글자 수. 기본 20000, 최대 50000'),
  }, (store, { edition_id, passage_id, offset = 0, max_chars = 20000 }) => {
    // An old passage ID can belong to a rendition that a corrected index replaced; describe it with its own document.
    const rendition = store.passageRendition(edition_id, passage_id);
    const passage = rendition && store.findPassage(edition_id, passage_id);
    const document = rendition?.document;
    if (!passage || passage.document_id !== document.id) return unavailable();
    const links = relatedPassages(store.passagesForEdition(edition_id, passage_id), passage, document);
    // The download handler serves the edition as history lists it, so the link is made from that entry.
    const url = reader.linkFor(store.history.find(d => d.edition_id === edition_id));
    const tables = passage.tables ?? [];
    const withTables = offset === 0 || JSON.stringify(tables).length <= smallTables;
    return {
      status: 'ok', ...metadata(document), ...reference(passage), ...pageOf(passage.text, offset, max_chars),
      article: passage.article ?? null, budget_scope: passage.budget_scope ?? null,
      authority_roles: passage.authority_roles ?? [], parent_task: passage.parent_task ?? null,
      tables: withTables ? tables : [], table_count: tables.length, tables_omitted: !withTables,
      related: links.map(reference), original_url: url,
      original_status: url ? 'verified' : 'unavailable',
      review_note: passage.requires_original_review ? '표·단위·각주 등은 한글 원문에서 확인하세요.' : null,
      superseded_rendition: !rendition.preferred,
      superseded_note: rendition.preferred ? null
        : '같은 원문을 다시 색인하면서 교체된 이전 색인의 문구입니다. 답변 근거로 쓰지 말고 search_regulations로 다시 검색해 현재 문구를 확인하세요.',
    };
  });
  tool('get_regulation_history', '규정 판본 이력', '한 규정의 보유 판본별 수신일·개정일·시행일과 그 근거, 대체·폐지 기록을 최근 수신 순으로 반환합니다. 현행 여부나 개정 전후를 물을 때, 검색이 date_unverified로 응답했을 때 호출합니다. ' +
    '최상위 registry_status는 이 규정의 지금 등록 상태입니다(active=기본 검색 대상). ' + inactiveStatus + ' editions 각 항목의 registry_status는 그 판본을 색인할 때의 표기입니다. ' +
    'registered_edition_id는 현재 색인에 등록된 판본이고, active_edition_id는 그 판본이 기본 검색 대상일 때만 같은 값이며 아니면 null입니다. 둘 다 현행 효력을 보증하지 않습니다.', {
    regulation_id: regulationId,
  }, (store, args) => {
    const editions = store.history.filter(d => d.id === args.regulation_id);
    if (!editions.length) return unavailable();
    const registered = store.registered.find(d => d.id === args.regulation_id);
    return {
      status: 'ok', regulation_id: args.regulation_id,
      editions: editions.map(metadata).sort((a, b) => (b.received_on || '').localeCompare(a.received_on || '')),
      active_edition_id: store.documents.find(d => d.id === args.regulation_id)?.edition_id ?? null,
      registered_edition_id: registered?.edition_id ?? null,
      registry_status: registered ? registered.lifecycle ?? 'active' : null,
      message: '보유 판본 이력입니다. 현행 효력과 대체·폐지 여부는 규정 담당 부서의 최신 목록 및 부칙 대조가 필요합니다.',
    };
  });
  return server;
}
