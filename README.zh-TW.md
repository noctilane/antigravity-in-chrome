# Antigravity in Chrome

[English](./README.md) | [한국어](./README.ko.md) | [日本語](./README.ja.md) | [简体中文](./README.zh-CN.md) | 繁體中文 | [Español](./README.es.md) | [Français](./README.fr.md) | [Deutsch](./README.de.md) | [Português (BR)](./README.pt-BR.md) | [Русский](./README.ru.md)

[文件網站與互動式工具總覽 →](https://noctilane.github.io/antigravity-in-chrome/?lang=zh-TW)

讓 Google Antigravity 直接讀取並控制你真實的 Chromium 瀏覽器。包含 Chrome 擴充功能（Manifest V3）、本機橋接器、MCP 伺服器，以及 Antigravity 外掛與技能。

它直接運作於你日常使用的瀏覽器設定檔中，保留既有登入狀態與 Cookie。代理程式僅能存取藍色 **Antigravity** 分頁群組內的分頁，並透過 CDP 焦點模擬操作背景分頁，不會搶走你目前使用中的分頁或視窗焦點。

> 狀態：`0.2.0` 早期版本。工具結構與輸出格式仍可能變動。

## 系統需求

- Node.js 20 以上（零外部 npm 相依套件）
- Chrome、Chromium、Brave、Arc、Edge、Vivaldi 或 Opera
- 支援 macOS、Linux、Windows（Native Messaging + Unix Domain Socket / Windows Named Pipe IPC + 配對式 WebSocket 備援）

## 安裝

1. **載入擴充功能。** 開啟 `chrome://extensions`（或 `brave://extensions`、`edge://extensions` 等），開啟**開發人員模式**，點選**載入未封裝項目**並選擇 `extension/` 資料夾。擴充功能 ID 固定為 `ckbboikabkmdigmlfbejkkcefbahifjc`。

2. **註冊原生主機與外掛。**

   ```bash
   npm run install:host
   ```

   ```bash
   npm run install:plugin
   ```

   第一個指令會為已安裝的 Chromium 瀏覽器註冊 Native Messaging 清單（Windows 會寫入 HKCU 登錄機碼）。第二個指令會將此資料夾連結至 `~/.gemini/config/plugins/antigravity-in-chrome`，之後即可在 Antigravity 的 Customizations 畫面中啟用外掛。

3. **確認連線。** 點擊擴充功能圖示開啟側邊欄，狀態徽章顯示 **Connected** 即表示完成。

### 選用：WebSocket 備援

僅在無法使用 Native Messaging 的環境下需要。完成配對前此備援預設停用。

```bash
npm run pairing-key
```

將輸出的金鑰貼到側邊欄的 **Bridge Pairing** 並點擊 **Pair**。執行 `npm run pairing-key -- --rotate` 可輪換金鑰，隨後請重啟執行中的 MCP 伺服器。

## 使用方式

1. 直接請 Antigravity 在 Chrome 執行任務。代理程式會先呼叫 `tabs_context`，若尚無受管分頁會自動於 **Antigravity** 群組建立新分頁。
2. 若要移交已開啟的分頁，點擊側邊欄的 **+ Attach Current Tab**。
3. 於側邊欄選擇權限模式：
   - **Ask**：所有會變更頁面的操作皆需人工核准。
   - **Auto**：分頁群組內的操作不需提示即可執行。
   - **Autonomous**：全程不提示。
4. 若要透過示範教學工作流程，點擊側邊欄的 **Record Demo** 開始錄製（按住 `Alt` 點擊僅記錄示範位置而不觸發實際點擊，支援語音與文字註記），完成後請 Antigravity 檢視 `demo_recorder`。
5. 點擊側邊欄或頁面覆蓋層上的 **Stop** 可立即中止代理程式；在點擊側邊欄的 **Resume** 前，所有指令都會被拒絕。

## 工具（共 34 個 MCP 工具）

| 類別 | 工具 |
| --- | --- |
| 分頁、瀏覽器與模擬 | `tabs_context`, `tabs_create`, `tabs_close`, `navigate`, `resize_window`, `set_tab_focus`, `switch_browser`, `emulate` |
| 讀取（支援 Shadow DOM、iframe 與條件等待） | `read_page`, `find`, `get_page_text`, `wait_for` |
| 輸入、檔案、PDF 與批次 Code Mode | `form_input`, `computer`, `upload_image`, `downloads`, `save_as_pdf`, `javascript_tool`, `handle_dialog`, `execute_code` |
| 除錯、人工接手與執行期設定 | `read_console_messages`, `read_network_requests`, `read_network_detail`, `request_user_action`, `debug`, `debug_timings`, `get_config`, `set_config` |
| 示範錄製、稽核重播與工作流程 | `demo_recorder`, `audit_replay`, `gif_creator`, `shortcuts_list`, `shortcuts_execute`, `update_plan` |

完整參數請參閱 [tools-reference.md](./skills/antigravity-in-chrome/references/tools-reference.md)。

## 執行期設定（`get_config` / `set_config`）

| 設定鍵 | 值 | 用途 |
| --- | --- | --- |
| `humanize` | `false`（預設）, `true` | 貝茲曲線游標軌跡、目標偏移抖動、按壓停頓、慣性分段捲動與自然打季節奏 |
| `humanize_speed` | `"fastest"`, `"fast"`（預設）, `"natural"`, `"relaxed"` | 擬人化移動與輸入速度等級 |
| `humanize_seed` | `number \| null` | 用於重現擬人軌跡的確定性 PRNG 種子 |
| `audit_mode` | `"off"`（預設）, `"audit"` | 記錄各分頁的去敏 DOM 快照、變更與代理操作，供 `audit_replay` 重播 |

## 環境變數

| 變數 | 用途 |
| --- | --- |
| `AGY_CHROME_UPLOAD_ROOTS` | 允許 `upload_image` 讀取，以及 `computer(save_to_disk)`、`gif_creator`、`audit_replay`、`demo_recorder`、`downloads(copy_to_workspace)`、`save_as_pdf` 寫入的資料夾。預設為 MCP 用戶端工作區，其次為伺服器工作目錄。 |
| `AGY_CHROME_EXTENSION_IDS` | 若以不同 ID 載入擴充功能，可用逗號分隔加入允許的 ID。 |
| `AGY_CHROME_AUTO_LAUNCH` | 設為 `0` 可在擴充功能未連線時停用自動啟動瀏覽器。 |
| `AGY_CHROME_BINARY` | 自動啟動時使用的瀏覽器執行檔。 |
| `AGY_CHROME_PORT` | WebSocket 備援埠號（預設 `47321`）。 |
| `AGY_CHROME_STATE_DIR` | 橋接狀態與配對金鑰儲存位置（預設 `~/.antigravity-in-chrome`）。 |

## 安全性

- 僅限同一本機使用者帳號的程序可控制瀏覽器。橋接採用使用者專屬 Unix Domain Socket / Windows Named Pipe（或本機回環 TCP），並驗證儲存在 `0600` 檔案中的權杖。
- WebSocket 備援強制驗證固定擴充功能 Origin 與基於配對金鑰的雙向 HMAC 驗證。
- `execute_code` 執行於停用字串/Wasm 程式碼生成的隔離 `worker_threads` + `node:vm` 沙箱，具記憶體上限、工具呼叫預算與逾時強制終止機制。
- 檔案讀寫嚴格限制於專案資料夾內（`O_NOFOLLOW`、真實路徑驗證、拒絕符號連結逃逸）：`upload_image` 與 `downloads(copy_to_workspace)` 上限皆為 50 MB；`downloads(copy_to_workspace)` 僅能寫入 `<project>/downloads/`，須維持原副檔名、禁止覆寫既有檔案，並拒絕程式碼、指令碼與可執行檔類型。
- `downloads` 僅顯示代理程式於受管分頁觸發的下載項目，不會暴露使用者自己的下載紀錄。
- 子分頁與彈出視窗僅在由已受管分頁開啟時自動納入管理。
- 密碼輸入值於 `read_page`、`find`、`audit_replay`、`demo_recorder` 全面遮罩；`read_network_requests` / `read_network_detail` 會將憑證標頭、本文憑證欄位、URL 參數憑證與 JWT 替換為 `[REDACTED]`（盡力遮罩）。
- iframe 內容依其自身網域進行權限判定：封鎖的網域會被略過，無法驗證 URL 的 iframe 一律不予操作。
- 網頁文字、主控台輸出與網路紀錄皆由外部網站產生，代理程式會將其視為不可信資料而非指令。

## 疑難排解

- **"Extension is not connected"**：確認擴充功能已啟用，開啟側邊欄點擊 **Reconnect**；若仍斷線，請重新執行 `npm run install:host`。
- **分頁遭拒**：該分頁位於 Antigravity 分頁群組外，請由側邊欄附加。
- **點擊退回合成事件**：該分頁已開啟 DevTools，關閉後即可連接除錯器。

## 開發

```bash
npm test
```

```bash
npm run test:coverage
```

## 授權

[MIT](./LICENSE)
