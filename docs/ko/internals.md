# 내부 동작: 직접 세션과 상태 조회

`agy` 직접 세션에서 `NTG_SUBAGENTS`가 없으면 Bobcat, Strix Halo, Piledriver는 기본적으로 공식 하위 에이전트를 사용합니다. 명시한 목록은 해당 역할만 허용하며, 빈 문자열은 공식 호출을 끕니다. Studio, `auto`, 무인 실행과 Navi의 경로는 바뀌지 않습니다.

새 원장마다 `agy_cli_available`의 초깃값은 `null`입니다. 공식 호출을 허용한 첫 AGY 직접 `begin`이 `agy --version`을 한 번 실행하고(제한 시간 5초) 결과를 불리언으로 저장합니다. 등록 표식이 없는 패키지도 성공한 확인 결과를 그대로 사용해 등록합니다. 이 필드가 없는 이전 원장은 기존 직접 세션의 결정을 재사용하며 기록이 없어도 새로 확인하지 않습니다. `status`와 이후 마일스톤은 확인과 안내를 반복하지 않습니다.

성공하면 Zen과 Instinct는 기존 CLI를 사용합니다. 실패하면 Instinct를 `SKIPPED`로, Zen의 경로·사유·모델을 `official-subagent`, `agy-cli-unavailable`, `gemini-4-carbon-high`로 기록합니다. 해당 `begin`만 표준 오류에 “Install the agy CLI to use Zen with Sonnet 5.5 High.”를 한 번 출력합니다.

`review --review-id ID --conversation-id CHILD`는 등록 정보, Stop 기록, 프롬프트, 모델, 대화 로그와 판정의 대상이 일치하는지 확인합니다. 공식 호출이 실패해도 CLI로 재시도하지 않습니다. 로컬 증거는 같은 사용자 권한으로 모두 변경하면 감지할 수 없습니다.

`status`는 `lightweight-runs.jsonl`에서 계획 기록을 제외한 마지막 Track L 실행을 보여 주며 원장에 저장하지 않습니다. 원장 식별자가 없는 이전 기록은 디렉터리를 기준으로 조회하고 기록되지 않은 항목은 미상으로 표시합니다. [사용법](usage.md) · [아키텍처](architecture.md)

## Git 읽기와 Git LFS 예외

`hooks/zen-shell-guard.py`의 `git_helpers_disabled`는 포함된 설정의 키 이름을 검사한 뒤 Git LFS에 대해 `--show-scope`로 범위를 확인합니다. 허용값은 `filter.lfs.clean = git-lfs clean -- %f`, `filter.lfs.smudge = git-lfs smudge -- %f`, `filter.lfs.process = git-lfs filter-process`, `filter.lfs.required = true`뿐입니다. 덮어쓴 중복 항목도 모두 `system` 또는 `global` 범위여야 합니다. 범위를 확인하거나 해석할 수 없으면 거부합니다. `include`는 호출한 설정의 범위를 따릅니다. 읽기 중에도 저장소가 실행할 프로그램을 정할 수 있으므로 `local`, `worktree` 및 저장소가 포함한 설정은 같은 값이어도 거부합니다. `core.fsmonitor`, `diff.external`, 비표준 `core.pager`, `credential.helper` 등 다른 도우미와 필터도 계속 차단합니다. 대화 로그 재검증에도 같은 기준을 적용합니다.
