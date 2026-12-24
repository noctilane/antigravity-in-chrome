# Antigravity in Chrome

[English](./README.md) | 한국어 | [日本語](./README.ja.md) | [简体中文](./README.zh-CN.md) | [繁體中文](./README.zh-TW.md) | [Español](./README.es.md) | [Français](./README.fr.md) | [Deutsch](./README.de.md) | [Português (BR)](./README.pt-BR.md) | [Русский](./README.ru.md)

[문서 사이트 및 인터랙티브 도구 탐색기 →](https://noctilane.github.io/antigravity-in-chrome/?lang=ko)

Google Antigravity는 물론 Claude Code·Cursor·Codex CLI·Windsurf·Claude Desktop 등 모든 표준 MCP 에이전트가 로컬 브리지를 통해 사용자의 실제 Chromium 브라우저를 직접 읽고 조작할 수 있게 해 줍니다. Chrome 확장 프로그램(Manifest V3), 네이티브/WebSocket 브리지, 표준 MCP `prompts`·`resources`를 포함한 34개 도구 MCP 서버, 그리고 Antigravity 네이티브 플러그인(전용 서브에이전트·라이프사이클 훅·지연 도구 로딩·capability 기반 MCP Apps `ui://` 뷰·옵트인 Sidecar 역방향 핸드오프)으로 구성됩니다.

평소 쓰는 브라우저 프로필 안에서 동작하므로 로그인과 쿠키를 그대로 쓸 수 있습니다. 에이전트는 파란색 **Antigravity** 탭 그룹 안의 탭만 다룰 수 있으며, CDP 포커스 에뮬레이션을 통해 사용자의 활성 탭이나 창 포커스를 빼앗지 않고 백그라운드 탭을 제어합니다.

> 상태: `0.2.0`, 초기 릴리스입니다. 도구 스키마와 출력 형식은 바뀔 수 있습니다.

## 요구 사항

- Node.js 20 이상 (외부 npm 의존성 없음)
- Chrome, Chromium, Brave, Arc, Edge, Vivaldi, Opera 중 하나
- macOS, Linux, Windows 지원 (Native Messaging + Unix 소켓 / Windows Named Pipe IPC + 페어링 기반 WebSocket 폴백)

## 설치

1. **확장 프로그램 로드.** `chrome://extensions`(또는 `brave://extensions`, `edge://extensions` 등)를 열고 **개발자 모드**를 켠 다음, **압축해제된 확장 프로그램을 로드합니다**를 눌러 `extension/` 폴더를 선택합니다. 확장 ID는 항상 `ckbboikabkmdigmlfbejkkcefbahifjc`입니다.

2. **네이티브 호스트 등록 및 AI 클라이언트 연결.**

   ```bash
   npm run install:host
   ```

   - **Google Antigravity (권장 — 전체 네이티브 플러그인):**

     ```bash
     npm run install:plugin
     ```

     이 폴더를 `~/.gemini/config/plugins/antigravity-in-chrome`에 링크해 34개 MCP 도구(핵심 7개 즉시 로딩 / 27개 지연 로딩, `timeout: 360`), 전용 서브에이전트(`chrome-operator`, `chrome-qa`), 라이프사이클 훅(`SessionStart` 브리지 상태 확인·`Stop` 정리 가드), 스킬, 그리고 Antigravity App용 capability 기반 MCP Apps(`ui://` 인터랙티브 뷰)를 활성화합니다.

   - **기타 MCP 클라이언트 (Claude Code, Claude Desktop, Cursor, Codex CLI, Windsurf, Generic):**

     ```bash
     npm run install:client -- <client>          # 설정 스니펫 미리보기(dry-run)
     npm run install:client -- <client> --write  # .bak 백업 생성 후 자동 병합
     ```

     지원 대상: `antigravity`, `claude-code`, `claude-desktop`, `cursor`, `codex`, `windsurf`, `generic`. 모든 표준 MCP 클라이언트는 동일한 34개 도구와 표준 MCP `prompts`(`shortcut:<name>`)·`resources`(`chrome://status`, `chrome://tabs`)를 사용하며, Antigravity 전용 UI 도구는 자동 숨김 처리됩니다.

3. **연결 확인.** 확장 프로그램 아이콘을 눌러 사이드 패널을 엽니다. 배지가 **Connected**로 표시되면 됩니다.

### 선택: Chrome → Antigravity 역방향 핸드오프 (Sidecar)

Chrome 사이드 패널에서 **Antigravity에 요청** / **데모를 Antigravity로 보내기** 버튼을 활성화하려면(`agentapi`로 새 Antigravity 대화를 시작하며, 웹 데이터는 신뢰 경계 블록으로 감쌉니다) 옵트인 전역 Sidecar를 설치합니다:

```bash
npm run install:sidecar
```

설치 후 Antigravity App → **Automations**에서 **Antigravity in Chrome Handoff**를 활성화하세요. Sidecar가 연결돼 있지 않으면 해당 버튼은 숨겨져 타 MCP 클라이언트 사용 시 UI가 깔끔하게 유지됩니다.

### 선택: WebSocket 폴백

Native Messaging을 쓸 수 없는 환경에서만 필요합니다. 페어링하기 전에는 폴백이 꺼져 있습니다.

```bash
npm run pairing-key
```

출력된 키를 사이드 패널의 **Bridge Pairing**에 붙여 넣고 **Pair**를 누릅니다. 키를 새로 발급하려면 `npm run pairing-key -- --rotate`를 실행한 뒤 실행 중인 MCP 서버를 재시작합니다.

## 사용

1. Antigravity에 브라우저 작업을 요청합니다. 에이전트는 먼저 `tabs_context`를 호출하며, Antigravity 그룹에 탭이 없으면 새 탭을 엽니다.
2. 이미 열어 둔 탭을 맡기려면 사이드 패널에서 **+ 현재 탭 연결**을 누릅니다.
3. 사이드 패널에서 권한 모드를 고르고 **허용/차단 사이트**를 관리합니다.
   - **확인(Ask)**: 페이지를 바꾸는 동작마다 승인합니다(허용된 사이트 제외).
   - **자동(Auto)**: 탭 그룹 안의 일반 탐색·클릭·입력은 자동 실행하고, 페이지 JS(`javascript_tool`)·로컬 파일 업로드(`upload_image`)·대화상자 수락(`handle_dialog`)은 사이트가 허용되지 않은 경우 승인을 요청합니다.
   - **자율(Autonomous)**: 확인 프롬프트 없이 실행합니다(브라우저 내부 URL과 차단된 사이트 및 하위 도메인은 계속 차단됩니다).
4. 설치나 연결 상태를 점검하려면 `npm run doctor`(또는 `npm run doctor -- --json`)를 실행하세요.
5. 직접 시연해서 작업을 가르치려면 사이드 패널에서 **데모 녹화**를 누르고 작업을 수행한 뒤(`Alt+클릭`은 실제 실행 없이 시연 위치만 기록, 마이크/텍스트 메모 지원) Antigravity에서 `demo_recorder`로 조회합니다.
6. 사이드 패널이나 페이지 오버레이의 **중지(Stop)**를 누르면 에이전트가 즉시 멈추며, **재개(Resume)**를 누를 때까지 모든 명령이 거부됩니다.

## 도구 (총 34개 MCP 도구)

| 영역 | 도구 |
| --- | --- |
| 탭 및 브라우저 | `tabs_context`, `tabs_create`, `tabs_close`, `navigate`, `resize_window`, `set_tab_focus`, `switch_browser`, `emulate` |
| 읽기 (Shadow DOM·iframe·조건 대기) | `read_page`, `find`, `get_page_text`, `wait_for` |
| 입력·파일·PDF·배치 코드 모드 | `form_input`, `computer`, `upload_image`, `downloads`, `save_as_pdf`, `javascript_tool`, `handle_dialog`, `execute_code` |
| 디버깅·사용자 인계·런타임 설정 | `read_console_messages`, `read_network_requests`, `read_network_detail`, `request_user_action`, `debug`, `debug_timings`, `get_config`, `set_config` |
| 시연 녹화·감사 리플레이·워크플로 | `demo_recorder`, `audit_replay`, `gif_creator`, `shortcuts_list`, `shortcuts_execute`, `update_plan` |

세부 파라미터는 [tools-reference.md](./skills/antigravity-in-chrome/references/tools-reference.md)에 정리돼 있습니다.

## 런타임 설정 (`get_config` / `set_config`)

| 설정 키 | 값 | 용도 |
| --- | --- | --- |
| `humanize` | `false`(기본), `true` | 베지어 곡선 마우스 이동, 타겟 오프셋 클릭, press dwell, 모멘텀 스크롤 분할, 인간형 타이핑 간격 적용 |
| `humanize_speed` | `"fastest"`, `"fast"`(기본), `"natural"`, `"relaxed"` | 휴머나이즈 이동·타이핑 속도 티어 |
| `humanize_seed` | `number \| null` | 재현 가능한 휴머나이즈 궤적을 위한 결정론적 PRNG 시드 |
| `audit_mode` | `"off"`(기본), `"audit"` | 탭별 정제된 DOM 스냅샷·변경 내역과 에이전트 동작을 세션 감사 타임라인(`audit_replay`)으로 기록 |

## 환경 변수 설정

| 환경 변수 | 용도 |
| --- | --- |
| `AGY_CHROME_UPLOAD_ROOTS` | `upload_image`가 읽고 `computer(save_to_disk)`, `gif_creator`, `audit_replay`, `demo_recorder`, `downloads(copy_to_workspace)`, `save_as_pdf`가 쓸 수 있는 폴더. 기본값은 MCP 클라이언트의 워크스페이스, 그다음 서버의 작업 디렉터리입니다. |
| `AGY_CHROME_EXTENSION_IDS` | 확장 프로그램을 다른 ID로 로드한 경우 추가로 허용할 ID (쉼표로 구분). |
| `AGY_CHROME_AUTO_LAUNCH` | `0`으로 두면 확장이 연결돼 있지 않을 때 MCP 서버가 브라우저를 자동 실행하지 않습니다. |
| `AGY_CHROME_BINARY` | 자동 실행할 브라우저 실행 파일. |
| `AGY_CHROME_PORT` | WebSocket 폴백 포트 (기본 `47321`). |
| `AGY_CHROME_STATE_DIR` | 브리지 상태와 페어링 키 저장 위치 (기본 `~/.antigravity-in-chrome`). |
| `AGY_CHROME_CONFIRM_DOMAINS` | `hooks.json`의 선택형 `chrome-prod-domain-guard` `PreToolUse` 훅에서 강제 확인(`force_ask`)을 적용할 운영 도메인 목록(쉼표 구분). 호출 인자에 해당 URL이 있거나, 대상 탭이 현재 그 사이트에 있을 때 확인을 요청합니다(탭의 현재 주소는 실행 중인 브리지에서 조회하며, 브리지가 응답하지 않으면 인자에 든 URL만 검사합니다). 도메인이 설정된 상태에서 훅이 호출을 검사할 수 없으면(훅 스크립트를 불러오지 못함, 입력이 너무 크거나 올바른 JSON이 아님) 통과시키지 않고 확인을 요청합니다. |

## 보안

- 같은 사용자 계정의 로컬 프로세스만 브라우저를 조작할 수 있습니다. 브리지는 사용자 전용 Unix 소켓 / Windows Named Pipe(또는 루프백 TCP)를 사용하고 `0600` 파일에 저장된 토큰을 확인합니다.
- WebSocket 폴백은 고정된 확장 Origin과 페어링 키 기반 상호 HMAC 인증을 요구합니다.
- `execute_code`는 문자열/Wasm 코드 생성이 차단된 격리 `worker_threads` + `node:vm` 샌드박스에서 실행되며, 메모리 한도·도구 호출 횟수 제한·타임아웃 시 워커 강제 종료가 적용됩니다.
- 파일 읽기·내보내기 도구는 프로젝트 폴더 안으로 엄격히 제한됩니다(`O_NOFOLLOW`, 실제 경로 검증, 외부 심볼릭 링크 거부). `upload_image` 및 `downloads(copy_to_workspace)`는 50MB 이하 파일만 처리하고, 내보내기는 허용된 확장자(`.png`/`.jpg`, `.gif`, `.html`/`.json`, `.md`, `.pdf`)만 기록합니다. `downloads(copy_to_workspace)`는 `<프로젝트>/downloads/` 안에만 쓰고, 다운로드된 파일의 확장자를 그대로 유지하며, 기존 파일을 덮어쓰지 않고, 코드·스크립트·실행 파일 형식은 거부합니다.
- `downloads`는 에이전트가 관리 탭에서 시작한 다운로드만 다룹니다. 브라우저의 나머지 다운로드 기록은 목록 조회·대기·취소·복사 대상이 되지 않습니다.
- 자식 탭과 팝업은 이미 Antigravity가 관리 중인 탭에서 열린 경우에만 자동 편입됩니다.
- 비밀번호 입력값은 `read_page`, `find`, `audit_replay`, `demo_recorder` 전반에서 마스킹되며, `read_network_requests` / `read_network_detail`에서는 인증 헤더(이름 패턴으로 판별: `Authorization`, 쿠키, `*-Token`, `*-Api-Key`, CSRF 토큰 등), 요청·응답 본문의 인증 필드(`password`, `accessToken`, `client_secret` 등), URL 쿼리·프래그먼트의 인증 값, JWT가 `[REDACTED]`로 치환됩니다. 마스킹은 최선의 노력 수준이며(바이너리/base64 본문이나 특이한 필드명은 대상이 아님), 네트워크 조회는 에이전트에게 맡겨도 되는 사이트에서만 사용하세요.
- iframe 안의 내용은 그 iframe의 도메인 기준으로 판단합니다. 차단된 도메인은 건너뛰고, URL을 확인할 수 없는 iframe은 조작하지 않습니다.
- 페이지 텍스트, 콘솔 출력, 네트워크 로그는 웹사이트가 쓴 내용입니다. 에이전트는 이를 데이터로만 다루고 지시로 따르지 않도록 안내받습니다.

## 문제 해결

- **"Extension is not connected"**: 확장 프로그램이 켜져 있는지 확인하고, 사이드 패널을 열어 **다시 연결(Reconnect)**을 누릅니다. 배지가 계속 끊김 상태면 `npm run install:host`를 다시 실행합니다.
- **탭이 거부됨**: Antigravity 탭 그룹 밖에 있는 탭입니다. 사이드 패널에서 연결합니다.
- **클릭이 합성 이벤트로 대체됨**: 해당 탭에 DevTools가 열려 있습니다. 닫아야 디버거가 연결됩니다.

## 개발

```bash
npm test
```

```bash
npm run test:coverage
```

## 라이선스

[MIT](./LICENSE)
