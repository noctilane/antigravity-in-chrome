# Antigravity in Chrome

[English](./README.md) | 한국어

Google Antigravity가 사용자의 실제 Chrome 브라우저를 읽고 조작할 수 있게 해 줍니다. Claude in Chrome과 같은 역할입니다. Chrome 확장 프로그램(Manifest V3), 로컬 브리지, MCP 서버, Antigravity 플러그인과 스킬로 구성됩니다.

평소 쓰는 Chrome 프로필 안에서 동작하므로 로그인과 쿠키를 그대로 쓸 수 있습니다. 에이전트는 파란색 **Antigravity** 탭 그룹 안의 탭만 다룰 수 있습니다.

> 상태: `0.2.0`, 초기 릴리스입니다. 도구 스키마와 출력 형식은 바뀔 수 있습니다.

## 요구 사항

- Node.js 20 이상 (npm 의존성 없음)
- Chrome, Chromium, Brave, Arc 중 하나
- Native Messaging 설치 스크립트는 macOS와 Linux 지원

## 설치

1. **확장 프로그램 로드.** `chrome://extensions`를 열고 **개발자 모드**를 켠 다음, **압축해제된 확장 프로그램을 로드합니다**를 눌러 `extension/` 폴더를 선택합니다. 확장 ID는 항상 `ckbboikabkmdigmlfbejkkcefbahifjc`입니다.

2. **네이티브 호스트와 플러그인 등록.**

   ```bash
   npm run install:host
   ```

   ```bash
   npm run install:plugin
   ```

   첫 번째 명령은 브라우저별 Native Messaging 매니페스트를 설치합니다. 두 번째 명령은 이 폴더를 `~/.gemini/config/plugins/antigravity-in-chrome`에 링크하며, 이후 Antigravity의 Customizations 화면에서 플러그인을 켜고 끌 수 있습니다.

3. **연결 확인.** 확장 프로그램 아이콘을 눌러 사이드 패널을 엽니다. 배지가 **Connected**로 표시되면 됩니다.

### 선택: WebSocket 폴백

Native Messaging을 쓸 수 없는 환경에서만 필요합니다. 페어링하기 전에는 폴백이 꺼져 있습니다.

```bash
npm run pairing-key
```

출력된 키를 사이드 패널의 **Bridge Pairing**에 붙여 넣고 **Pair**를 누릅니다. 키를 새로 발급하려면 `npm run pairing-key -- --rotate`를 실행한 뒤 실행 중인 MCP 서버를 재시작합니다.

## 사용

1. Antigravity에 Chrome 작업을 요청합니다. 에이전트는 먼저 `tabs_context`를 호출하며, Antigravity 그룹에 탭이 없으면 새 탭을 엽니다.
2. 이미 열어 둔 탭을 맡기려면 사이드 패널에서 **+ Attach Current Tab**을 누릅니다.
3. 사이드 패널에서 권한 모드를 고릅니다.
   - **Ask**: 페이지를 바꾸는 동작마다 승인합니다.
   - **Auto**: 탭 그룹 안의 동작은 묻지 않고 실행합니다.
   - **Autonomous**: 묻지 않습니다.
4. 사이드 패널이나 페이지 오버레이의 **Stop**을 누르면 에이전트가 멈춥니다. 사이드 패널에서 **Resume**을 누를 때까지 모든 명령이 거부됩니다.

## 도구

| 영역 | 도구 |
| --- | --- |
| 탭 | `tabs_context`, `tabs_create`, `tabs_close`, `navigate`, `resize_window` |
| 읽기 | `read_page`, `find`, `get_page_text` |
| 입력 | `form_input`, `computer`, `upload_image`, `javascript_tool`, `handle_dialog` |
| 디버깅 | `read_console_messages`, `read_network_requests` |
| 기타 | `gif_creator`, `shortcuts_list` |

파라미터는 [tools-reference.md](./skills/antigravity-in-chrome/references/tools-reference.md)에 정리돼 있습니다.

## 설정

| 환경 변수 | 용도 |
| --- | --- |
| `AGY_CHROME_UPLOAD_ROOTS` | `upload_image`가 읽고 `gif_creator`가 쓸 수 있는 폴더. 기본값은 MCP 클라이언트의 워크스페이스, 그다음 서버의 작업 디렉터리입니다. |
| `AGY_CHROME_EXTENSION_IDS` | 확장 프로그램을 다른 ID로 로드한 경우 추가로 허용할 ID (쉼표로 구분). |
| `AGY_CHROME_AUTO_LAUNCH` | `0`으로 두면 확장이 연결돼 있지 않을 때 MCP 서버가 Chrome을 자동 실행하지 않습니다. |
| `AGY_CHROME_BINARY` | 자동 실행할 브라우저 실행 파일. |
| `AGY_CHROME_PORT` | WebSocket 폴백 포트 (기본 `47321`). |
| `AGY_CHROME_STATE_DIR` | 브리지 상태와 페어링 키 저장 위치 (기본 `~/.antigravity-in-chrome`). |

## 보안

- 같은 사용자 계정의 로컬 프로세스만 브라우저를 조작할 수 있습니다. 브리지는 루프백에만 바인딩하고 `0600` 파일에 저장된 토큰을 확인합니다.
- WebSocket 폴백은 고정된 확장 Origin과 페어링 키 기반 상호 인증을 요구합니다.
- 파일 도구는 프로젝트 폴더 안으로 제한됩니다. `upload_image`는 50MB 이하 파일만 읽고, `gif_creator`는 `.gif` 파일만 씁니다. 폴더 밖을 가리키는 심볼릭 링크는 거부합니다.
- 페이지 텍스트, 콘솔 출력, 네트워크 로그는 웹사이트가 쓴 내용입니다. 에이전트는 이를 데이터로만 다루고 지시로 따르지 않도록 안내받습니다.
- 콘솔·네트워크 로그를 읽으면 Chrome 디버거가 연결되므로, 모니터링 중에는 Chrome의 "디버깅 중" 배너가 표시됩니다.

## 문제 해결

- **"Extension is not connected"**: 확장 프로그램이 켜져 있는지 확인하고, 사이드 패널을 열어 **Reconnect**를 누릅니다. 배지가 계속 끊김 상태면 `npm run install:host`를 다시 실행합니다.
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
