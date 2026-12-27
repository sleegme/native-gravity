# 상태

[English](../status.md) · [사용법](usage.md) · [내부 동작](../internals.md)

- **Native Gravity**: 2.2.0
- **상태**: NTG 2.0 (Season 2). [조직도](architecture.md)를 참고하세요.
- **호환성**:
  - 호스트 `agy models` 카탈로그 확인 완료 (AGY 1.5.23: `gemini-4-neon-{low,medium,high,xhigh}`, `gemini-4-carbon-{low,medium,high}`, `gemini-4-hydrogen-{low,medium,high,xhigh}`, `claude-opus-5-5-{low,medium,high}`, `claude-sonnet-5-5-{low,medium,high}`)

버전 규칙과 라이프사이클 단계는 [Versioning Policy](../versioning.md)에 정리되어 있습니다.

## 현재 동작하는 기능 (NTG 2.0)

- **일반 작업**은 현재 대화에서 수정하고 테스트합니다. 원장, 독립 판정, 자동 재개가 없습니다.
- **검수형 작업**은 현재 대화에서 `begin`과 `submit`을 사용합니다. 위험하거나 명시적으로 위험도를 높인 마일스톤만 Halo 검토가 필요합니다.
- **무인 실행**에서는 Bobcat이 구현, 보고 복구, 수정을 맡습니다. Halo는 L과 M의 모든 마일스톤에서 필수이고 S에서는 조건부입니다. Zen은 S/M의 완성된 결과를 한 번만 판정하고 L은 위험도가 높아질 때만 판정합니다. 초반 실수를 늦게 발견할 수 있습니다. 기존 원장은 이전 역할과 검수 절차를 유지합니다.
- **권한과 분리된 `ModelRouter`:** `src/core/model-router.mjs`는 Steamroller `Gemini 4 Neon Medium -> Gemini 4 Carbon Medium`, Piledriver `Gemini 4 Carbon High`, Zen/Navi `Gemini 4 Carbon` 폴백(`gemini-pro-orchestrator-g1-pro`·`gemini-pro-orchestrator-neon` 기본 제외) 등 역량 라우팅만 수행하며 불변 역할 권한은 절대 확장하지 않습니다.
- NTG 역할마다 허용 도구가 정해져 있습니다. Bobcat은 배정에 따라 읽기 및 검색, 셸 없는 편집, 검사된 명령 실행 중 한 수준으로 작동합니다.
- **Tactical/Material Replan 및 1.x 호환성:** `LedgerKernel`은 Tactical/Material replan 모두에서 `plan_version`을 증가시키고 이전 판정을 `STALE` 처리하며, 소유자 토큰 락(`src/core/lock-manager.mjs`), 복구 안전 상한(`max_recovery_retries = 3`), 1.x `ledger.json`·`plan.json`·`plugin.json` 라운드트립 호환(`src/core/v1-compat.mjs`)을 보장합니다.
- Studio 기본값, 권한과 할당량 소진 시 재실행 규칙은 [사용법](usage.md)을 참조하세요. Navi는 네이티브 실행만 가능합니다.

## 한계와 알려진 경계

- **오프라인 결정론적 테스트 vs 라이브 모델 실행:** 기본 JS/Python 스위트는 `SKIP_LIVE_TESTS=1` 환경에서 모의(mock) 검증으로 실행되며, 실제 모델 종단 간 실행에는 명시적 `NTG_LIVE_TESTS=1` 설정과 `agy` 모델 쿼터가 필요합니다.
- **Linux 크래시 복구:** PID+토큰 기반 고아 실행기 정리는 Linux `/proc` 및 Python `os.pidfd_open`에 의존합니다. `.ntg/ledger.json.lock`은 한 세션만 소유합니다.
- NTG가 시작한 역할에는 `hooks/shell-safety-guard.py`가 매 도구 호출 전에 허용 목록을 적용합니다. `run_workflow`, `swarm`과 알 수 없는 도구는 거부합니다. `agy -p`에서는 에이전트의 `tools:` 목록만으로 권한을 제한할 수 없습니다. 사용자의 원래 대화는 도구를 그대로 쓰며 `run_workflow`가 `.ntg/ledger.json` 같은 보호 파일을 건드리는지 검사하지 않습니다. 권한 훅은 내부 예외를 거부로 처리합니다. 다만 사용자 또는 작업 공간 훅이 비정상 종료되거나 시간 제한을 넘기거나 `python3`가 없어 시작하지 못하면 AGY는 도구 호출을 계속할 수 있습니다.
- Windows 텔레메트리 잠금은 모의 테스트만 했으며 실제 Windows에서는 실행하지 않았습니다. Antigravity 앱과 IDE에서도 검증하지 않았습니다.

## 검증 범위

오프라인 JS + Python 스위트(`SKIP_LIVE_TESTS=1 node --test tests/*.mjs` + `python3 -m unittest discover -s tests -p 'test_*.py' -v`)가 다음을 검증합니다:

- `ModelRouter` 정책 해석, 카탈로그 세션 캐싱, 기본 오케스트레이터 제외 및 `AuthorityExpansionError` 강제 (`tests/test_model_router.mjs`, `tests/test_runner_spike.mjs`)
- `LedgerKernel`, `LightweightLog`, 토큰 기반 `lock-manager`, Halo 신선도/무효화 바인딩, Tactical/Material replan, 1.x 파일 라운드트립 호환 (`tests/test_ledger.mjs`, `tests/test_ledger_guard.mjs`, `tests/test_v1_compat_roundtrip.mjs`)
- `hooks/shell-safety-guard.py`, `hooks/zen-shell-guard.py`, `hooks/telemetry-guard.py` 및 Hydrogen 역할 전용 `agent-lib-snaps` 로컬 스킬 첨부를 포함한 Model-Aware Harness Layers 1–3 (`tests/test_shell_safety_guard.py`, `tests/test_zen_shell_guard.py`, `tests/test_telemetry_guard.py`, `tests/test_harness.mjs`)
- `SteamrollerController`, `TrackRunner`, `MinimalSpine`/`SteamrollerSpine`, `ntg-vnext` 런타임 및 CLI 전이 (`tests/test_spine.mjs`, `tests/test_ntg_vnext.mjs`)
- Google AI Studio 역할별 모델 설정, 가드 기반 `functionDeclarations`/`functionCall` 도구 어댑터, `studio-runner` 자격 증명 마스킹 및 하이브리드 AGY 쿼터 페일오버 (`tests/test_studio_config.mjs`, `tests/test_studio_tool_adapter.mjs`, `tests/test_studio_runner.mjs`)
- 직접 제출, 통합 검수와 실제 훅 등록 확인(`tests/test_direct_submission.mjs`, `tests/test_final_gate.mjs`, `tests/test_tool_allowlist.mjs`)

## 과거 이력 기록 (1.x)

AGY 1.3.3/1.3.6 기반의 1.x 검증 이력은 `.omo/evidence/`에 보존되어 있으며, NTG 2.0에서는 Excavator 및 `hooks/budget-guard.py` 경로가 완전히 제거되었습니다.
