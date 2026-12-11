# 기관 규정 검색 MCP

업무 중 “변경 신청에는 어떤 서식을 써야 하나?”라는 질문이 생겼을 때, 담당자가 자기 PC에 등록한 한글 규정에서 **관련 조문과 그 조문이 가리키는 서식**을 함께 찾는 로컬 검색 도구입니다. MCP(모델 컨텍스트 프로토콜, AI 프로그램이 외부 도구를 호출하는 규약)를 지원하는 업무용 AI에서 호출하거나 터미널에서 직접 사용할 수 있습니다.

저장소에는 서버 코드와 시험 코드만 있고 규정 원문, 실제 색인, 열람 목록은 들어 있지 않습니다. 검색 범위는 사용자가 자기 PC에 등록한 자료와 열람 목록으로 정해집니다. 이 도구는 규정 원문을 온라인으로 제공하거나 기관의 공식 해석을 내놓는 서비스가 아닙니다.

버전별 변경 내용과 올릴 때 할 일은 [CHANGELOG.md](CHANGELOG.md)에 있습니다.

## 설치

1. Node.js 24 LTS(22.13 이상도 가능)와 Python 3.9 이상을 설치합니다. macOS와 Windows를 지원하며 WSL은 필요하지 않습니다.
2. 저장소의 Releases에 v0.1.0보다 새 릴리스가 있으면 가장 최근 릴리스를, 없으면 main 브랜치를 내려받아 압축을 풉니다. v0.1.0은 macOS 전용 옛 판이어서 이 문서의 절차와 맞지 않으니 쓰지 않습니다.
3. 터미널(Windows는 일반 사용자 PowerShell)에서 내려받은 폴더로 이동해 아래 명령을 실행합니다. 이후의 모든 명령도 이 폴더에서 실행합니다.

```sh
npm ci
npm test
```

`npm test`는 임시 폴더에 가상 규정을 만들어 실제 서버에 질문해 보는 검사이며, 자기 자료가 없어도 실행됩니다. PowerShell이 npm.ps1 실행을 막으면 `npm` 대신 `npm.cmd`를 씁니다. Node 22에서는 명령마다 `ExperimentalWarning: SQLite ...` 경고가 나오는데 정상입니다.

## 폴더 세 곳

| 폴더 | 내용 | 이 문서의 예시 위치 |
|---|---|---|
| 데이터 폴더 | 검색용 저장소 파일(`regulations.sqlite`)과 열람 목록(`access.json`) | macOS `~/Library/Application Support/khepi-regulations-mcp`, Windows `%LOCALAPPDATA%\khepi-regulations-mcp` |
| 원문 폴더 | HWP·HWPX 원문. 등록한 뒤에도 원문 링크와 개정 반영에 계속 쓰이므로 **옮기거나 지우거나 덮어쓰지 않습니다.** | 사용자 폴더 아래 `khepi-regulations-files/originals` |
| 작업 폴더 | 메타데이터와 색인 JSON, 대조용 TXT. 규정 본문이 들어 있습니다. | 사용자 폴더 아래 `khepi-regulations-files/work` |

세 폴더 모두 규정 본문을 담고 있으므로 **현재 사용자만 열 수 있는 위치**에 두고, 내려받은 저장소 폴더 안에는 두지 않습니다. 데이터 폴더의 권한은 도구가 검사하지만 원문 폴더와 작업 폴더는 사용자가 직접 지켜야 합니다. Windows에서는 `C:\자료`처럼 드라이브 바로 아래에 만든 폴더를 다른 계정도 읽을 수 있으므로 사용자 폴더(`%USERPROFILE%`) 아래를 씁니다.

위 표의 데이터 폴더 위치는 서버의 기본값입니다. 다른 위치를 쓰려면 환경 변수 `KHEPI_REGULATIONS_DATA`에 절대경로를 넣고, 터미널 검색과 AI 클라이언트 설정에도 같은 값을 줍니다.

**터미널을 새로 열 때마다** 아래 두 줄을 먼저 실행합니다. 이후 명령의 `$DATA`와 `$FILES`가 이 값을 가리킵니다.

macOS:

```sh
DATA="$HOME/Library/Application Support/khepi-regulations-mcp"; export KHEPI_REGULATIONS_DATA="$DATA"
FILES="$HOME/khepi-regulations-files"
```

Windows PowerShell:

```powershell
$DATA = Join-Path $env:LOCALAPPDATA 'khepi-regulations-mcp'; $env:KHEPI_REGULATIONS_DATA = $DATA
$FILES = Join-Path $env:USERPROFILE 'khepi-regulations-files'
```

원문 폴더와 작업 폴더는 처음 한 번 만듭니다. 그 뒤 원문 파일을 `originals` 폴더에 복사합니다.

macOS:

```sh
mkdir -p "$FILES/originals" "$FILES/work" && chmod 700 "$FILES"
```

Windows PowerShell:

```powershell
New-Item -ItemType Directory -Force "$FILES\originals", "$FILES\work" | Out-Null
```

**파일 인코딩.** 직접 만드는 JSON과 TXT(메타데이터, 색인, 이름 대응 파일, `access.json`, 대조용 TXT)는 모두 UTF-8로 저장합니다. Windows PowerShell 5.1의 `>`와 `Out-File`은 UTF-16으로 저장하므로 쓰지 않고, 이 문서의 `[IO.File]::WriteAllText(...)` 명령을 쓰거나 메모장에서 인코딩을 UTF-8로 골라 저장합니다. 파일 앞의 BOM(바이트 순서 표시)은 있어도 됩니다. UTF-16으로 저장한 `access.json`은 오류 없이 “열람 가능한 규정 0건”이 되고, 다른 파일은 UTF-8로 다시 저장하라는 안내와 함께 거부됩니다.

## 첫 등록

등록은 ① 원문에서 색인(검색할 문단을 담은 JSON) 만들기, ② 색인과 원문을 데이터 폴더에 등록하기의 두 단계입니다. 한 번 등록한 결과를 **자료 묶음**이라 하고, 묶음마다 직접 정한 이름(`version`, 예: `v1`이나 등록 날짜)이 붙습니다. 묶음 이름은 되돌리기와 다음 등록에 쓰이므로 적어 둡니다.

먼저 규정 한 건의 메타데이터 파일을 만듭니다. `id`는 규정마다 하나씩 정하는 **원천 문서 ID**로, 규정마다 달라야 하고 그 규정이 개정되어도 같은 값을 계속 씁니다. `document_type`은 규정·규칙·지침 중 하나, `received_on`은 받은 날짜(YYYY-MM-DD)입니다. 아래 값은 가상 예시입니다.

macOS:

```sh
printf '%s\n' '{"id":"sample-1","title":"예시 업무규정","document_type":"규정","received_on":"2026-01-10"}' > "$FILES/work/meta-sample-1.json"
python3 prepare_update.py --initial --original "$FILES/originals/sample.hwpx" --metadata "$FILES/work/meta-sample-1.json" --version v1 --output "$FILES/work/index-v1.json"
```

Windows PowerShell:

```powershell
[IO.File]::WriteAllText("$FILES\work\meta-sample-1.json", '{"id":"sample-1","title":"예시 업무규정","document_type":"규정","received_on":"2026-01-10"}')
python prepare_update.py --initial --original "$FILES\originals\sample.hwpx" --metadata "$FILES\work\meta-sample-1.json" --version v1 --output "$FILES\work\index-v1.json"
```

만들어진 색인을 열어 문단이 제대로 나뉘었는지 검토한 뒤 등록합니다(macOS와 Windows 공통).

```sh
node import.mjs "$FILES/work/index-v1.json" "$FILES/originals" "$DATA"
```

등록 명령은 규정마다 **규정 ID**(`reg-`로 시작하는 `id`)를 출력합니다. 다음 절의 열람 목록과 이후 작업에 계속 쓰이므로 적어 둡니다. 새 데이터 폴더는 이때 현재 사용자 전용으로 만들어집니다.

`prepare_update.py`에 대해 알아 둘 점은 다음과 같습니다.

- 한 번에 규정 한 건을 처리합니다. `--initial`은 데이터 폴더에 처음 등록할 때만 씁니다.
- `--output`에 지정한 파일이 이미 있으면 덮어쓰지 않고 멈춥니다. 다른 이름을 지정하거나 기존 파일을 옮깁니다.
- HWPX는 본문 문단을 그대로 뽑아 모든 문단에 “원본 대조 필요” 표시를 붙입니다. 머리말·꼬리말·각주·미주·숨은 설명은 뽑지 않으므로, 각주에 규범 내용이 있으면 `--passages`로 직접 넣습니다.
- 변경 내용 추적 표시가 남은 HWPX는 거부합니다. 한글에서 변경 내용을 모두 적용하거나 취소해 저장한 뒤 다시 실행합니다. 본문 구역 하나가 64MB를 넘는 파일도 처리하지 않습니다.
- HWP 5.x는 본문을 직접 읽지 못하므로 `--text "원문과 대조한 UTF-8 TXT"`를 함께 줍니다.
- 두 형식 모두 `--passages "검수한 근거.json"`을 주면 조문·표 행·서식으로 나눈 근거를 그대로 씁니다([색인 파일 형식](#색인-파일-형식) 참고).
- 오류는 `파일 경로: 안내` 형식의 한 줄로 나옵니다.

## 열람 권한

데이터 폴더의 `access.json`에 적은 규정 ID만 도구가 돌려줍니다. 파일이 없거나 형식이 틀리면 열람할 수 있는 규정은 0건입니다. 등록 명령이 출력한 ID를 쉼표로 이어 적습니다.

macOS:

```sh
printf '%s\n' '{"allowed_regulations":["reg-0123456789abcdef01234567"]}' > "$DATA/access.json" && chmod 600 "$DATA/access.json"
```

Windows PowerShell:

```powershell
[IO.File]::WriteAllText("$DATA\access.json", '{"allowed_regulations":["reg-0123456789abcdef01234567"]}')
```

- 목록을 바꾸면 다음 도구 호출과 이미 받은 원문 링크의 다음 열람부터 반영됩니다. 서버를 다시 시작할 필요가 없습니다.
- 규정을 새로 등록해도 목록에 ID를 추가하기 전에는 검색되지 않습니다.
- macOS에서는 이 파일을 그룹이나 다른 사용자가 쓸 수 있으면 목록 전체를 무시합니다(`chmod 600`으로 해결).
- 이 목록이 막는 범위는 [보안 경계](#보안-경계)를 꼭 읽어 주세요.

## 터미널에서 검색

```sh
node query.mjs "변경 신청에 필요한 서식은 무엇인가요?"
```

결과 번호를 입력하면 본문 전체와 함께 볼 근거, 원문 내려받기 링크를 보여 줍니다. Enter, Ctrl+C, Ctrl+D로 끝냅니다. 터미널 검색은 외부 AI를 호출하지 않습니다. 실패하면 “로컬 검색을 실행할 수 없습니다. 원인: …”과 함께 서버 기록(읽으려던 데이터 폴더와 실패 원인)을 보여 주고 종료 코드 1로 끝납니다.

## AI 클라이언트에 연결

등록과 열람 목록 설정을 마친 뒤 사용하는 클라이언트에 한 번 설정합니다. 서버 이름은 `khepi-regulations`, 전송 방식은 `stdio`입니다. 외부 모델이 연결된 클라이언트에서는 검색된 문구가 그 모델의 입력에 포함될 수 있습니다.

**Codex · macOS**

```sh
codex mcp add khepi-regulations --env "KHEPI_REGULATIONS_DATA=$KHEPI_REGULATIONS_DATA" -- "$(node -p process.execPath)" "$PWD/start.mjs"
```

**Codex · Windows PowerShell**

```powershell
codex mcp add khepi-regulations --env "KHEPI_REGULATIONS_DATA=$env:KHEPI_REGULATIONS_DATA" -- (Get-Command node.exe).Source (Resolve-Path .\start.mjs).Path
```

**Claude Desktop과 JSON 설정을 받는 클라이언트 · macOS와 Windows 공통**

아래 명령은 이 PC의 실제 경로가 들어간 서버 항목을 출력합니다.

```sh
node -e "console.log(JSON.stringify({'khepi-regulations':{command:process.execPath,args:[require('path').resolve('start.mjs')],env:{KHEPI_REGULATIONS_DATA:process.env.KHEPI_REGULATIONS_DATA}}},null,2))"
```

Claude Desktop의 설정 → 개발자 → 설정 편집으로 연 파일에서, 출력된 `"khepi-regulations": { ... }` 항목을 `mcpServers` 안에 넣습니다. 다른 서버가 이미 있으면 쉼표로 구분해 추가합니다. 완성된 모양은 다음과 같습니다(경로는 macOS 예시이며, Windows에서는 출력된 대로 `\\`가 들어간 경로를 그대로 씁니다).

```json
{
  "mcpServers": {
    "khepi-regulations": {
      "command": "/usr/local/bin/node",
      "args": ["/Users/me/khepi-regulations-mcp/start.mjs"],
      "env": {"KHEPI_REGULATIONS_DATA": "/Users/me/Library/Application Support/khepi-regulations-mcp"}
    }
  }
}
```

저장한 뒤 앱을 완전히 종료하고 다시 실행합니다. 조직 정책이 앱의 로컬 MCP 사용을 허용해야 합니다. 연결되면 “기관 규정 MCP로 등록한 규정 목록을 보여줘”라고 물어 확인합니다.

## 다른 규정 추가

두 번째 규정부터는 `--initial`이 아니라 **지금 쓰는 묶음 이름을 `--base-version`에 주고** `import.mjs --update`로 등록합니다. 이렇게 하면 기존 규정은 그대로 이어받고 새 규정만 더해집니다. 아래는 `v1` 다음에 `v2`를 만드는 예입니다.

macOS:

```sh
printf '%s\n' '{"id":"sample-2","title":"예시 여비지침","document_type":"지침","received_on":"2026-02-01"}' > "$FILES/work/meta-sample-2.json"
python3 prepare_update.py --original "$FILES/originals/travel.hwpx" --metadata "$FILES/work/meta-sample-2.json" --base-version v1 --version v2 --output "$FILES/work/index-v2.json"
```

Windows PowerShell:

```powershell
[IO.File]::WriteAllText("$FILES\work\meta-sample-2.json", '{"id":"sample-2","title":"예시 여비지침","document_type":"지침","received_on":"2026-02-01"}')
python prepare_update.py --original "$FILES\originals\travel.hwpx" --metadata "$FILES\work\meta-sample-2.json" --base-version v1 --version v2 --output "$FILES\work\index-v2.json"
```

공통:

```sh
node import.mjs --update "$FILES/work/index-v2.json" "$FILES/originals" "$DATA"
```

출력된 새 규정 ID를 `access.json`에 추가하면 검색됩니다. 출력의 `identity`가 `new`이면 새 규정으로, `existing`이면 이미 있던 규정의 새 판본으로 등록된 것입니다. 새 규정인데 `existing`이 나왔다면 `id`나 제목이 기존 규정과 겹친 것이니 [되돌리기](#되돌리기와-삭제)로 취소합니다.

**주의.** 이미 자료가 있는 데이터 폴더에 `--initial`로 만든 색인을 `--update` 없이 등록하면 전체가 그 색인으로 교체되어 기존 규정이 검색에서 사라집니다. 이때 출력에 `replaced_active`(교체된 묶음 이름과 빠진 규정 수 `removed_documents`)가 나옵니다. 실수였다면 [되돌리기](#되돌리기와-삭제)를 따릅니다.

## 개정 반영

기존 규정의 개정본도 같은 절차입니다. 새 원문을 **다른 파일 이름으로** 원문 폴더에 넣고(같은 이름으로 덮어쓰면 구판 원문 링크가 막히고 이후 개정 반영과 되돌리기가 원본 대조에서 실패합니다), 메타데이터의 `id`와 `title`은 그대로 둔 채 `received_on` 등 날짜만 바꿔 [다른 규정 추가](#다른-규정-추가)의 `prepare_update.py`와 `import.mjs --update` 명령을 실행합니다. `--base-version`에는 지금 쓰는 묶음 이름을, `--version`에는 새 이름을 줍니다.

- **규정명이 바뀐 개정.** 같은 `id`에 처음 보는 제목이 오면 다른 규정을 잘못 넣은 것일 수 있어 등록을 거부합니다. 같은 규정이 맞다면 오류 문구가 알려 주는 `{"원천 문서 ID":"기존 규정 ID"}`를 이름 대응 파일로 저장해 마지막 인자로 줍니다. `id`와 제목이 함께 바뀐 경우에도 같은 형식(`{"새 원천 문서 ID":"기존 규정 ID"}`)을 씁니다.

  ```sh
  node import.mjs --update "$FILES/work/index-v3.json" "$FILES/originals" "$DATA" "$FILES/work/alias-v3.json"
  ```

- **날짜와 대체·폐지 기록.** 확인한 경우에만 메타데이터에 적습니다. 시행일은 `effective_on`과 근거 `effective_on_basis`, 대체한 구판은 `supersedes_sha256`과 `supersedes_basis`, 폐지는 `repealed_on`과 `repeal_basis`입니다.
- 등록이 실패하면(원본 불일치, 잘못된 값, 기준 묶음 불일치 등) 직전 자료가 그대로 유지됩니다. 등록 도중 PC가 꺼졌어도 다음 실행 때 자동으로 정리됩니다.
- `주의:`로 시작하는 줄은 등록은 되었지만 확인할 점이 있다는 뜻입니다(예: 원문 폴더를 다른 계정이 읽을 수 있음).
- 여러 규정을 한 번에 담은 검수 색인이 있으면 `base_version` 없는 전체 색인으로 등록할 수 있습니다. 이때 활성 자료 전체가 그 색인으로 교체됩니다.

## 되돌리기와 삭제

```sh
node import.mjs --activate "$DATA" v1
node import.mjs --discard "$DATA" v2
```

- `--activate`는 지정한 묶음을 다시 활성으로 바꾸기만 합니다. 그 묶음의 원문이 제자리에 있어야 합니다. 잘못 등록한 묶음은 저장소에 그대로 남아, 그 안의 판본이 이력과 날짜 지정 검색에 계속 나올 수 있습니다.
- `--discard`는 활성이 아닌 묶음을 저장소에서 지웁니다. 그 묶음에만 있던 판본과 본문, 그 묶음이 처음 만든 ID 대응이 함께 사라지고 저장소 파일이 줄어듭니다. 활성 묶음은 지울 수 없으므로 먼저 다른 묶음을 `--activate`합니다. 오래된 묶음을 정리할 때도 이 명령을 씁니다.
- **잘못 등록했을 때:** 직전 묶음을 `--activate`한 뒤 잘못된 묶음을 `--discard`하고, 고친 색인을 새 묶음 이름으로 다시 등록합니다.
- **규정 하나를 내릴 때:** `access.json`에서 그 규정 ID를 지우면 즉시 도구에서 나오지 않습니다. 다만 본문은 저장소에 남습니다. 본문까지 없애려면 그 규정이 없는 전체 색인을 등록한 뒤(또는 그 규정을 넣기 전 묶음을 `--activate`한 뒤) 그 규정이 들어 있는 묶음을 모두 `--discard`합니다. 원문 파일과 작업 폴더의 색인은 직접 지웁니다.
- 활성 묶음에 없는 규정은 `access.json`에 ID가 있어도 검색, 이력, 근거 ID, 원문 링크 어느 것으로도 나오지 않습니다.

지금 활성인 묶음 이름은 AI 클라이언트에서 규정 목록을 조회했을 때의 `version`으로 확인할 수 있습니다.

## 검색 결과 읽는 법

1. 질문에 업무 내용과 아는 규정명을 적습니다. “제22조”, “서식 제8호”처럼 번호로 찾을 때는 규정명을 함께 적으며, 번호를 여러 개 적으면 모두 찾습니다.
2. 결과에서 규정명, 판본, 조문명과 짧은 인용을 확인하고, 본문을 열어 같은 판본의 서식과 표를 봅니다. 인용은 일부 발췌이므로 금액·기한·결재권자는 본문과 원문 링크에서 대조합니다.
3. 원문 링크는 서버가 실행 중인 PC에서 그 세션 동안만 열립니다.

질문을 쓸 때 알아 둘 점입니다.

- **날짜.** 질문에 `2024-03-01`, `2024년 3월 1일`, `2024.3.1`, `2024/3/1`처럼 날짜를 적으면 그날을 기준일로 과거 판본까지 살핍니다. 서로 다른 날짜를 둘 적으면 하나를 되묻습니다.
- **예산 질문.** 기관공통, R&D, 정책연구 중 해당 범위를 함께 적습니다. 예산지침이 여러 연도분 등록되어 있으면 연도(`2026년`, `2026년도`, `2026 회계연도`, `FY 2026`)도 적습니다. 빠지면 되묻고, 등록되지 않은 연도는 자료 범위 밖으로 답합니다.
- 조문 구조를 검수하지 않은 판본(`--passages` 없이 등록)에서 번호로 찾으면 문단 제목으로 찾았다는 안내가 붙습니다. 번호와 내용을 원문에서 대조합니다.

| 도구 | 입력 | 결과 |
|---|---|---|
| `list_regulations` | 선택 `title`, `document_type`, `limit`(기본 200, 최대 500), `offset` | 열람할 수 있는 등록 규정 전체(현행이 아닌 것으로 표시된 규정 포함)와 `total`, `next_offset` |
| `search_regulations` | 필수 `query`. 선택 `regulation_id`, `as_of`(YYYY-MM-DD), `budget_scope`, `limit`(기본 5, 최대 10) | 판본·근거 ID, 짧은 인용, 원본 대조 필요 여부, `repealed_on`, `registry_status` |
| `get_regulation_passage` | 필수 `edition_id`, `passage_id`. 선택 `offset`, `max_chars`(기본 20000, 최대 50000) | 본문, 표, 연결된 조문·서식, 원문 링크. 긴 본문은 나누어 주며 `truncated`가 true이면 `next_offset`으로 이어 읽습니다. |
| `get_regulation_history` | 필수 `regulation_id` | 보유 판본과 날짜·대체·폐지 기록, `registry_status`, `registered_edition_id`, `active_edition_id` |
| `get_regulation_outline` | 필수 `regulation_id`. 선택 `edition_id`, `limit`(기본 300), `offset` | 한 판본의 조문·별표·서식·부칙 목록과 종류별 건수(본문 없음) |
| `compare_regulation_editions` | 필수 `regulation_id`. 선택 `from_edition_id`, `to_edition_id`, `article`(예: 제12조), `max_chars` | 두 보유 판본에서 새로 생긴·없어진·문구가 달라진 조문 목록. `article`을 주면 그 조문의 양쪽 본문 |
| `get_regulation_law_references` | 필수 `regulation_id`. 선택 `edition_id` | 본문이 이름으로 인용한 법령명, 조문 번호, 인용한 위치 |
| `list_recent_revisions` | 선택 `since`(YYYY-MM-DD), `limit`(기본 20, 최대 100) | 보유 판본을 개정일(없으면 수신일) 최근 순으로 |
| `get_corpus_overview` | 없음 | 색인 버전, 규정·판본·근거 건수, 등록 상태별 건수, 원본 대조가 필요한 근거 수 |

응답의 `status`는 다음과 같습니다.

| 값 | 뜻 |
|---|---|
| `ok` | 근거를 찾았습니다. |
| `needs_clarification` | 규정명, 예산 범위·연도, 전결 업무, 기준일 같은 조건이 더 필요합니다. 후보가 함께 올 수 있지만 확정된 답이 아닙니다. |
| `date_unverified` | 근거는 찾았지만 그 시점의 효력은 확인하지 못했습니다. 날짜나 구판을 물었을 때, 결과에 폐지 기록이 있는 규정이 들어 있을 때 나옵니다. |
| `out_of_scope` | 사업지침이나 등록되지 않은 예산연도처럼 자료 범위 밖입니다. |
| `no_evidence` | 열람할 수 있는 자료에서 근거를 찾지 못했습니다. |
| `not_found` | 지정한 ID가 없거나 열람할 수 없거나 기본 검색 대상이 아닙니다. |
| `not_comparable` | `compare_regulation_editions`에서 비교할 다른 보유 판본이 없습니다. |
| `store_unavailable` | 서버가 데이터 폴더를 읽지 못했습니다. [문제 해결](#문제-해결)을 봅니다. |

결과 항목에서 눈여겨볼 값입니다.

- `requires_original_review`가 true이면 표·단위·각주를 원문에서 대조해야 합니다.
- `repealed_on`은 폐지일입니다. 터미널 검색에서는 “폐지 2026-01-01”로 표시됩니다.
- `registry_status`는 색인의 `lifecycle` 값으로, `active`가 아니면 등록부가 현행이 아니라고 표시한 규정입니다. 이런 규정은 목록에는 나오지만 기본 검색에는 나오지 않고, 날짜를 지정한 검색과 이력에서만 나옵니다.
- `current_applicability`는 항상 `unverified`입니다. 이 도구는 현행 효력을 보증하지 않습니다.
- `superseded_rendition`이 true인 본문은 같은 원문을 다시 색인하기 전의 옛 문구입니다. 다시 검색해 현재 문구를 씁니다.

**법령 조문과 함께 보기.** `get_regulation_law_references`는 규정이 인용한 법령의 이름과 조문 번호만 알려 줍니다. 이 서버에는 법령 본문이 없고 인터넷에도 연결하지 않습니다. 조문 내용과 현행 여부는 [Korean Law MCP](https://github.com/chrisryugj/korean-law-mcp) 같은 법령 조회 도구를 같은 AI에 함께 등록해 확인합니다. 그 도구는 외부 서버로 질의를 보내므로 규정 본문이나 개인정보를 넣지 않고 법령명과 조문 번호만 넣습니다. 인용 목록은 문구에서 기계적으로 뽑은 것이라 "같은 법"처럼 이름을 되풀이하지 않은 인용은 빠집니다.

**판본 비교 읽는 법.** `compare_regulation_editions`는 보유한 두 판본의 문구 차이를 조문 번호로 맞대어 보여 줍니다. 조문 번호가 바뀌어 옮겨진 내용은 삭제와 신설로 보이고, 개정 취지와 시행일·경과조치는 부칙과 원문에서 확인해야 합니다.

규정명이 정확하지 않을 때는 `list_regulations`가 `suggestions`에 비슷한 이름을, `search_regulations`가 `candidates`에 질문이 가리킬 수 있는 규정을 돌려줍니다.

## 색인 파일 형식

`prepare_update.py`를 쓰지 않고 색인을 직접 만들거나 고칠 때 필요한 내용입니다. 실제로 동작하는 가장 작은 예는 [test/store.test.mjs](test/store.test.mjs)의 `material`과 `index`에 있습니다.

- 최상위: `corpus_id`(값은 `internal_regulations`), `version`, `documents`, `passages`. 부분 개정에는 `base_version`(지금 활성인 묶음 이름)을 더하고, 바뀐 규정과 그 규정의 근거 전체만 넣습니다.
- `documents` 항목 필수: `corpus_id`, `id`, `title`, `document_type`, `original_name`(폴더 없는 파일 이름), `sha256`(원문 파일의 SHA-256), `original_format`(`hwp` 또는 `hwpx`. 파일의 실제 형식과 같아야 하며 HWPX도 HWP 5.x도 아닌 파일은 거부됩니다).
- `documents` 항목 선택: 날짜(`received_on`, `amended_on`, `effective_on`, `final_confirmed_on`, `repealed_on`. 모두 YYYY-MM-DD), `aliases`(다른 이름 배열), `lifecycle`(없으면 `active`. 다른 값이면 기본 검색에서 빠집니다. 앞뒤 공백 없는 문자열), `budget_year`(따옴표 없는 정수), `focus_key`(문자열. 예산지침은 `budget`, 위임전결규정은 `delegation`).
- `passages` 항목 필수: `corpus_id`, `id`, `document_id`(문서의 `id`), `heading`, `section_type`, `text`, `requires_original_review`(true 또는 false).
- `passages` 항목 선택: `article`(예: `제2조`), `budget_scope`(예산지침의 `공통`, `기관공통`, `R&D`, `정책연구`), `source_locator`, `parent_task`(모두 문자열), `authority_roles`(문자열 배열), `tables`.
- `section_type`은 조문 `article`, 별표·서식 `appendix`, 부칙 `supplement`, 전결표 행 `authority_row`, 그 밖의 문단 `section`을 씁니다. `preface`로 표시한 근거는 검색에서 빠집니다.
- 값이 틀리면 등록이 거부되고 오류 끝에 `(원천 문서 ID: …)`가 붙어 어느 문서인지 알려 줍니다.

## 문제 해결

가장 먼저 터미널에서 `node query.mjs "아무 질문"`을 실행합니다. 실패하면 서버 기록이 함께 출력됩니다. AI 클라이언트에서는 같은 기록이 그 클라이언트의 MCP 서버 로그에 남습니다. 기록에는 폴더 경로와 실패 원인만 남고 질문과 규정 본문은 남지 않습니다.

- `[khepi-regulations] 데이터 폴더: …` 줄은 서버가 읽는 폴더와, 그 값이 `KHEPI_REGULATIONS_DATA`에서 왔는지 기본 위치인지를 알려 줍니다. 등록한 폴더와 다르면 설정을 고칩니다.
- `시작 점검: 색인 버전 …, 열람 가능한 등록 규정 N건`이 정상입니다.

| 증상 | 확인할 것 |
|---|---|
| `store_unavailable` “데이터 폴더를 찾을 수 없습니다.” | 위의 데이터 폴더 줄과 등록에 쓴 폴더가 같은지 봅니다. |
| `store_unavailable` “…현재 사용자만 접근할 수 있는 상태가 아닙니다.”(macOS) | `chmod 700 "$DATA"`를 실행합니다. ACL 안내가 나오면 `chmod -N "$DATA"`로 ACL을 지웁니다. |
| `store_unavailable` “데이터 폴더가 없거나 접근 권한 검사를 통과하지 못했습니다.”(Windows) | 데이터 폴더 줄의 폴더가 실제로 있는지 봅니다. 데이터 폴더와 그 안의 파일에 현재 사용자, SYSTEM, Administrators 외의 계정 권한이 없어야 합니다. 로컬 NTFS 폴더인지도 확인합니다. |
| `store_unavailable` 그 밖의 사유 | 서버 기록의 `자료 읽기 실패:` 또는 `처리 실패:` 줄에 원인이 있습니다. |
| 검색이 늘 “근거를 찾지 못했습니다”, 목록 0건 | `access.json`이 없거나, UTF-16으로 저장했거나, ID가 틀렸거나(`reg-` + 24자), macOS에서 다른 사용자가 쓸 수 있는 권한입니다. 전체 색인으로 교체되어 규정이 빠졌을 수도 있습니다. |
| “이미 등록된 원천 문서 ID …에 처음 보는 규정명 …” | 다른 규정이면 `id`를 고유하게 바꾸고, 개명이면 이름 대응 파일을 줍니다. |
| “활성 판본과 개정의 기준 판본이 다릅니다.” | `--base-version`이 지금 활성인 묶음 이름과 다릅니다. |
| “같은 색인 버전의 내용이 변경되었습니다.” | 이미 등록한 묶음 이름입니다. 새 `--version`으로 색인을 다시 만듭니다. |
| “규정 원본을 해시로 확인할 수 없습니다.” | 색인을 만든 뒤 원문이 바뀌었거나 원문 폴더에 없습니다. |
| 원문 링크가 열리지 않음(`original_status`가 `unavailable`) | 원문 파일을 옮기거나 고쳤는지, 열람 목록에 있는지 봅니다. |

## 보안 경계

- **열람 목록이 막는 것.** `access.json`은 이 서버의 도구가 돌려주는 내용을 제한합니다. 같은 계정으로 실행되면서 파일을 읽거나 명령을 실행할 수 있는 프로그램(그런 기능이 있는 AI 클라이언트 포함)은 데이터 폴더와 원문 폴더의 파일을 직접 읽을 수 있고 `access.json`도 고칠 수 있습니다. 이 목록으로는 그것을 막지 못합니다. AI 클라이언트가 접근하면 안 되는 자료는 그 데이터 폴더에 아예 등록하지 않습니다.
- **데이터 폴더.** macOS에서는 현재 사용자 소유, 권한 `0700`이어야 하고 접근을 허용하는 ACL 항목이 있으면 거부합니다. Windows에서는 로컬 NTFS 폴더와 `access.json`, 저장소 파일의 접근 권한을 호출할 때마다 검사해 현재 사용자, SYSTEM, Administrators 외의 계정에 열려 있으면 거부합니다.
- **원문 폴더와 작업 폴더.** 저장소와 같은 본문이 들어 있지만 도구가 권한을 강제하지 않습니다. macOS에서는 원문 폴더를 다른 계정이 읽을 수 있으면 등록할 때 `주의:`로 알려 주기만 하고, Windows에서는 이 검사가 없습니다. 데이터 폴더와 같은 수준으로 직접 보호합니다.
- **원문 링크.** 서버가 실행 중인 PC 안에서만(127.0.0.1) 그 세션 동안 열리며, 열 때마다 열람 목록과 원문 해시를 다시 확인합니다. 내려받은 파일은 그 PC의 파일 권한을 따릅니다.
- 질문에 개인정보를 넣지 않습니다. 저장소 폴더와 배포물에는 규정 원문, 실제 색인, 열람 목록을 넣지 않습니다.
