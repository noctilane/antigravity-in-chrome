# Antigravity in Chrome

**Claude-in-Chrome**과 동일한 역할을 Google Antigravity 환경에서 수행하는 **Chrome Manifest V3 확장 프로그램 + 멀티 클라이언트 브리지(Native Messaging & WebSocket) + MCP 서버 + Antigravity 플러그인/스킬** 번들입니다.

별도의 디버깅 전용 브라우저 인스턴스를 새로 띄우지 않고, **사용자가 평소 로그인해 쓰는 실제 Chrome 프로필(쿠키·SSO·세션 유지)** 안에서 파란색 **`Antigravity` 탭 그룹**으로 작업 범위를 격리하여 안전하게 페이지를 읽고 조작합니다.

---

## 주요 기능

- **실제 Chrome 세션 & 탭 그룹 격리**: `Antigravity` 탭 그룹 안의 탭만 조작하며, Chrome Side Panel에서 현재 탭을 원클릭(`+ Attach Current Tab`)으로 연결·분리할 수 있습니다.
- **이중 로컬 전송 계층 (Zero NPM Dependencies)**:
  - **Chrome Native Messaging** (`com.antigravity.chrome`) 및 **로컬 WebSocket 폴백** (`ws://127.0.0.1:47321/ws`, `chrome-extension://` Origin 검증) 동시 지원.
  - **Multi-Client IPC Hub**: 여러 Antigravity 창/세션이 동시에 MCP 서버를 띄워도 단일 로컬 IPC 소켓 허브를 공유해 포트 충돌 없이 동일한 Chrome 확장과 통신합니다.
- **16개 Claude-in-Chrome 호환 MCP 도구**:
  - 탭 관리: `tabs_context`, `tabs_create`, `tabs_close`, `navigate`, `resize_window`
  - 시맨틱 DOM 읽기/검색: `read_page` (접근성 트리 + `ref_1` ID 발급), `find`, `get_page_text`
  - 입력 및 조작: `form_input` (React/Vue controlled input 호환), `computer` (`chrome.debugger` 신뢰 이벤트 + 스크린샷/영역 `zoom`), `upload_image`, `javascript_tool`
  - 디버깅 & 기록: `read_console_messages`, `read_network_requests`, `gif_creator` (순수 JS GIF89a 인코더 내장), `shortcuts_list`
- **권한 제어 & 시각적 표시기**:
  - 조작 중인 탭 테두리 하이라이트 및 우측 하단 **`Antigravity active · Stop`** 즉시 중단 버튼(Shadow DOM).
  - Side Panel에서 **Ask(매 동작 승인) / Auto(탭 그룹 내 자동 승인) / Autonomous** 권한 모드 전환 및 사이트별 허용 지원.

---

## 빠른 설치

### 1. Chrome 확장 프로그램 로드
1. Chrome에서 `chrome://extensions` 접속 후 우측 상단 **개발자 모드(Developer mode)** 활성화.
2. **압축해제된 확장 프로그램을 로드합니다(Load unpacked)** 클릭 → 이 저장소의 `extension/` 디렉토리 선택.
   - `manifest.json`의 고정 공개키로 인해 확장 ID는 항상 `ckbboikabkmdigmlfbejkkcefbahifjc`로 유지됩니다.

### 2. Native Messaging Host & Antigravity 플러그인 등록
```bash
# Chrome / Chromium / Brave / Arc용 Native Messaging 매니페스트 설치 (선택 사항, WebSocket 폴백도 기본 동작)
npm run install:host

# ~/.gemini/config/plugins/antigravity-in-chrome 심볼릭 링크 등록
npm run install:plugin
```
등록 후 Antigravity의 Customizations 화면(`customization://antigravity-in-chrome`)에서 플러그인을 켜고 끌 수 있습니다.

---

## 테스트 실행

외부 런타임 의존성 없이 Node.js(`>=20`) 내장 테스트 러너로 실행됩니다.

```bash
npm test
npm run test:coverage
```
