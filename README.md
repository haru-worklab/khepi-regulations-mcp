# 한국건강증진개발원 기관 규정 검색 MCP

기관 규정, 규칙, 지침에서 조문과 표·서식을 찾는 1인용 로컬 MCP 서버다. 서버 이름은 `khepi-regulations`이다. 자료는 비공개 SQLite에 등록하고, 원본은 담당자 기기에 보관된 한글 파일을 읽는다. 초기 자료를 등록한 뒤에는 이 프로젝트와 비공개 데이터 폴더, 해당 원본만 있으면 실행할 수 있다.

## 이 Mac에서 바로 검색

다음 명령은 외부 AI를 호출하지 않고 로컬 MCP 클라이언트로 검색한다. 터미널에서 결과 번호를 선택하면 조문 전체, 함께 볼 근거와 원본 내려받기 링크가 표시된다. 링크는 검색 세션을 열어 두고 사용한다.

```sh
cd '/Users/haru/Projects/업무자료_개발도구/khepi-regulations-mcp'
/Users/haru/.nvm/versions/node/v24.18.0/bin/node query.mjs '내부연구의 연구책임자를 바꾸려면 어느 서식을 써야 하나요?'
```

초기 자료는 2026-10-01 수신분 61건이다. 이 Mac의 기본 열람 목록은 **연구관리규정, 위임전결규정, 2025년 예산편성 및 집행지침**이다. 예산은 질문에 `기관공통`, `R&D`, `정책연구` 중 하나를 지정하면 해당 범위와 공통 절차를 찾는다.

## MCP 클라이언트에서 연결

승인된 클라이언트의 로컬 stdio 서버 설정에 아래 값을 넣는다. 클라이언트가 외부 모델을 사용하면 도구의 인용문도 해당 모델로 전달될 수 있다. 내부자료 처리 범위에 맞는 호스트를 선택한다.

```json
{
  "mcpServers": {
    "khepi-regulations": {
      "command": "/Users/haru/.nvm/versions/node/v24.18.0/bin/node",
      "args": ["/Users/haru/Projects/업무자료_개발도구/khepi-regulations-mcp/start.mjs"]
    }
  }
}
```

다른 기기에서는 Node 22.13 이상을 설치하고 프로젝트에서 `npm ci`를 실행한다. 예시의 두 절대경로를 해당 기기의 경로로 바꾼다. macOS 기본 데이터 위치는 `~/Library/Application Support/khepi-regulations-mcp`이다. 다른 위치는 `KHEPI_REGULATIONS_DATA` 환경변수에 절대경로로 지정한다.

| 도구 | 입력 | 확인할 수 있는 결과 |
|---|---|---|
| `list_regulations` | 선택 항목 `title`, `document_type` | 허용된 규정 목록, 규정 ID, 판본 ID, 수신일·개정일·시행일과 근거 |
| `search_regulations` | 필수 `query`. 선택 항목 `regulation_id`, `as_of`(YYYY-MM-DD), `budget_scope`, `limit`(기본 5, 최대 10) | 판본과 근거 ID, 짧은 원문 인용, 원본 대조 필요 여부 |
| `get_regulation_passage` | `edition_id`, `passage_id` | 해당 판본의 본문, 원본 표 좌표·병합 범위, 연결된 조문·서식, 다운로드 링크 |
| `get_regulation_history` | `regulation_id` | 보유 판본, 활성 색인에 등록한 판본, 확인된 시행 및 대체·폐지 근거 |

검색 결과의 `needs_clarification`은 전결 업무나 예산 사업 등 추가 조건이 필요한 경우다. `date_unverified`는 보유 판본의 내용은 찾아도 질문한 날짜의 효력까지 확인하기 어려운 경우다. `requires_original_review`인 항목의 금액·결재권자는 원본 표의 단위·열 제목과 예외를 확인한다. `out_of_scope`는 사업지침이나 미보유 예산연도처럼 자료 범위가 다른 경우, `no_evidence`는 허용된 수록 자료에서 근거를 찾지 못한 경우다.

## 비공개 자료 등록과 개정

자료를 관리하는 로컬 계정에서 실행한다. 초기 등록은 검수한 전체 색인 JSON과 원본 폴더가 필요하다. 아래 예시는 이 Mac의 초기 자료 경로다. 명령은 색인을 검사하고 원문 해시가 일치하는 파일과 연결한다. 성공하면 규정 ID와 판본 ID를 출력한다.

```sh
export KHEPI_REGULATIONS_DATA="$HOME/Library/Application Support/khepi-regulations-mcp"
node import.mjs '../모바일헬스케어_지침검색_Vercel/data/regulations.json' \
  "$HOME/Documents/업무자료/00_공통참고/원내규정/source/메일수신_2026-10-01/압축해제" \
  "$KHEPI_REGULATIONS_DATA"
```

데이터 디렉터리는 현재 사용자 소유이고 권한은 `0700`이어야 한다. 그 안의 `access.json`에 담당자가 선택한 규정 ID를 저장한다. 빈 목록은 `{"allowed_regulations":[]}`이다. 목록이 없거나 잘못되면 도구에서 열람할 수 있는 문서는 0건이다. 목록을 바꾸면 다음 도구 호출과 기존 원문 링크의 다음 열람에 반영된다. 내려받은 파일은 해당 기기의 파일 접근권한을 따른다.

**부분 개정.** 개정 문서의 검수한 색인과 새 원본을 준비해 아래와 같이 반영한다. JSON은 `corpus_id`가 `internal_regulations`이고 `base_version`은 교체 직전 활성 자료 묶음, `version`은 새로운 자료 묶음의 식별자다. `documents`와 `passages`에는 이번에 바뀐 문서와 그 문서의 전체 근거를 넣는다. 나머지 규정은 그대로 승계한다. 전체 교체는 `base_version` 없는 전체 색인에만 사용한다.

새 원본에서 개정 색인을 준비할 때는 다음 명령을 쓴다. 메타데이터 JSON에는 원천 문서 식별자 `id`, `title`, `document_type`(규정·규칙·지침), `received_on`(YYYY-MM-DD)을 넣는다. `--base-version`과 `--version`은 위에서 설명한 자료 묶음의 식별자다. HWPX는 본문 XML을 추출하고 모든 새 문단에 원본 대조 표시를 붙인다. HWP 5.x는 `--text '<원문과 대조한 UTF-8 TXT>'`가 필요하다. 두 형식 모두 `--passages '<검수한 구조화 근거.json>'`을 사용하면 조문·표 행·서식으로 나눈 근거를 반영할 수 있다. 준비한 파일을 검토한 뒤 등록한다.

```sh
python3 prepare_update.py --original '<새 원문>' --metadata '<메타데이터.json>' \
  --base-version '<현재 version>' --version '<새 version>' --output '<비공개 폴더/개정색인.json>'
```

```sh
node import.mjs --update '<검수한 부분 개정 색인.json>' '<새 원본 폴더>' "$KHEPI_REGULATIONS_DATA"
node import.mjs --activate "$KHEPI_REGULATIONS_DATA" '<복구할 자료 묶음의 version>'
```

기존 규정의 제목과 원천 문서 ID가 함께 바뀌면 `{"새 원천 문서 ID":"기존 규정 ID"}` 형식의 대응 파일을 마지막 인자로 전달한다. 시행일은 확인한 경우에만 `effective_on`과 `effective_on_basis`로 기록한다. 대체 관계는 `supersedes_sha256`와 `supersedes_basis`, 폐지는 `repealed_on`과 `repeal_basis`에 기록한다. 구판 원문은 고유 파일명이나 판본별 폴더에 보존한다. 같은 파일을 덮어쓰면 구판 다운로드가 해시 대조에서 차단된다.

색인 반영과 복구는 SQLite 트랜잭션으로 실행한다. 원본 불일치, 잘못된 판본·참조·표 구조, 오래된 기준 버전 등으로 부분 개정이 실패하면 직전 자료가 유지된다. 새 규정의 열람 권한은 별도로 추가한다. 개발 저장소와 배포물에는 규정 원문, 실제 색인, 접근 목록을 넣지 않는다.

## 검증

`npm test`로 합성 자료의 검색·권한·개정·복구 테스트를 실행한다. 다음 명령은 실제 시범 데이터에서 MCP 호출, 근거 조회, 원문 다운로드와 해시를 검사한다. 결과는 점검 이름과 통과 건수로 출력한다.

```sh
export KHEPI_REGULATIONS_DATA="$HOME/Library/Application Support/khepi-regulations-mcp"
node qa-local.mjs --scope pilot
```

검수용 계정이 61건 전체를 열람할 수 있을 때는 `--scope full`을 사용한다. `--originals '<원문 폴더>'`는 수신 원본 해시를 대조하고, `--focus-validator '<기존 validate-regulation-focus.py 경로>'`는 다빈도 자료 3종의 한글 XML 대조를 추가한다. 기존 공개지침 MCP가 인접 폴더에 있으면 두 서버의 도구와 자료 구분도 점검한다.
