# 상태

[English](../status.md) · [사용법](usage.md) · [내부 동작](../internals.md)

- **Native Gravity**: 2.2.0
- **상태**: NTG 2.0 (Season 2 on `feat/ntg-2.0.0`)
- **호환성**:
  - 호스트 `agy models` 카탈로그 확인 완료 (AGY 1.5.23: `gemini-4-neon-{low,medium,high,xhigh}`, `gemini-4-carbon-{low,medium,high}`, `gemini-4-hydrogen-{low,medium,high,xhigh}`, `claude-opus-5-5-{low,medium,high}`, `claude-sonnet-5-5-{low,medium,high}`)

버전 규칙과 라이프사이클 단계는 [Versioning Policy](../versioning.md)에 정리되어 있습니다.

## 현재 동작하는 기능 (NTG 2.0)

- **하이브리드 컨트롤 플레인과 Track L / S / M 라우팅:** `SteamrollerController` (`src/runtime/steamroller-controller.mjs`) 및 `TrackRunner` (`src/runtime/track-runner.mjs`)가 작업을 Track L(`HALO_LIGHTWEIGHT`, `src/core/lightweight-log.mjs`)과 Track S/M(`ZEN_DURABLE`, `src/core/ledger-kernel.mjs`)으로 자율 분류하며, 고위험 Track L 작업은 독립 Zen 검수로 에스컬레이션합니다.
- **역할 구성 정비 및 Excavator 영구 은퇴:** **Bulldozer** (`Gemini 4 Neon High`, 필요 시 `Neon XHigh`) + 온디맨드 **Instinct** (`Claude Opus 5.5 Low` / 에스컬레이션 `Claude Opus 5.5 High`)가 은퇴한 Excavator를 대체합니다(`agents/excavator.md`, `scripts/excavator-agy.mjs`, `hooks/excavator-shell-guard.py` 완전 삭제). **Jaguar**와 **Puma** (`Gemini 4 Hydrogen Low`, #250에서 은퇴한 `3.8 Flash Low` 대체)는 경량 워커 하네스 아래 분리 유지되며, `Hydrogen Low` 한계를 초과하는 작업은 **Bobcat** (`Gemini 4 Hydrogen Medium`)이나 **Bulldozer**로 재라우팅됩니다. `ROLE_POLICY_TABLE` 정책 패밀리가 `Gemini 4 Hydrogen`인 워커 역할(`Bobcat`, `Jaguar`, `Puma`)에는 `composeModelAwareHarness`를 통해 로컬 `.agents/skills/agent-lib-snaps/SKILL.md` 스킬이 자동 첨부됩니다.
- **다중 호출자 Strix Halo 및 Halo/Zen 엄격 분리:** Steamroller, Bulldozer, Bobcat이 통합 `ReviewRequest`로 `strix-halo`를 호출할 수 있으며(`ACCEPT | REVISE | ESCALATE`), `candidate_id_or_run_id`·`reviewed_diff_digest`·`acceptance_criteria_digest`·`plan_version`·`evidence_basis` 변경 시 즉시 `STALE` 처리됩니다. Track S/M에서 Halo `ACCEPT`는 Zen `GO`를 대체할 수 없습니다.
- **권한과 분리된 `ModelRouter`:** `src/core/model-router.mjs`는 Steamroller `Gemini 4 Neon Medium -> Gemini 4 Carbon Medium`, Piledriver `Gemini 4 Carbon High`, Zen/Navi `Gemini 4 Carbon` 폴백(`gemini-pro-orchestrator-g1-pro`·`gemini-pro-orchestrator-neon` 기본 제외) 등 역량 라우팅만 수행하며 불변 역할 권한은 절대 확장하지 않습니다.
- **통합 변경 안전 가드와 관측 우선 텔레메트리:** `hooks/shell-safety-guard.py` 및 `hooks/zen-shell-guard.py`가 셸(`run_command`)과 파일 수정 도구 양쪽에서 보호 경로와 `NTG_ACTIVE_ROLE=zen` 비수정 경계를 우회 마커 없이 강제하며, `hooks/telemetry-guard.py`가 은퇴한 `hooks/budget-guard.py`를 대체합니다.
- **Tactical/Material Replan 및 1.x 호환성:** `LedgerKernel`은 Tactical/Material replan 모두에서 `plan_version`을 증가시키고 이전 판정을 `STALE` 처리하며, 소유자 토큰 락(`src/core/lock-manager.mjs`), 복구 안전 상한(`max_recovery_retries = 3`), 1.x `ledger.json`·`plan.json`·`plugin.json` 라운드트립 호환(`src/core/v1-compat.mjs`)을 보장합니다.
- **Google AI Studio 프로바이더 연동 및 안전한 쿼터 페일오버:** `scripts/studio-runner.mjs` 기반의 하이브리드 프로바이더 라우팅(`--provider <agy|google-ai-studio|auto>` / `NTG_PROVIDER`, 기본값 `agy`), 역할별 모델 해석(`src/core/studio-config.mjs` + `src/core/model-router.mjs`: `steamroller`/`piledriver`/`bulldozer`/`strix-halo`/`zen`/`instinct`는 `gemini-2.5-pro`, `bobcat`/`navi`는 `gemini-2.5-flash`, `jaguar`/`puma`는 `gemini-2.5-flash-lite` 기본값, `NTG_STUDIO_MODEL_<ROLE>`·`NTG_STUDIO_MODELS_JSON`·`NTG_STUDIO_MODEL`·`.ntg/studio-models.json`/`NTG_STUDIO_CONFIG_PATH` 재정의 지원 및 `ROLE_AUTHORITY_TABLE` 권한 분리 유지), `GOOGLE_AI_STUDIO_API_KEY` / `GOOGLE_API_KEY` 원문 및 URL 인코딩 마스킹, 가드 기반 Gemini 함수 호출(`src/core/studio-tool-adapter.mjs`가 `ROLE_AUTHORITY_TABLE`로 `functionDeclarations` 및 모든 `functionCall`을 검증하고 `read_file`/`list_dir`에 워크스페이스 경계 제한을 적용하며, 모든 변경/셸 `functionCall`(`write_file`, `edit_file`, `run_command`)을 `hooks/shell-safety-guard.py` 및 `zen`용 `hooks/zen-shell-guard.py`(`NTG_ACTIVE_ROLE=zen`)에 통과시킴), 안전한 AGY 쿼터 페일오버(`--provider auto`에서 `RESOURCE_EXHAUSTED` / `ARGON_QUOTA_EXHAUSTED` 발생 시 읽기 전용 `piledriver`/`strix-halo`/`jaguar`/`instinct`만 `provider`/`fallback_from` 출처와 함께 투명 페일오버하고 상태 변경/위임 역할 `bulldozer`/`steamroller`/`bobcat`/`puma`/`zen`/`navi`는 `requires_state_aware_handoff: true`로 fail-closed 처리)를 지원합니다.

## 한계와 알려진 경계

- **오프라인 결정론적 테스트 vs 라이브 모델 실행:** 기본 JS/Python 스위트는 `SKIP_LIVE_TESTS=1` 환경에서 모의(mock) 검증으로 실행되며, 실제 모델 종단 간 실행에는 명시적 `NTG_LIVE_TESTS=1` 설정과 `agy` 모델 쿼터가 필요합니다.
- **Linux 크래시 복구:** PID+토큰 기반 고아 실행기 정리는 Linux `/proc` 및 Python `os.pidfd_open`에 의존합니다.

## 검증 범위

오프라인 JS + Python 스위트(`SKIP_LIVE_TESTS=1 node --test tests/*.mjs` + `python3 -m unittest discover -s tests -p 'test_*.py' -v`)가 다음을 검증합니다:

- `ModelRouter` 정책 해석, 카탈로그 세션 캐싱, 기본 오케스트레이터 제외 및 `AuthorityExpansionError` 강제 (`tests/test_model_router.mjs`, `tests/test_runner_spike.mjs`)
- `LedgerKernel`, `LightweightLog`, 토큰 기반 `lock-manager`, Halo 신선도/무효화 바인딩, Tactical/Material replan, 1.x 파일 라운드트립 호환 (`tests/test_ledger.mjs`, `tests/test_ledger_guard.mjs`, `tests/test_v1_compat_roundtrip.mjs`)
- `hooks/shell-safety-guard.py`, `hooks/zen-shell-guard.py`, `hooks/telemetry-guard.py` 및 Hydrogen 역할 전용 `agent-lib-snaps` 로컬 스킬 첨부를 포함한 Model-Aware Harness Layers 1–3 (`tests/test_shell_safety_guard.py`, `tests/test_zen_shell_guard.py`, `tests/test_telemetry_guard.py`, `tests/test_harness.mjs`)
- `SteamrollerController`, `TrackRunner`, `MinimalSpine`/`SteamrollerSpine`, `ntg-vnext` 런타임 및 CLI 전이 (`tests/test_spine.mjs`, `tests/test_ntg_vnext.mjs`)
- Google AI Studio 역할별 모델 설정, 가드 기반 `functionDeclarations`/`functionCall` 도구 어댑터, `studio-runner` 자격 증명 마스킹 및 하이브리드 AGY 쿼터 페일오버 (`tests/test_studio_config.mjs`, `tests/test_studio_tool_adapter.mjs`, `tests/test_studio_runner.mjs`)

## 과거 이력 기록 (1.x)

AGY 1.3.3/1.3.6 기반의 1.x 검증 이력은 `.omo/evidence/`에 보존되어 있으며, NTG 2.0에서는 Excavator 및 `hooks/budget-guard.py` 경로가 완전히 제거되었습니다.
