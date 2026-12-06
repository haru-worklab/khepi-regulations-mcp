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

export function createRegulationServer(readStore, reader) {
  const server = new McpServer({ name: 'khepi-regulations', version: pkg.version }, {
    instructions: '한국건강증진개발원 원내규정의 보유 판본 검색. 조문·표·서식과 판본을 함께 인용하세요. 시행일과 현행 여부를 구분하고, 근거 부족·미검수 표·적용 범위 불명일 때는 판단을 유보하세요. 개인정보를 입력하지 마세요. ' +
      '사용 순서: search_regulations로 근거를 찾고, 결과의 edition_id와 passage_id로 get_regulation_passage를 호출해 본문 전체와 연결 서식을 확인한 뒤 답하세요. 검색 결과의 quote는 일부 발췌이므로 quote만으로 금액·기한·결재권자를 단정하지 마세요. ' +
      'status가 needs_clarification이면 message가 요구하는 조건(규정명, 예산 범위, 전결 업무)을 사용자에게 물어 다시 검색하세요. 보건소 모바일 헬스케어 사업지침은 이 서버에 없습니다.',
  });
  function tool(name, title, description, shape, execute) {
    server.registerTool(name, { title, description, inputSchema: z.strictObject(shape), annotations }, async args => {
      try {
        const result = await execute(await readStore(), args);
        return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
      } catch {
        const result = { status: 'store_unavailable', message: '로컬 규정 색인과 접근 설정을 확인하세요.' };
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
      }
    });
  }

  tool('list_regulations', '원내규정 목록', '열람할 수 있는 보유 판본과 날짜, 확인 상태를 조회합니다. 규정명이 정확하지 않거나 regulation_id가 필요할 때 먼저 호출합니다. 목록에 없는 규정은 이 사용자의 열람 범위 밖이거나 등록되지 않은 자료입니다. current_applicability가 unverified이면 현행 여부를 확인하지 못한 판본이라는 뜻입니다.', {
    title: z.string().trim().min(1).max(200).optional().describe('규정명의 일부. 띄어쓰기와 대소문자는 구분하지 않습니다. 예: 연구관리, 위임전결'),
    document_type: z.enum(['규정', '규칙', '지침']).optional().describe('문서 종류로 좁힐 때 지정합니다. 생략하면 전체'),
  }, (store, { title, document_type }) => ({
    status: 'ok', version: store.version,
    documents: store.documents.filter(d =>
      (!document_type || d.document_type === document_type) &&
      (!title || [d.title, ...(d.aliases ?? [])].some(t => normalize(t).includes(normalize(title))))
    ).map(metadata),
  }));
  tool('search_regulations', '기관 규정 검색', '질문에 해당하는 조문·전결표 행·서식을 찾아 규정명, 판본, 근거 ID와 짧은 발췌(quote)를 반환합니다. 본문 전체는 get_regulation_passage로 조회합니다. ' +
    'status 읽는 법: ok=근거를 찾음. needs_clarification=조건이 부족함(message가 요구하는 내용을 보완해 다시 검색, 후보 results가 함께 올 수 있음). date_unverified=근거는 찾았지만 해당 시점의 효력은 확인하지 못함(results는 사용하되 효력 판단은 유보). out_of_scope=사업지침이나 미보유 예산연도 등 자료 범위 밖. no_evidence=열람 가능한 자료에 근거 없음. not_found=지정한 규정 ID가 없음. ' +
    '결과의 requires_original_review가 true이면 표·단위·각주를 한글 원문에서 대조해야 합니다. 결과는 판단이 아닌 원문 근거입니다.', {
    query: z.string().trim().min(2).max(500).describe('한국어 질문(2~500자). 한 번에 한 가지 업무만 적습니다. 아는 규정명은 질문에 함께 적으면 그 규정 안에서 찾습니다(규정명을 둘 이상 적으면 needs_clarification). 전결권자 질문은 상위·하위 업무와 금액 등 조건을 함께 적습니다. "제22조", "서식 제8호"처럼 번호로 찾을 때는 규정명을 함께 적거나 regulation_id를 지정합니다.'),
    regulation_id: regulationId.optional().describe('한 규정 안에서만 찾을 때 지정합니다. list_regulations 결과의 regulation_id를 그대로 넣습니다. 생략하면 열람 가능한 전체에서 찾습니다.'),
    as_of: z.iso.date().optional().describe('효력을 확인하려는 기준일(YYYY-MM-DD). 과거 특정 시점의 규정을 물을 때만 지정합니다. 지정하면 과거 판본까지 살피고, 시행일이 확인되지 않은 판본이 있으면 date_unverified로 응답합니다. 일반 검색에서는 생략합니다. 생략해도 질문에 YYYY-MM-DD 날짜가 있으면 그 날짜를 기준일로 씁니다.'),
    budget_scope: z.enum(['기관공통', 'R&D', '정책연구']).optional().describe('예산편성 및 집행지침 질문에만 지정하는 사업 구분. 예산 질문(회의비, 업무추진비, 강사료, 자문료 등)은 이 값이나 질문 속 구분이 없으면 needs_clarification으로 응답하므로, 사용자가 밝히지 않았으면 먼저 물어봅니다. 예산 외 질문에 지정하면 needs_clarification입니다.'),
    limit: z.number().int().min(1).max(10).optional().describe('결과 수. 기본 5, 최대 10'),
  }, (store, args) => ({ ...searchRegulations(store, args), version: store.version }));

  tool('get_regulation_passage', '규정 근거와 원문 열기', '검색 결과 한 건의 본문 전체(text), 검수된 표의 행·열(tables), 같은 판본에서 연결된 조문·서식(related), 한글 원본 내려받기 링크(original_url)를 반환합니다. 답변 전에 호출해 발췌가 아닌 본문으로 확인합니다. original_url은 이 서버가 실행 중인 기기에서 해당 세션 동안만 열리는 로컬 링크이므로 답변에는 규정명과 조문·서식 번호를 함께 적습니다. original_status가 unavailable이면 원본 파일이나 열람 권한을 확인할 수 없는 상태입니다. review_note가 있으면 표·단위·각주를 원문에서 대조합니다.', {
    edition_id: editionId, passage_id: id.describe('근거 ID. 검색 결과의 passage_id 또는 related 항목의 passage_id를 그대로 넣습니다.'),
  }, (store, args) => {
    const document = store.history.find(d => d.edition_id === args.edition_id);
    const passage = document && store.findPassage(args.edition_id, args.passage_id);
    if (!passage || passage.document_id !== document.id) return unavailable();
    const links = relatedPassages(store.passagesForEdition(args.edition_id, args.passage_id), passage, document);
    const url = reader.linkFor(document);
    return {
      status: 'ok', ...metadata(document), ...reference(passage), text: passage.text,
      article: passage.article ?? null, budget_scope: passage.budget_scope ?? null,
      authority_roles: passage.authority_roles ?? [], parent_task: passage.parent_task ?? null,
      tables: passage.tables ?? [], related: links.map(reference), original_url: url,
      original_status: url ? 'verified' : 'unavailable',
      review_note: passage.requires_original_review ? '표·단위·각주 등은 한글 원문에서 확인하세요.' : null,
    };
  });
  tool('get_regulation_history', '규정 판본 이력', '한 규정의 보유 판본별 수신일·개정일·시행일과 그 근거, 대체·폐지 기록을 최근 수신 순으로 반환합니다. 현행 여부나 개정 전후를 물을 때, 검색이 date_unverified로 응답했을 때 호출합니다. active_edition_id는 현재 색인에 등록된 판본이며 현행 효력을 보증하지 않습니다.', {
    regulation_id: regulationId,
  }, (store, args) => {
    const editions = store.history.filter(d => d.id === args.regulation_id);
    if (!editions.length) return unavailable();
    return {
      status: 'ok', regulation_id: args.regulation_id,
      editions: editions.map(metadata).sort((a, b) => (b.received_on || '').localeCompare(a.received_on || '')),
      active_edition_id: store.documents.find(d => d.id === args.regulation_id)?.edition_id ?? null,
      message: '보유 판본 이력입니다. 현행 효력과 대체·폐지 여부는 규정 담당 부서의 최신 목록 및 부칙 대조가 필요합니다.',
    };
  });
  return server;
}
