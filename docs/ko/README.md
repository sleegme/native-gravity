# Native Gravity (NTG)

[![XERJ Corpus Hub contributor](https://hub.xerj.org/contributors/sleegme/badge.svg)](https://hub.xerj.org/contributors/sleegme)

[English](../../README.md)

## NTG란?

Native Gravity는 Antigravity CLI(`agy`) 플러그인입니다. `/ntg <할 일>`로 시작하고 독립 검수나 무인 실행이 필요하면 함께 알려 주세요.

기존 원장이 없고 별도 실행이나 검수를 요청하지 않은 명확한 작업은 현재 대화에서 직접 수정하고 테스트합니다. 원장, 독립 판정, 자동 재개는 없습니다. 범위가 불분명하면 먼저 확인하고, 파괴적인 작업에는 허락을 받습니다. 검수를 원하면 계획을 승인하고 원장을 초기화한 뒤 수정 전에 `begin`, 수정 후에 `submit`을 사용합니다. 위험하거나 명시적으로 위험도를 높인 마일스톤에만 Halo가 필요합니다.

## 누가 결과를 확인하나요?

- **무인 실행:** Bobcat이 구현, 중단된 보고 복구, 수정을 맡습니다. 컨트롤러가 검사를 실행하고 Strix Halo를 호출합니다. Track L은 유효한 Halo 승인이 필요하며 위험도가 높아질 때만 Zen을 호출합니다. 원장을 쓰는 S는 조건부로, M은 모든 마일스톤에서 Halo 검토를 받습니다.
- **최종 검수:** Zen은 수정하지 않고 S/M의 전체 결과를 마지막에 한 번만 확인합니다. 초반 실수가 늦게 발견될 수 있습니다. 기존 원장은 이전 절차와 역할을 유지합니다.
- **권한:** 모델을 바꿔도 권한은 늘지 않습니다. [조직도와 훅의 한계](architecture.md)에서 Bobcat의 세 권한 수준, 사용자의 워크플로 도구가 검사되지 않는 경우와 훅 실패 시 동작을 확인하세요.

## 설치 방법

Node.js 18+와 Antigravity CLI(`agy`) >= 1.3.0이 필요합니다.

### 전역 설치 (`postinstall`로 `agy` 플러그인 자동 적용)

- **npm (11 이하):**

  ```bash
  npm i -g native-gravity
  # 또는: npm i -g @sleeg/ntg
  ```

- **npm 12+** (보안 정책 `allowScripts`로 인해 기본적으로 `postinstall`이 차단됨):

  ```bash
  # 설치 시 postinstall 1회 허용
  npm i -g --allow-scripts=native-gravity native-gravity
  # 또는 @sleeg/ntg 설치 시
  npm i -g --allow-scripts=native-gravity,@sleeg/ntg @sleeg/ntg

  # 선택: 이후 전역 업데이트에서도 계속 허용해 두려면
  npm config set allow-scripts=native-gravity --location=user
  ```

- **Bun** (`--trust` 없이는 `postinstall`이 차단됨):

  ```bash
  bun add -g --trust native-gravity
  # 또는: bun add -g --trust @sleeg/ntg
  ```

> **옵션 없이 설치해서 `postinstall`이 건너뛰어진 경우**(`--allow-scripts` 없는 npm 12+ 또는 `--trust` 없는 `bun add -g`): 설치 후 `ntg`(또는 `native-gravity` / `ntg-vnext`)를 1회 실행하면 `agy` 플러그인이 자동으로 등록되고, Bun의 전역 `trustedDependencies`에도 `native-gravity`와 `@sleeg/ntg`가 함께 기록됩니다.

### 일회성 실행 또는 GitHub 직접 설치

전역 설치 없이 `npx` / `bunx`로 실행하거나, `curl` 및 `irm` 설치 스크립트를 사용할 수도 있습니다(GitHub에서 직접 다운로드하므로 PATH에 `npm`이나 `npx`가 없어도 Node.js 또는 Bun만 있으면 바로 실행됩니다).

```bash
npx --yes native-gravity
```

```bash
bunx native-gravity
```

```bash
curl -fsSL https://raw.githubusercontent.com/sleegme/native-gravity/v2.2.0/scripts/install.sh | sh
```

```powershell
irm https://raw.githubusercontent.com/sleegme/native-gravity/v2.2.0/scripts/install.ps1 | iex
```

`ntg update`는 기존 설치(npm, Bun, curl, irm)를 최신 릴리스로 업그레이드하고 이전 -> 새 버전을 출력합니다.

## 사용 방법

`agy` 세션에서 다음과 같이 입력합니다:

```text
/ntg <할 일>
```

검수형 또는 무인 S/M 작업은 먼저 계획을 승인합니다. 기록된 마일스톤 그래프를 보려면 다음을 입력하세요.

```text
/ntg graph
```

직접 Google AI Studio 또는 하이브리드 페일오버 모드를 사용하려면 `--provider <agy|google-ai-studio|auto>` 옵션을 지정하거나 `NTG_PROVIDER=auto` 및 `GOOGLE_AI_STUDIO_API_KEY=...` 환경 변수를 설정하세요(역할별 모델 매핑과 페일오버 규칙은 [docs/usage.md](usage.md) 참고).

[사용법](usage.md) · [조직도](architecture.md) · [검증 기록](status.md)

## 라이선스

NTG는 [MIT + NO CLAUDE (MITNC-1.0)](../../LICENSE) 조건으로 소스 코드를 공개합니다.
독립 사용자는 자신의 작업에 Claude를 포함한 어떤 도구든 사용할 수 있습니다.
제2조는 Anthropic과 조항에 명시된 대상에 사용 권한을 부여하지 않습니다.
재배포 시에도 이 제외 조항을 유지해야 합니다. 기존 MIT 배포본은 MIT 조건을 따릅니다.

### MITNC를 채택한 이유

NTG에서는 개발자가 계획, 구현, 검토를 각각 어떤 모델에 맡길지 선택합니다.
저는 이 선택권을 지키고 싶습니다. Anthropic은 [2026년 12월 발표한 정책](https://www.anthropic.com/news/expanding-safeguards-ai-research)에서
공개 모델의 일부 LLM 연구 역량을 제한하면서 내부 연구 모델에는 같은 제한을 적용하지 않았습니다.
저는 이 차이에 반대한다는 뜻으로 MITNC를 채택했습니다.

> Anthropic은 자사의 기술에 대한 접근을 제한할 권리를 유보합니다.
>
> **저 역시 그럴 권리가 있습니다.**

[채택 배경과 출처](../WHY-MITNC.md#한국어) · [English](../WHY-MITNC.md)
