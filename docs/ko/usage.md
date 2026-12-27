# 사용법

[English](../usage.md) · [제품과 설치](README.md#설치-방법) · [현재 상태](status.md)

기존 원장이 없고 별도 실행이나 검수를 요청하지 않은 명확한 작업은 현재 대화에서 직접 수정하고 테스트합니다. 원장, 독립 판정, 자동 재개는 없습니다. 범위가 불분명하면 먼저 확인하고, 파괴적인 작업에는 허락을 받습니다. 검수를 원하면 계획을 승인하고 원장을 초기화한 뒤 수정 전에 `begin`, 수정 후에 `submit`을 사용합니다. 위험하거나 명시적으로 위험도를 높인 마일스톤에만 Halo가 필요합니다.

## /ntg로 실행하기

`agy` 세션에서 다음과 같이 입력합니다:

```text
/ntg <할 일>
```

- 무인 S/M 작업은 먼저 계획을 승인합니다. Bobcat이 구현과 수정을 맡고 컨트롤러가 결과를 검사합니다. M은 매 마일스톤에서, S는 조건부로 Halo 검토를 요청합니다. Track L은 유효한 Halo 승인이 필요하고 위험도가 높아질 때만 Zen을 호출합니다. 계획이 있는 Track L은 작업자가 `bounded_scope` 밖의 파일을 보고하면 `BLOCKED`로 멈춥니다. 명시적으로 요청한 계획 파일이나 마일스톤 ID를 찾지 못하면 Track L은 작업자의 범위로 대체하지 않고 `BLOCKED`로 거부합니다. 끝이 `/`인 범위 항목은 디렉터리로 유지되어야 합니다. 해당 경로가 파일, 링크, FIFO, 소켓 또는 다른 비디렉터리로 바뀌면 삭제로 처리하지 않고 스냅샷을 읽을 수 없는 것으로 보아 검토와 최종 완료를 차단합니다. 중단된 Zen 검수는 작업과 계획 범위가 같을 때만 같은 실행 ID로 다시 시도할 수 있습니다.
- Zen은 끝에 한 번만 S/M 전체 결과를 검수하므로 초반 실수를 뒤늦게 발견할 수 있습니다. 기존 원장은 이전 역할과 절차를 유지합니다. 재개 전에는 원장을 교체하지 말고 상태를 확인하세요. `/ntg graph`로 의존 관계를 봅니다.
- [조직도와 도구 제한](architecture.md)을 참고하세요.

## CLI 사용법 (`ntg-vnext` & `ntg-command`)

승인한 계획을 `plan.json`으로 저장합니다. 아래 예시는 `ntg-vnext`를 씁니다. 저장소의 `node scripts/ntg-command.mjs`는 자주 쓰는 명령을 위한 별도 도우미입니다.

```json
{
  "goal": "Add a health-check endpoint to the example service",
  "constraints": ["No new dependencies"],
  "plan_version": "v1",
  "milestones": [
    {
      "id": "m1",
      "title": "Implement the endpoint",
      "objective": "Serve GET /health with {\"status\": \"ok\"}",
      "acceptance_criteria": ["GET /health returns 200 and a status field"],
      "non_goals": ["Metrics or readiness probes"],
      "dependencies": [],
      "bounded_scope": ["src/server.js"]
    },
    {
      "id": "m2",
      "title": "Cover it with a test",
      "objective": "Add one automated test for GET /health",
      "acceptance_criteria": ["A test asserts the 200 response and status field"],
      "non_goals": ["Full coverage of other routes"],
      "dependencies": ["m1"],
      "bounded_scope": ["tests/server.test.js"]
    }
  ]
}
```

마일스톤 ID `__proto__`, `prototype`, `constructor`는 계획과 `run`/`resume`의 계획 없는 `--milestone`에서 예약되어 거부되며, 제공자 호출이나 원장 쓰기 전에 차단됩니다. 일반 ID를 사용하세요.

초기화 및 상태 확인:

```bash
ntg-vnext init --ledger .ntg/ledger.json --plan plan.json
ntg-vnext status --ledger .ntg/ledger.json
```

### 현재 대화에서 구현하고 검수받기

```bash
ntg-vnext begin --ledger .ntg/ledger.json --milestone m1
```

여기서 수정하고 테스트합니다. 첫 `begin` 이후 달라진 모든 경로와 직접 확인한 증거를 `.ntg/submission.json`에 기록합니다. 대기열에 있는 수정 작업은 첫 `begin` 당시 내용으로 복원했더라도 승인된 파일과 다른 경로를, 재시도할 때는 이번 반려 이후 마지막 제출본과 다른 경로를 추가로 적으세요. 예시 결과를 실제 관측값으로 바꾸세요.

```json
{"changes_made":["src/server.js"],"verification_evidence":[{"classification":"OBSERVED","criterion":"GET /health returns 200 and a status field","result":"GET /health returned 200 with status ok"}]}
```

```bash
ntg-vnext submit --ledger .ntg/ledger.json --milestone m1 --packet .ntg/submission.json
```

표준 입력은 `--packet -`로 받습니다. 필요하면 `coverage_table`도 포함하세요. 호스트가 파일 지문을 계산하고 범위와 테스트 무결성을 검사합니다. `--escalate`로 Halo 검토를 요구할 수 있지만 위험도를 낮출 수는 없습니다. `m2`에서도 반복합니다. 복구하거나 반려되어도 같은 계획 버전의 기준점은 유지됩니다. 대기열에 있는 수정 작업에서 파일을 첫 `begin` 당시 내용으로 복원한 경우에도 승인된 파일과 다르면, 재시도할 때는 이번 반려 이후 마지막 제출본과 다르면 해당 경로를 적으세요. 범위가 달라졌다면 파일을 복원하거나 수정 계획을 승인하세요.

### 무인 실행

직접 수정하는 대신 의존성 순서대로 실행합니다. `--track L|S|M`과 `--provider agy|google-ai-studio|auto`는 선택 사항입니다.

```bash
ntg-vnext run --ledger .ntg/ledger.json --all
```

다음 준비된 마일스톤 1개 또는 특정 마일스톤만 실행:

```bash
ntg-vnext run --ledger .ntg/ledger.json
ntg-vnext run --ledger .ntg/ledger.json --milestone m1
```

계획 수정:

- **Tactical Replan** (목표·완료 기준·불변식은 유지하면서 남은 전략/마일스톤만 수정; `plan_version` 증가 및 기존 `GO`·Halo 판정 `STALE` 처리):

```bash
ntg-vnext tactical-replan --ledger .ntg/ledger.json --plan plan-v2.json
```

- **Material Replan** (목표·완료 기준·불변식·파괴적 범위 변경 시 명시적 사용자 재승인 필요):

```bash
ntg-vnext replan --ledger .ntg/ledger.json --plan plan-v2.json
```

계획 자문(`plan`) 및 대안 시각(`alt`) 요청:

```bash
ntg-vnext plan --ledger .ntg/ledger.json --task "How should we structure verification for the health endpoint?"
ntg-vnext alt --ledger .ntg/ledger.json --milestone m1 --task "Challenge our current diagnosis of the failing endpoint"
```

### 공식 하위 에이전트 (대화형 직접 세션)

제공자가 `agy`이고 `NTG_SUBAGENTS`를 설정하지 않으면 대화형 직접 세션에서 Bobcat, Strix Halo, Piledriver는 공식 하위 에이전트를 사용합니다. AGY 시작 전에 쉼표로 구분한 목록을 지정하면 해당 역할만 허용하며, 빈 문자열이면 `agy --print`를 유지합니다. Studio와 `auto`의 경로는 그대로입니다. 공식 호출이 실패해도 CLI로 재시도하지 않습니다. 등록 파일, Stop 기록과 대화 로그는 로컬 증거이며 같은 사용자 권한으로 모두 수정하면 감지할 수 없습니다.

원장마다 공식 호출을 허용한 첫 AGY 직접 `begin`에서만 `agy --version`을 한 번 확인합니다(제한 시간 5초). 성공하면 Zen과 Instinct는 기존 CLI를 사용합니다. 실행 파일이 없거나 확인에 실패하면 Zen은 공식 Gemini 4 Carbon High 하위 에이전트로 검수하고 Instinct는 건너뜁니다. 해당 `begin`만 표준 오류에 “Install the agy CLI to use Zen with Sonnet 5.5 High.”를 한 번 출력합니다. `status`, 복구 및 다음 마일스톤은 안내 없이 기존 결정을 재사용합니다. CLI 설치는 새 원장부터 반영됩니다. 역할 목록을 지정했다면 `zen`을 포함해야 이 하위 에이전트를 허용합니다.

`submit`, `finish-halo` 또는 검수 재시도 결과가 `ZEN_REVIEW_NEEDED`이면 `invoke_subagent` 인자를 그대로 전달한 뒤 `ntg-vnext review --ledger .ntg/ledger.json --review-id ID --conversation-id CHILD`를 실행하세요. `WAITING_FOR_STOP`이면 같은 ID로 이 명령만 반복합니다. 검증된 GO만 인정합니다.

`status`는 원장 옆에 기록된 마지막 경량 실행의 작업, 결과, 변경 파일, 검수 판정, 모델 및 시간을 보여 줍니다. Track L 완료는 원장의 위임 기록이 아닙니다. 로그 끝이 손상되면 경고를 별도로 표시하며 원장이 없으면 디렉터리를 만들지 않고 종료 코드 1을 반환합니다.

`begin` 이후 원하는 경우에만 `ntg-vnext assist --ledger .ntg/ledger.json --role bobcat --task "Implement the approved scope"`로 도움을 요청합니다(자문은 `--role piledriver`). 응답의 `invoke_subagent` 인자를 그대로 전달하고 같은 원장에서 `assist --role ROLE --request-id ID --conversation-id CHILD`로 마칩니다. 제출 전 결과를 확인하세요. `submit`이 `HALO_REVIEW_NEEDED`를 반환하면 지시된 호출 후 `ntg-vnext finish-halo --ledger .ntg/ledger.json --review-id ID --conversation-id CHILD`를 사용합니다. 공식 호출을 사용할 수 없거나 실패하면 도우미가 명확한 오류를 반환합니다. 하위 ID를 생략해 `agy --print` 경로로 전환하지 마세요. 특정 역할에 `agy --print`를 쓰려면 AGY 시작 전 `NTG_SUBAGENTS`에 해당 역할을 제외한 명시적 목록을 지정하거나 모든 역할을 끄려면 빈 문자열로 설정하세요. 공식 하위 에이전트를 사용하지 않는 `--provider auto`를 선택해도 됩니다. 부분 수정은 먼저 확인하세요. 검수 판정을 대신 전달하지 마세요.

하위 `status`가 실패 상태(`BLOCKED`, `NEEDS_INSPECTION`, `NEEDS_DEEP`, `REROUTE_REQUIRED`, `FAILED`, `ERROR`, `COMPLETED`, `INVALID_WORKER_RESULT`, `NO-GO`, 취소 상태 또는 `PLANNING_*`)이면 `verdict`가 `ACCEPT`이고 모든 바인딩이 일치해도 모든 경로에서 Halo 영수증은 실패한 검토입니다. 네이티브 `agy --print`와 제공된 영수증도 예외가 아니며, 실행은 종료 코드 2, `verified:false`, Zen 호출 없음, 승인 없음, 완료 없음으로 멈춥니다.

하위 에이전트의 메시지가 Stop 기록보다 먼저 도착할 수 있습니다. 최대 5초 후 `WAITING_FOR_STOP`이 나오면 같은 ID로 같은 완료 명령을 다시 실행하세요. 새 에이전트를 호출하거나 ID를 생략하지 마세요.

최종 메시지에는 JSON 객체 하나만 씁니다. JSON 코드 블록 하나로 감싸도 됩니다. 뒤에는 빈 줄이나 각 줄에 하나씩 독립된 `file://` 마크다운 링크만 허용합니다. `assist`는 작업자 보고서를 자동 제출하지 않으므로 직접 확인하세요. 해당 도구 호출을 훅이 차단했다는 오류 행이 있으면 `refused_calls`에 기록합니다. 나머지 호출은 모두 권한 재검사를 통과해야 합니다. 거부 기록 파일만으로는 충분하지 않습니다. 거부된 호출 때문에 증거가 빠지지 않았는지 확인하세요.

## Google AI Studio와 할당량 소진 시 전환

`--provider` 또는 `NTG_PROVIDER`로 `agy`(기본값), `google-ai-studio`, `auto` 중 하나를 선택합니다. 다른 값은 `UNKNOWN_PROVIDER`로 거부합니다. `ntg-vnext`, `scripts/runner.mjs`, `scripts/ntg-command.mjs`의 실행 명령에서 지원하며 `graph`에는 적용하지 않습니다.

```bash
GOOGLE_AI_STUDIO_API_KEY="your-key" ntg-vnext run --ledger .ntg/ledger.json --all --provider google-ai-studio
GOOGLE_AI_STUDIO_API_KEY="your-key" ntg-vnext run --ledger .ntg/ledger.json --all --provider auto
GOOGLE_AI_STUDIO_API_KEY="your-key" NTG_PROVIDER=auto node scripts/ntg-command.mjs run --all
# 또는: node scripts/ntg-command.mjs resume --provider auto
```

`GOOGLE_AI_STUDIO_API_KEY`를 먼저 읽고 없으면 `GOOGLE_API_KEY`를 사용합니다. Google AI Studio REST API에 `?key=`로 전달하며 결과, 오류, 도구 출력, 로그, 텔레메트리와 원장에서는 원문과 URL 인코딩 값을 가립니다.

### 역할별 모델 설정

Steamroller, Piledriver, Strix Halo, Zen, Instinct와 기존 원장의 Bulldozer는 `gemini-2.5-pro`, Bobcat `full`은 `gemini-2.5-flash`, 제한된 Bobcat과 기존 원장의 Jaguar/Puma는 `gemini-2.5-flash-lite`가 기본입니다. Navi는 전용 HOME과 `cu` MCP가 필요해 Studio에서 지원하지 않습니다(`STUDIO_ROLE_UNSUPPORTED`).

다음 순서로 먼저 지정된 값을 씁니다.

1. `opts.studioModel` / `opts.model` / `opts.modelOverride`
2. 역할별 `NTG_STUDIO_MODEL_<ROLE>`(예: `NTG_STUDIO_MODEL_STRIX_HALO`)
3. `NTG_STUDIO_MODELS_JSON`의 역할별 항목
4. `NTG_STUDIO_MODEL`
5. `NTG_STUDIO_MODELS_JSON`의 `default` 또는 `*`
6. `.ntg/studio-models.json` 또는 `NTG_STUDIO_CONFIG_PATH`가 가리키는 파일의 역할별 항목
7. 같은 파일의 `default` 또는 `*`
8. 내장 기본값

설정 파일과 일회성 지정 예시:

```json
{
  "default": "gemini-2.5-flash",
  "bobcat": "gemini-2.5-pro",
  "strix-halo": "gemini-2.5-pro"
}
```

```bash
GOOGLE_AI_STUDIO_API_KEY="your-key" NTG_STUDIO_MODEL_BOBCAT=gemini-2.5-pro ntg-vnext run --ledger .ntg/ledger.json --provider google-ai-studio
```

### 도구 권한과 전환 조건

모델을 바꿔도 권한은 늘지 않습니다. 자문 역할과 Halo는 파일과 디렉터리를 읽습니다. Bobcat은 `read_only`에서 읽기와 검색, `no_shell`에서 명령 없이 편집, `full`에서 검사된 명령 실행까지 가능합니다. Bobcat은 위임할 수 없습니다. Zen은 읽기 전용 검증 명령만 실행합니다. Steamroller는 Navi를 제외한 지원 역할에 위임할 수 있습니다. Studio는 역할, 경로와 위임 범위를 확인합니다. 모든 턴, 검사, 명령과 위임에 하나의 시간 제한을 적용합니다. 편집·셸 호출은 Python 훅이 거부하거나 시간 초과, 비정상 종료, 잘못된 응답을 내면 실행하지 않습니다.

- 키가 있고 실행 전 모델을 찾지 못한 경우 `auto`는 지원 역할을 Studio로 보낼 수 있습니다. 제외 모델, 잘못된 재정의, 테스트 중 실행 금지, 권한 위반은 예외입니다. `studioFallback: true`만으로는 이 경로를 쓰지 않습니다. 실행 전에는 `fallback_from`과 `fallback_reason`만 남고 `fallback_from_slug`는 없습니다.
- 실행 후 `RESOURCE_EXHAUSTED` 또는 `ARGON_QUOTA_EXHAUSTED`가 발생하면 `auto` 또는 `studioFallback: true`에서 부작용이 없는 읽기 전용 역할만 자동으로 다시 실행합니다(`read_only` Bobcat 포함). 그 외에는 인계가 필요합니다. 파일과 원장을 확인한 뒤 `--provider google-ai-studio`로 재개하세요.

## 크래시 복구 및 상태 스냅샷

Linux에서 프로세스가 비정상 종료되어 PID+토큰이 기록된 `.ntg/ledger.json.lock`이 남았을 때는 소유자 종료 확인 후 복구할 수 있습니다:

```bash
ntg-vnext recover --ledger .ntg/ledger.json --evidence "Observed the previous supervisor exit during milestone execution"
```

읽기 전용 진행 보기(`ntg-dag`, `ntg-state-snap`):

```bash
ntg-dag --ledger .ntg/ledger.json --width 80 --no-color
ntg-state-snap --ledger .ntg/ledger.json
node scripts/ntg-command.mjs graph
```

내장 fixture 미리보기:

```bash
ntg-dag --ledger tests/fixtures/dag-view/all-states.ledger.json --width 80 --no-color
```

안전 가드는 [내부 동작](internals.md)과 [Git 읽기와 Git LFS 예외](architecture.md#git-읽기와-git-lfs-예외)를 참고하세요.

## 설치 세부 사항

CLI를 통한 플러그인 등록에는 Node.js 18+, PATH에 있는 Antigravity CLI(`agy`) >= 1.3.0과 모델 접근 권한이 필요합니다. 위의 GUI 전용 경로는 등록 후 실행 시점에 적용됩니다. npm 11 이하, npm 12 이상의 `--allow-scripts`, Bun의 `--trust`, 일회성 설치와 GitHub 스크립트는 [설치 방법](README.md#설치-방법)을 참고하세요. 전역 설치 후 `postinstall`이 생략되면 `ntg`, `native-gravity` 또는 `ntg-vnext`를 한 번 실행하여 등록하세요. 설치 프로그램은 먼저 `agy plugin list --json`으로 목록을 확인합니다. `native-gravity`가 있으면 비활성 상태여도 제거하고, 없으면 바로 설치합니다. 설치 후 활성 상태를 검사합니다. 목록 조회나 해석 또는 기존 플러그인 제거에 실패하면 중단합니다. Bun에서는 이후 업데이트를 위해 두 패키지를 전역 `trustedDependencies`에 추가합니다.

[현재 버전과 검증 범위](status.md)를 확인하세요. 원장 잠금은 한 번에 한 세션만 소유하며 Linux의 PID·토큰 기반 복구에는 `/proc`과 Python `os.pidfd_open`이 필요합니다.

## 문제 보고

```bash
ntg-report-issue --ledger .ntg/ledger.json
```

원장 진행 상태를 바꾸지 않고 민감 정보를 가린 진단 보고서(`issue-preview.md`)를 로컬에서 미리 봅니다.

`/ntg`의 도우미(`ntg-command`)는 실패 시 가상 터미널에서도 동의를 묻지 않고 표준 오류에 보고 방법만 출력합니다. AGY 모델이 입력한 응답은 사용자의 동의가 아닙니다. `ntg-vnext`를 대화형 터미널에서 직접 실행하면 `CI`가 있거나 `NTG_NO_REPORT_PROMPT=1`인 경우를 제외하고 보고 여부를 물을 수 있습니다. `y` 또는 `yes`를 입력하면 미리보기 파일을 만들고 출력합니다. GitHub 게시 확인에서 별도로 `yes`를 입력해야 제출을 시작합니다.

## 관련 문서

[조직도](architecture.md) · [내부 동작](internals.md) · [Navi](../navi/README.md) · [설계 명세](../specs/ntg-2.0-architecture-contract.md) · [상태](status.md) · [버전 정책](../versioning.md)
