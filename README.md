# 기관 규정 검색 MCP

업무 중 “변경 신청에는 어떤 서식을 써야 하나?”라는 질문이 생겼을 때, 담당자가 등록한 한글 규정에서 **관련 조문과 그 조문이 가리키는 서식**을 함께 찾는 로컬 검색 도구입니다. 모델 컨텍스트 프로토콜(MCP)을 지원하는 업무용 AI에서 호출하거나 터미널에서 직접 사용할 수 있습니다.

저장소에는 서버 코드와 합성 시험자료가 들어 있습니다. 실제 검색 범위는 사용자가 자기 기기에 등록한 원문·색인과 열람 목록으로 정합니다. 이 프로젝트는 규정 원문을 온라인으로 제공하거나 기관의 공식 해석을 발행하는 서비스가 아닙니다.

## 자료 없이 먼저 실행해 보기

macOS와 Windows에서 Node.js 24 LTS와 Python 3를 설치한 뒤, 내려받은 저장소 폴더에서 실행합니다. Windows는 일반 사용자 PowerShell을 사용합니다. WSL 설치는 필요하지 않습니다. PowerShell이 npm.ps1 실행을 제한하면 아래 명령에서 npm 대신 npm.cmd를 사용합니다.

```sh
npm ci
npm test
```

테스트는 임시 폴더에 가상 규정과 개정본을 만들어 실제 MCP 서버에 질문합니다. 조문에서 같은 판본의 서식을 찾는 경우, 개정 전 날짜의 근거를 찾는 경우, 열람 권한을 회수한 뒤 기존 원문 링크가 차단되는 경우를 확인할 수 있습니다. 개인 규정을 준비하기 전에도 이 경로를 실행할 수 있습니다.

## 검색 결과를 읽는 방법

1. 질문에 업무 내용과 아는 규정명을 적습니다. 예산 질문은 기관공통, R&D, 정책연구 중 해당하는 범위를 함께 적습니다.
2. 검색 결과에서 규정명, 판본, 조문명과 짧은 인용을 확인합니다. 본문을 열면 같은 판본에 연결된 서식과 검수된 표의 행·열을 볼 수 있습니다.
3. 금액, 단위, 예외 조건은 원문 링크에서 대조합니다. 이 링크는 서버가 실행 중인 기기에서 해당 세션 동안 사용할 수 있습니다. 시행일이 비어 있거나 후속 개정 여부를 확인하지 못한 경우에는 해당 날짜의 효력 판단을 유보합니다.

## 자기 자료로 검색하기

담당자가 열람할 수 있는 HWP 또는 HWPX 원문과 그 원문에서 검수한 전체 색인 JSON을 준비합니다. 아래 경로를 실제 위치로 바꿉니다. 데이터 폴더는 저장소 밖에 둡니다.

```sh
export KHEPI_REGULATIONS_DATA="$HOME/.local/share/khepi-regulations-mcp"
node import.mjs "/path/to/index.json" "/path/to/originals" "$KHEPI_REGULATIONS_DATA"
```

Windows PowerShell에서는 다음 명령을 사용합니다. 새 데이터 폴더를 지정하면 최초 등록 때 현재 사용자 전용 NTFS 접근권한을 설정합니다. 기존 폴더는 접근권한을 검사하며, 다른 일반 계정에 권한이 열려 있으면 등록을 중단합니다.

```powershell
$env:KHEPI_REGULATIONS_DATA = Join-Path $env:LOCALAPPDATA 'khepi-regulations-mcp'
node import.mjs "C:\자료\index.json" "C:\자료\원문" "$env:KHEPI_REGULATIONS_DATA"
```

**원문 한 건으로 처음 시작하기.** 검수한 색인이 없다면 아래와 같이 메타데이터 파일을 만듭니다. 아래 값은 가상 예시입니다. 제목과 수신일은 실제 자료에 맞게 입력합니다.

```json
{"id":"sample-1","title":"예시 업무규정","document_type":"규정","received_on":"2026-01-10"}
```

저장소 폴더에서 다음 명령으로 최초 등록용 색인을 생성하고 추출 결과를 검토합니다. macOS에서는 `python3`, Windows에서는 `python`을 사용합니다. HWP 5.x에는 원본과 대조한 TXT를 `--text` 인자로 추가합니다. 생성 파일은 사용자 전용 폴더에 둡니다.

```sh
python3 prepare_update.py --initial --original "/path/to/originals/sample.hwpx" --metadata "/path/to/meta.json" --version v1 --output "/path/to/index.json"
```

그 뒤 위의 `import.mjs`로 새 데이터 폴더에 최초 등록합니다. 기존 규정에 새 판본을 추가할 때는 아래의 부분 개정 절차를 사용합니다.

전체 색인은 `corpus_id`(값은 `internal_regulations`), `version`, 문서 배열 `documents`, 근거 배열 `passages`로 구성합니다. [합성 자료 등록 예시](test/store.test.mjs)의 `material`과 `ingest`에서 실제로 동작하는 최소 필드를 확인할 수 있습니다. 등록 명령이 출력한 규정 ID 가운데 열람할 ID를 골라 데이터 폴더의 `access.json`에 저장합니다.

```json
{"allowed_regulations":["등록 명령이 출력한 규정 ID"]}
```

```sh
node query.mjs '변경 신청에 필요한 서식은 무엇인가요?'
```

터미널 검색은 외부 AI를 호출하지 않습니다. MCP를 외부 모델이 연결된 클라이언트에서 사용하면 검색된 문구가 그 모델의 입력에 포함될 수 있습니다.

## Codex와 Claude Desktop에서 사용하기

자료 등록과 열람 목록 설정을 마친 뒤, 저장소 폴더에서 다음 중 사용하는 클라이언트의 설정을 한 번 적용합니다.

**Codex · Windows PowerShell**

```powershell
codex mcp add khepi-regulations --env "KHEPI_REGULATIONS_DATA=$env:KHEPI_REGULATIONS_DATA" -- (Get-Command node.exe).Source (Resolve-Path .\start.mjs).Path
```

**Codex · macOS 터미널**

```sh
codex mcp add khepi-regulations --env "KHEPI_REGULATIONS_DATA=$KHEPI_REGULATIONS_DATA" -- "$(node -p process.execPath)" "$PWD/start.mjs"
```

위 명령은 앞의 자료 등록에 사용한 같은 터미널에서 실행합니다. Codex의 새 로컬 세션에서 “기관 규정 MCP로 등록한 규정 목록을 보여줘”라고 질문합니다.

**Claude Desktop · macOS 및 Windows**

Claude Desktop의 설정 → 개발자 → 설정 편집에서 아래 서버 항목을 기존 `mcpServers`에 추가하고 앱을 완전히 종료한 뒤 다시 실행합니다. Windows 경로는 JSON에서 `C:/Program Files/nodejs/node.exe`, `C:/Tools/khepi-regulations-mcp/start.mjs`처럼 슬래시로 쓸 수 있습니다. 사용자 데이터 폴더도 실제 절대경로를 입력합니다. 앱의 로컬 MCP 사용이 조직 정책으로 허용되어 있어야 합니다.



서버 이름은 `khepi-regulations`, 전송 방식은 `stdio`입니다. JSON 설정을 받는 클라이언트에서는 아래 경로를 각각 `node -p process.execPath`의 출력, 이 저장소의 `start.mjs` 절대경로, 앞에서 지정한 데이터 폴더의 절대경로로 바꿉니다.

```json
{
  "mcpServers": {
    "khepi-regulations": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/khepi-regulations-mcp/start.mjs"],
      "env": {"KHEPI_REGULATIONS_DATA": "/absolute/path/to/private-data"}
    }
  }
}
```

| 도구 | 입력 | 확인할 수 있는 결과 |
|---|---|---|
| `list_regulations` | 선택 항목 `title`, `document_type` | 허용된 규정 목록, 규정 ID, 판본 ID, 수신일·개정일·시행일과 근거 |
| `search_regulations` | 필수 `query`. 선택 항목 `regulation_id`, `as_of`(YYYY-MM-DD), `budget_scope`, `limit`(기본 5, 최대 10) | 판본과 근거 ID, 짧은 원문 인용, 원본 대조 필요 여부 |
| `get_regulation_passage` | `edition_id`, `passage_id` | 해당 판본의 본문, 원본 표 좌표·병합 범위, 연결된 조문·서식, 다운로드 링크 |
| `get_regulation_history` | `regulation_id` | 보유 판본, 활성 색인에 등록한 판본, 확인된 시행 및 대체·폐지 근거 |

검색 결과의 `needs_clarification`은 전결 업무나 예산 사업 등 추가 조건이 필요한 경우다. `date_unverified`는 보유 판본의 내용은 찾아도 질문한 날짜의 효력까지 확인하기 어려운 경우다. `requires_original_review`인 항목의 금액·결재권자는 원본 표의 단위·열 제목과 예외를 확인한다. `out_of_scope`는 사업지침이나 미보유 예산연도처럼 자료 범위가 다른 경우, `no_evidence`는 허용된 수록 자료에서 근거를 찾지 못한 경우다.

## 자료 관리와 개정

macOS의 데이터 디렉터리는 현재 사용자 소유이고 권한은 `0700`이어야 한다. Windows에서는 로컬 NTFS 폴더와 접근 목록·DB의 ACL을 검사한다. 그 안의 `access.json`에 담당자가 선택한 규정 ID를 저장한다. 빈 목록은 `{"allowed_regulations":[]}`이다. 목록이 없거나 잘못되면 도구에서 열람할 수 있는 문서는 0건이다. 목록을 바꾸면 다음 도구 호출과 기존 원문 링크의 다음 열람에 반영된다. 내려받은 파일은 해당 기기의 파일 접근권한을 따른다.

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
