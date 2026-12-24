# Antigravity in Chrome

[English](./README.md) | [한국어](./README.ko.md) | 日本語 | [简体中文](./README.zh-CN.md) | [繁體中文](./README.zh-TW.md) | [Español](./README.es.md) | [Français](./README.fr.md) | [Deutsch](./README.de.md) | [Português (BR)](./README.pt-BR.md) | [Русский](./README.ru.md)

[ドキュメントサイト・インタラクティブツール一覧 →](https://noctilane.github.io/antigravity-in-chrome/?lang=ja)

Google Antigravity から実際の Chromium ブラウザを読み取り・操作できるようにする統合ツールです。Chrome 拡張機能（Manifest V3）、ローカルブリッジ、MCP サーバー、Antigravity プラグインおよびスキルで構成されています。

普段使っているブラウザプロファイル内で動作するため、ログイン状態や Cookie をそのまま利用できます。エージェントが操作できるのは青い **Antigravity** タブグループ内のタブに限られ、CDP フォーカスエミュレーションにより、ユーザーのアクティブタブやウィンドウフォーカスを奪わずにバックグラウンドタブを操作します。

> ステータス: `0.2.0`（初期リリース）。ツールスキーマや出力形式は変更される場合があります。

## 動作要件

- Node.js 20 以上（外部 npm 依存関係なし）
- Chrome、Chromium、Brave、Arc、Edge、Vivaldi、Opera のいずれか
- macOS、Linux、Windows 対応（Native Messaging + Unix ドメインソケット / Windows Named Pipe IPC + ペアリング対応 WebSocket フォールバック）

## インストール

1. **拡張機能の読み込み。** `chrome://extensions`（または `brave://extensions`、`edge://extensions` など）を開き、**デベロッパーモード**を有効にして **パッケージ化されていない拡張機能を読み込む** をクリックし、`extension/` フォルダを選択します。拡張機能 ID は常に `ckbboikabkmdigmlfbejkkcefbahifjc` に固定されます。

2. **ネイティブホストとプラグインの登録。**

   ```bash
   npm run install:host
   ```

   ```bash
   npm run install:plugin
   ```

   1 つ目のコマンドはインストール済み Chromium 系ブラウザ向けに Native Messaging マニフェスト（Windows では HKCU レジストリエントリを含む）を登録します。2 つ目のコマンドはこのフォルダを `~/.gemini/config/plugins/antigravity-in-chrome` にリンクし、Antigravity の Customizations 画面からプラグインを有効化できるようにします。

3. **接続の確認。** 拡張機能アイコンをクリックしてサイドパネルを開き、バッジが **Connected** になっていれば準備完了です。

### 任意: WebSocket フォールバック

Native Messaging を利用できない環境でのみ必要です。ペアリングするまでフォールバックは無効のままです。

```bash
npm run pairing-key
```

出力されたキーをサイドパネルの **Bridge Pairing** に貼り付けて **Pair** をクリックします。`npm run pairing-key -- --rotate` でキーを再発行し、実行中の MCP サーバーを再起動してください。

## 使い方

1. Antigravity に Chrome での作業を依頼します。最初に `tabs_context` が呼ばれ、管理タブがなければ **Antigravity** グループ内に自動でタブを作成します。
2. すでに開いているタブを渡すには、サイドパネルの **+ Attach Current Tab** をクリックします。
3. サイドパネルで権限モードを選択します。
   - **Ask**: ページを変更するすべての操作で承認を求めます。
   - **Auto**: タブグループ内の操作を確認なしで実行します。
   - **Autonomous**: 確認なしで実行します。
4. 操作を実演して教えるには、サイドパネルの **Record Demo** をクリックして操作を行います（`Alt+クリック` で実際に発火させずに位置だけ記録、音声・テキストメモ対応）。その後、Antigravity に `demo_recorder` の確認を依頼します。
5. サイドパネルまたはページオーバーレイの **Stop** を押すと即座に停止し、サイドパネルで **Resume** を押すまですべてのコマンドが拒否されます。

## ツール（全 34 個の MCP ツール）

| カテゴリ | ツール |
| --- | --- |
| タブ・ブラウザ・エミュレーション | `tabs_context`, `tabs_create`, `tabs_close`, `navigate`, `resize_window`, `set_tab_focus`, `switch_browser`, `emulate` |
| 読み取り（Shadow DOM・iframe・条件待機） | `read_page`, `find`, `get_page_text`, `wait_for` |
| 入力・ファイル・PDF・Code Mode | `form_input`, `computer`, `upload_image`, `downloads`, `save_as_pdf`, `javascript_tool`, `handle_dialog`, `execute_code` |
| デバッグ・ユーザー引継ぎ・設定 | `read_console_messages`, `read_network_requests`, `read_network_detail`, `request_user_action`, `debug`, `debug_timings`, `get_config`, `set_config` |
| 録画・監査リプレイ・ワークフロー | `demo_recorder`, `audit_replay`, `gif_creator`, `shortcuts_list`, `shortcuts_execute`, `update_plan` |

詳細なパラメータ仕様は [tools-reference.md](./skills/antigravity-in-chrome/references/tools-reference.md) を参照してください。

## ランタイム設定（`get_config` / `set_config`）

| キー | 値 | 用途 |
| --- | --- | --- |
| `humanize` | `false`（既定）, `true` | ベジェ曲線カーソル移動、ターゲットオフセット、押下 dwell、慣性スクロール分割、自然なタイピング間隔を適用 |
| `humanize_speed` | `"fastest"`, `"fast"`（既定）, `"natural"`, `"relaxed"` | ヒューマナイズ移動・入力の速度プリセット |
| `humanize_seed` | `number \| null` | 再現可能な軌跡のための決定論的 PRNG シード |
| `audit_mode` | `"off"`（既定）, `"audit"` | タブごとのサニタイズ済み DOM スナップショット・変更・エージェント操作を `audit_replay` 用に記録 |

## 環境変数

| 変数 | 用途 |
| --- | --- |
| `AGY_CHROME_UPLOAD_ROOTS` | `upload_image` が読み取り可能、および `computer(save_to_disk)`、`gif_creator`、`audit_replay`、`demo_recorder`、`downloads(copy_to_workspace)`、`save_as_pdf` が書き込み可能なディレクトリ。既定は MCP クライアントのワークスペース、次にサーバーの作業ディレクトリ。 |
| `AGY_CHROME_EXTENSION_IDS` | 別 ID で拡張機能を読み込む場合に追加許可する ID（カンマ区切り）。 |
| `AGY_CHROME_AUTO_LAUNCH` | `0` に設定すると、拡張機能未接続時のブラウザ自動起動を無効化します。 |
| `AGY_CHROME_BINARY` | 自動起動に使用するブラウザバイナリ。 |
| `AGY_CHROME_PORT` | WebSocket フォールバックポート（既定 `47321`）。 |
| `AGY_CHROME_STATE_DIR` | ブリッジ状態およびペアリングキーの保存先（既定 `~/.antigravity-in-chrome`）。 |

## セキュリティ

- 同一ユーザーアカウントのローカルプロセスのみがブラウザを操作できます。ブリッジはユーザー専用の Unix ドメインソケット / Windows Named Pipe（またはループバック TCP）を使用し、`0600` ファイルに保存されたトークンを検証します。
- WebSocket フォールバックは固定された拡張機能 Origin とペアリングキーによる相互 HMAC 認証を必須とします。
- `execute_code` は文字列/Wasm コード生成を無効化した隔離 `worker_threads` + `node:vm` コンテキスト内で実行され、メモリ上限・ツール呼び出し上限・タイムアウト時の強制終了が適用されます。
- ファイルの読み取り・書き出しはプロジェクトフォルダ内に厳密に制限されます（`O_NOFOLLOW`、実パス検証、シンボリックリンク脱出拒否）。`upload_image` と `downloads(copy_to_workspace)` は 50 MB 上限を適用し、`downloads(copy_to_workspace)` は `<project>/downloads/` 内へのみ元と同じ拡張子で新規保存し、上書きやコード・スクリプト・実行ファイル形式を拒否します。
- `downloads` はエージェントが管理タブ上で開始したダウンロードのみを対象とし、ユーザー自身のダウンロード履歴は一覧・待機・キャンセル・コピーの対象になりません。
- 子タブおよびポップアップは、すでに Antigravity が管理中のタブから開かれた場合のみ自動編入されます。
- パスワード入力値は `read_page`、`find`、`audit_replay`、`demo_recorder` でマスクされ、`read_network_requests` / `read_network_detail` では認証ヘッダー・本文の認証フィールド・URL クエリ/フラグメント内の認証情報・JWT が `[REDACTED]` に置換されます（ベストエフォート）。
- iframe 内のコンテンツは iframe 自身のドメインで判定され、ブロック対象ドメインや URL を検証できない iframe は操作できません。
- ページ本文・コンソール出力・ネットワークログはウェブサイト由来のため、エージェントには指示ではなく信頼できないデータとして扱うよう案内されます。

## トラブルシューティング

- **"Extension is not connected"**: 拡張機能が有効か確認し、サイドパネルの **Reconnect** をクリックしてください。解消しない場合は `npm run install:host` を再実行します。
- **タブが拒否される**: Antigravity タブグループ外のタブです。サイドパネルからアタッチしてください。
- **クリックが合成イベントにフォールバックする**: そのタブで DevTools が開いています。デバッガ接続のため DevTools を閉じてください。

## 開発

```bash
npm test
```

```bash
npm run test:coverage
```

## ライセンス

[MIT](./LICENSE)
