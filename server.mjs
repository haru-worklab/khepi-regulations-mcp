import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { relatedPassages, searchRegulations } from './search.mjs';

const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const id = z.string().min(1).max(300);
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
  const server = new McpServer({ name: 'khepi-regulations', version: '0.2.0' }, {
    instructions: '한국건강증진개발원 원내규정의 보유 판본 검색. 조문·표·서식과 판본을 함께 인용하세요. 시행일과 현행 여부를 구분하고, 근거 부족·미검수 표·적용 범위 불명일 때는 판단을 유보하세요. 개인정보를 입력하지 마세요.',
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

  tool('list_regulations', '원내규정 목록', '열람할 수 있는 보유 판본과 날짜, 확인 상태를 조회합니다.', {
    title: z.string().trim().min(1).max(200).optional(),
    document_type: z.enum(['규정', '규칙', '지침']).optional(),
  }, (store, { title, document_type }) => ({
    status: 'ok', version: store.version,
    documents: store.documents.filter(d =>
      (!document_type || d.document_type === document_type) &&
      (!title || [d.title, ...(d.aliases ?? [])].some(t => normalize(t).includes(normalize(title))))
    ).map(metadata),
  }));
  tool('search_regulations', '기관 규정 검색', '질문에 해당하는 원문 근거를 찾습니다. 기준일과 예산 사업구분을 지정할 수 있습니다.', {
    query: z.string().trim().min(2).max(500), regulation_id: id.optional(),
    as_of: z.iso.date().optional(), budget_scope: z.enum(['기관공통', 'R&D', '정책연구']).optional(),
    limit: z.number().int().min(1).max(10).optional(),
  }, (store, args) => ({ ...searchRegulations(store, args), version: store.version }));

  tool('get_regulation_passage', '규정 근거와 원문 열기', '해당 판본의 조문·표 행·서식과 원본 열람 링크를 반환합니다.', {
    edition_id: id, passage_id: id,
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
  tool('get_regulation_history', '규정 판본 이력', '보유 판본별 수신·개정·시행 근거를 확인합니다.', {
    regulation_id: id,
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
