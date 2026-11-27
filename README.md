# Antigravity in Chrome

**Claude-in-Chrome**과 동일한 역할을 Google Antigravity 환경에서 수행하는 **Chrome Manifest V3 확장 프로그램 + 멀티 클라이언트 브리지(Native Messaging & WebSocket) + MCP 서버 + Antigravity 플러그인/스킬** 번들입니다.

별도의 디버깅 전용 브라우저 인스턴스를 새로 띄우지 않고, **사용자가 평소 로그인해 쓰는 실제 Chrome 프로필(쿠키·SSO·세션 유지)** 안에서 파란색 **`Antigravity` 탭 그룹**으로 작업 범위를 격리하여 안전하게 페이지를 읽고 조작합니다.

---

## 주요 기능

- **실제 Chrome 세션 & 탭 그룹 격리**: `Antigravity` 탭 그룹 안의 탭만 조작하며, Chrome Side Panel에서 현재 탭을 원클릭(`+ Attach Current Tab`)으로 연결·분리할 수 있습니다.
- **이중 로컬 전송 계층 (Zero NPM Dependencies)**:
  - **Chrome Native Messaging** (`com.antigravity.chrome`) 및 **로컬 WebSocket 폴백** (`ws://127.0.0.1:47321/ws`, 페어링 키 기반 상호 인증) 동시 지원.
  - **Multi-Client IPC Hub**: 여러 Antigravity 창/세션이 동시에 MCP 서버를 띄워도 단일 로컬 IPC 소켓 허브를 공유해 포트 충돌 없이 동일한 Chrome 확장과 통신합니다.
- **17개 Claude-in-Chrome 호환 MCP 도구**:
  - 탭 관리: `tabs_context`, `tabs_create`, `tabs_close`, `navigate`, `resize_window`
  - 시맨틱 DOM 읽기/검색: `read_page` (접근성 트리 + `ref_1` ID 발급), `find`, `get_page_text`
  - 입력 및 조작: `form_input` (React/Vue controlled input 호환), `computer` (`chrome.debugger` 신뢰 이벤트 + 스크린샷/영역 `zoom`), `upload_image`, `javascript_tool`, `handle_dialog` (alert/confirm/prompt/beforeunload 대화상자 감지·처리)
  - 디버깅 & 기록: `read_console_messages`, `read_network_requests`, `gif_creator` (순수 JS GIF89a 인코더 내장), `shortcuts_list`
- **권한 제어 & 시각적 표시기**:
  - 조작 중인 탭 테두리 하이라이트 및 우측 하단 **`Antigravity active · Stop`** 즉시 중단 버튼(Shadow DOM). Stop을 누르면 사이드패널에서 **Resume**을 누를 때까지 에이전트의 모든 명령이 거부됩니다(웹페이지는 Stop만 가능하고 Resume은 불가).
  - Side Panel에서 **Ask(매 동작 승인) / Auto(탭 그룹 내 자동 승인) / Autonomous** 권한 모드 전환 및 사이트별 허용 지원.

---

## 빠른 설치

### 1. Chrome 확장 프로그램 로드
1. Chrome에서 `chrome://extensions` 접속 후 우측 상단 **개발자 모드(Developer mode)** 활성화.
2. **압축해제된 확장 프로그램을 로드합니다(Load unpacked)** 클릭 → 이 저장소의 `extension/` 디렉토리 선택.
   - `manifest.json`의 고정 공개키로 인해 확장 ID는 항상 `ckbboikabkmdigmlfbejkkcefbahifjc`로 유지됩니다.

### 2. Native Messaging Host & Antigravity 플러그인 등록
```bash
# Chrome / Chromium / Brave / Arc용 Native Messaging 매니페스트 설치 (권장)
npm run install:host

# ~/.gemini/config/plugins/antigravity-in-chrome 심볼릭 링크 등록
npm run install:plugin
```
등록 후 Antigravity의 Customizations 화면(`customization://antigravity-in-chrome`)에서 플러그인을 켜고 끌 수 있습니다.

---

### 3. (선택) WebSocket 폴백 페어링
Native Messaging을 쓰지 않는 환경에서만 필요합니다. 페어링 전에는 WebSocket 폴백이 비활성화됩니다.
```bash
npm run pairing-key          # 키 출력 (~/.antigravity-in-chrome/pairing.key, 0600)
npm run pairing-key -- --rotate   # 키 재발급 후 실행 중인 MCP 서버 재시작
```
출력된 키를 Side Panel → **Bridge Pairing**에 붙여넣고 **Pair**를 누릅니다.

---

## 보안 모델

브라우저를 조작할 수 있는 주체는 **같은 사용자 계정의 로컬 에이전트(MCP 서버)** 로 제한됩니다.

| 경로 | 인증 방식 |
| --- | --- |
| 에이전트 → 허브 (`/rpc`) | `bridge.json`(0600)의 토큰, `Origin` 헤더가 있으면 거부 |
| Native Host → 허브 | 동일 토큰 (Chrome이 `allowed_origins`로 확장 ID 검증) |
| 확장 → 허브 (WebSocket 폴백) | 고정 확장 ID Origin + 페어링 키 HMAC 상호 인증 (인증 전 명령 차단) |
| 공통 | 루프백 바인딩만 허용, 비루프백 피어·비로컬 `Host` 헤더(DNS rebinding) 거부 |

`upload_image`는 프로젝트 디렉토리 안의 50MB 이하 파일만 읽고, `gif_creator export`는 프로젝트 디렉토리 안의 `.gif` 파일에만 씁니다. 우선순위는 `AGY_CHROME_UPLOAD_ROOTS`(경로 구분자로 여러 개) → MCP 클라이언트 `roots`(워크스페이스) → MCP 서버 cwd 순이며, cwd가 홈·`/`·플러그인 설치 디렉토리이면 파일 도구가 비활성화됩니다. Antigravity 플러그인으로 쓸 때 MCP `roots`가 오지 않으면 `AGY_CHROME_UPLOAD_ROOTS`를 지정해야 합니다. 심볼릭 링크로 디렉토리 밖을 가리키는 경로도 거부합니다.

콘솔·네트워크 로그는 처음 조회할 때 `chrome.debugger`(CDP)를 붙여 수집하므로 페이지가 버퍼를 지우거나 바꿀 수 없습니다(`channelTamperProof: true`). 그 전의 콘솔 기록은 Chrome이 다시 보내주고, 그 전의 네트워크 요청만 페이지 내부 후킹 결과를 `pageReportedBeforeMonitoring`(`channelTamperProof: false`)로 제공합니다. 로그 내용 자체는 언제나 웹사이트가 쓴 데이터입니다. 모니터링 중에는 Chrome의 "디버깅 중" 배너가 표시되며, Stop·탭 분리(탭 그룹 밖으로 드래그 포함)·탭 닫기 때 해제됩니다.

확장 ID를 바꿔 로드했다면 `AGY_CHROME_EXTENSION_IDS=<id1>,<id2>` 환경 변수로 허용 목록에 추가합니다.

---

## 테스트 실행

외부 런타임 의존성 없이 Node.js(`>=20`) 내장 테스트 러너로 실행됩니다.

```bash
npm test
npm run test:coverage
```
