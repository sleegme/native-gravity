# 아키텍처 (NTG 2.0)

[English](../architecture.md) · [사용법](usage.md) · [내부 동작](internals.md)

## 설계 의도

Steamroller가 요청을 받습니다. 원장을 쓰는 작업에서는 컨트롤러와 `LedgerKernel`이 순서, 증거 기록, 복구와 재개를 맡습니다. 전문 역할끼리 서로 호출하지 않습니다.

Season 2 공식 명세는 [specs/ntg-2.0-architecture-contract.md](../specs/ntg-2.0-architecture-contract.md)이며 `feat/ntg-2.0.0`에서 기존 [specs/vnext-architecture-contract.md](../specs/vnext-architecture-contract.md)를 대체합니다.

## 조직도와 실행 경로

```text
/ntg → Steamroller
  일반 작업       현재 대화에서 수정·테스트 → 결과 보고
  검수형 S/M     [begin → 현재 대화에서 수정·테스트 → submit → 검사 → 위험할 때만 Halo] × 마일스톤 수 → Zen
  무인 실행       필요하면 컨트롤러가 Piledriver에 계획 자문 요청
    L            Bobcat → 유효한 Halo ACCEPT → 위험도가 높아질 때만 Zen
    S            Bobcat → 검사 → 조건부 Halo → Zen
    M            [Bobcat → 검사 → 유효한 Halo ACCEPT] × 마일스톤 수 → Zen
```

화살표는 위임 권한이 아니라 실행 순서입니다. 일반 작업에는 원장, 독립 판정, 자동 재개가 없습니다. Track L은 `.ntg/lightweight-runs.jsonl`에 `HALO_LIGHTWEIGHT`로 기록합니다. S/M은 계획 승인 후 `.ntg/ledger.json`을 사용합니다(`ZEN_DURABLE`). 전술적 재계획은 전략을 바꾸며, 중요한 변경에는 다시 승인이 필요합니다. 둘 다 이전 판정을 무효화합니다.

무인 M에서는 Halo가 승인해야 다음 마일스톤으로 넘어갑니다. Zen은 끝에 한 번만 통합 결과를 모든 인수 기준과 대조합니다. 초반 실수를 뒤늦게 발견할 수 있습니다. 수정 가능한 반려 사유는 해당 마일스톤에 연결하며, 수정 후 컨트롤러가 검사와 필요한 검수를 다시 요청합니다. 최종 검수만 남았다면 구현을 반복하지 않고 재개합니다.

새 영구 원장에는 `execution_policy`가 `bobcat-final-gate-v1`로 기록됩니다. 이 표시가 없는 기존 원장은 이전 역할(Bulldozer, Jaguar, Puma)과 마일스톤별 Zen 검수를 유지합니다. 재개할 때 자동 변환하지 않습니다.

## 모델 역량(Capability)과 권한(Authority)의 분리

`ModelRouter`가 모델을 바꾸더라도 역할의 권한은 넓어지지 않습니다.

- **Steamroller** (`Gemini 4 Neon Medium -> Gemini 4 Carbon Medium`; `gemini-pro-orchestrator-g1-pro`·`gemini-pro-orchestrator-neon`는 기본 라우팅 제외): 인터랙티브 오케스트레이터 및 `LedgerKernel` 소유자.
- **Piledriver** (`Gemini 4 Carbon High`, `READ_ONLY`): 마일스톤 분해·설계 자문 및 `NEEDS_DEEP` / Tactical·Material replan 제안.
- **Bobcat**만 구현을 맡습니다. 조사에는 `read_only`, 단순 편집에는 `no_shell`(둘 다 Hydrogen Low), 일반 명령 실행까지 필요하면 `full`(Hydrogen Medium)을 씁니다. 어려운 수정에는 같은 권한으로 Neon High를 쓸 수 있습니다. 중단 후 보고서만 복구할 수도 있습니다.
- **Strix Halo**(Neon Medium 또는 High)는 수정 없이 해당 결과의 증거를 확인합니다. 새 작업에서는 컨트롤러만 이 검토를 요청합니다.
- **Instinct** (`Claude Opus 5.5 Low` / 에스컬레이션 시 `Claude Opus 5.5 High`, `READ_ONLY`): 온디맨드 대안 프레이밍(`NEEDS_ALT`) 및 2차 복구 자문.
- **Zen** (`Claude Sonnet 5.5 High`, 쿼터 소진 시 `Gemini 4 Carbon High` 폴백): 독립 최종 검수자입니다. `NTG_ACTIVE_ROLE=zen`에서는 허용 목록에 있는 읽기 전용 검증 명령만 실행할 수 있습니다. 파일 편집과 상태를 변경하는 명령은 차단합니다.
- **Navi** (`Gemini 4 Neon Medium` 실험 / `Gemini 4 Carbon Medium` 레거시 폴백): 전용 `HOME`과 `cu` MCP만 사용하는 격리된 Linux 데스크톱 leaf(`NEEDS_CONFIRMATION` 준수).

## 모델 인식 하네스, 통합 안전 가드, 관측 텔레메트리

하네스는 모델 보정, 역할 지침과 문맥을 제공합니다. 텔레메트리는 관측 기록이며 권한을 부여하지 않습니다. NTG가 시작한 역할에는 `hooks/shell-safety-guard.py`가 매 도구 호출 전에 허용 목록을 적용합니다. `run_workflow`, `swarm`과 알 수 없는 도구는 거부합니다. `agy -p`에서는 에이전트의 `tools:` 목록만으로 권한을 제한할 수 없습니다. 사용자의 원래 대화는 도구를 그대로 쓰며 `run_workflow`가 `.ntg/ledger.json` 같은 보호 파일을 건드리는지 검사하지 않습니다. 권한 훅은 내부 예외를 거부로 처리합니다. 다만 사용자 또는 작업 공간 훅이 비정상 종료되거나 시간 제한을 넘기거나 `python3`가 없어 시작하지 못하면 AGY는 도구 호출을 계속할 수 있습니다.

읽기 전용 Bobcat, Halo, Piledriver, Instinct는 `run_command`로 제한된 검색(`ls`, `rg --files`, grep, 허용된 Git 조회)을 할 수 있습니다. 테스트와 쓰기는 금지됩니다. `no_shell`과 보고서 복구는 명령을 실행할 수 없습니다. 사용자가 구현을 맡길 때는 `full` Bobcat을 사용합니다.

제공자가 `agy`이고 `NTG_SUBAGENTS`를 설정하지 않으면 대화형 직접 세션에서 Bobcat, Strix Halo, Piledriver는 공식 하위 에이전트를 사용합니다. 쉼표로 구분한 목록은 해당 역할만 허용하며, 빈 문자열이면 `agy --print`를 유지합니다. Studio, `auto`, 무인 실행과 Navi의 경로는 그대로입니다. 공식 호출이 실패해도 `agy --print`로 재시도하지 않습니다. 등록 파일, Stop 기록과 대화 로그는 로컬 증거이며 같은 사용자 권한으로 모두 수정하면 감지할 수 없습니다.

원장마다 공식 호출을 허용한 첫 AGY 직접 `begin`에서만 `agy --version`을 한 번 확인합니다(제한 시간 5초). 성공하면 Zen과 Instinct는 CLI를 사용합니다. 실패하면 Zen은 공식 Gemini 4 Carbon High 하위 에이전트로 검수하고 Instinct는 건너뜁니다. 이때 해당 `begin`만 “Install the agy CLI to use Zen with Sonnet 5.5 High.”를 한 번 출력합니다. `status`, 재시도 및 다음 마일스톤에서는 확인과 안내를 반복하지 않습니다. 단일 및 통합 검수의 판정 기준은 바뀌지 않습니다. 완료 명령은 [사용법](usage.md)을 참고하세요.

### Git 읽기와 Git LFS 예외

검색 전용 역할과 대화 로그 재검증에서는 `filter.lfs.clean = git-lfs clean -- %f`, `filter.lfs.smudge = git-lfs smudge -- %f`, `filter.lfs.process = git-lfs filter-process`, `filter.lfs.required = true`만 예외로 허용합니다. 각 정의의 범위가 `system` 또는 `global`이어야 합니다. 필터는 읽기 중에도 프로그램을 실행할 수 있으므로 검토 대상 저장소가 정한 `local`, `worktree` 및 저장소의 `include` 설정은 값이 같아도 거부합니다. `--show-scope`로 범위를 확인할 수 없으면 예외를 허용하지 않습니다. `credential.helper` 등 다른 도우미와 필터도 계속 차단합니다.

구현 세부 사항은 [내부 동작](internals.md), 검증 기록은 [상태](status.md)를 참고하세요.
