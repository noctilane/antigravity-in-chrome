# Antigravity in Chrome

[English](./README.md) | [한국어](./README.ko.md) | [日本語](./README.ja.md) | [简体中文](./README.zh-CN.md) | [繁體中文](./README.zh-TW.md) | [Español](./README.es.md) | [Français](./README.fr.md) | Deutsch | [Português (BR)](./README.pt-BR.md) | [Русский](./README.ru.md)

[Dokumentationsseite & interaktiver Tool-Explorer →](https://noctilane.github.io/antigravity-in-chrome/?lang=de)

Ermöglicht Google Antigravity das Lesen und Steuern Ihres echten Chromium-Browsers. Besteht aus einer Chrome-Erweiterung (Manifest V3), einer lokalen Bridge, einem MCP-Server sowie einem Antigravity-Plugin mit Skills.

Läuft direkt in Ihrem alltäglichen Browserprofil, sodass bestehende Anmeldungen und Cookies erhalten bleiben. Der Agent darf nur Tabs in der blauen Tab-Gruppe **Antigravity** steuern und bedient Hintergrund-Tabs per CDP-Fokusemulation, ohne Ihren aktiven Tab oder den Fensterfokus zu stehlen.

> Status: `0.2.0`, frühe Version. Tool-Schemas und Ausgabeformate können sich noch ändern.

## Voraussetzungen

- Node.js 20 oder neuer (keine externen npm-Abhängigkeiten)
- Chrome, Chromium, Brave, Arc, Edge, Vivaldi oder Opera
- macOS, Linux oder Windows (Native Messaging + Unix Domain Socket / Windows Named Pipe IPC + gekoppelter WebSocket-Fallback)

## Installation

1. **Erweiterung laden.** Öffnen Sie `chrome://extensions` (oder `brave://extensions`, `edge://extensions` usw.), aktivieren Sie den **Entwicklermodus**, klicken Sie auf **Entpackte Erweiterung laden** und wählen Sie den Ordner `extension/`. Die Erweiterungs-ID ist immer `ckbboikabkmdigmlfbejkkcefbahifjc`.

2. **Native Host und Plugin registrieren.**

   ```bash
   npm run install:host
   ```

   ```bash
   npm run install:plugin
   ```

   Der erste Befehl installiert das Native-Messaging-Manifest (inkl. HKCU-Registry-Einträgen unter Windows) für Ihre installierten Chromium-Browser. Der zweite verknüpft diesen Ordner unter `~/.gemini/config/plugins/antigravity-in-chrome`, sodass Sie das Plugin in Antigravity unter Customizations aktivieren können.

3. **Verbindung prüfen.** Öffnen Sie über das Erweiterungssymbol das Seitenpanel. Das Badge sollte **Connected** anzeigen.

### Optional: WebSocket-Fallback

Nur erforderlich, wenn Native Messaging nicht verfügbar ist. Bleibt deaktiviert, bis ein Schlüssel gekoppelt wird.

```bash
npm run pairing-key
```

Fügen Sie den ausgegebenen Schlüssel im Seitenpanel unter **Bridge Pairing** ein und klicken Sie auf **Pair**. Mit `npm run pairing-key -- --rotate` rotieren Sie den Schlüssel; starten Sie laufende MCP-Server anschließend neu.

## Verwendung

1. Bitten Sie Antigravity um eine Aktion in Chrome. Zuerst wird `tabs_context` aufgerufen und bei Bedarf automatisch ein Tab in der Gruppe **Antigravity** erstellt.
2. Um einen bereits geöffneten Tab zu übergeben, klicken Sie im Seitenpanel auf **+ Attach Current Tab**.
3. Wählen Sie im Seitenpanel einen Berechtigungsmodus:
   - **Ask**: Jede schreibende Seitenaktion erfordert eine Bestätigung.
   - **Auto**: Aktionen innerhalb der Tab-Gruppe laufen ohne Rückfrage.
   - **Autonomous**: Keine Rückfragen.
4. Um einen Ablauf per Demonstration beizubringen, klicken Sie im Seitenpanel auf **Record Demo** (`Alt+Klick` demonstriert ein Element ohne Auslösung; Sprach- und Textnotizen werden unterstützt) und lassen Sie Antigravity `demo_recorder` auswerten.
5. Ein Klick auf **Stop** im Seitenpanel oder im Seiten-Overlay stoppt den Agenten sofort. Alle Befehle werden abgelehnt, bis Sie im Seitenpanel auf **Resume** klicken.

## Tools (34 MCP-Tools)

| Bereich | Tools |
| --- | --- |
| Tabs, Browser & Emulation | `tabs_context`, `tabs_create`, `tabs_close`, `navigate`, `resize_window`, `set_tab_focus`, `switch_browser`, `emulate` |
| Lesen (Shadow DOM, iframes & bedingtes Warten) | `read_page`, `find`, `get_page_text`, `wait_for` |
| Eingabe, Dateien, PDF & Batch Code Mode | `form_input`, `computer`, `upload_image`, `downloads`, `save_as_pdf`, `javascript_tool`, `handle_dialog`, `execute_code` |
| Debugging, Übergabe & Konfiguration | `read_console_messages`, `read_network_requests`, `read_network_detail`, `request_user_action`, `debug`, `debug_timings`, `get_config`, `set_config` |
| Aufzeichnung, Audit & Workflows | `demo_recorder`, `audit_replay`, `gif_creator`, `shortcuts_list`, `shortcuts_execute`, `update_plan` |

Alle Parameter finden Sie in [tools-reference.md](./skills/antigravity-in-chrome/references/tools-reference.md).

## Laufzeiteinstellungen (`get_config` / `set_config`)

| Schlüssel | Werte | Zweck |
| --- | --- | --- |
| `humanize` | `false` (Standard), `true` | Bézier-Mauspfade, Ziel-Jitter, Klick-Dwell, Momentum-Scrollen und natürlicher Tipprhythmus. |
| `humanize_speed` | `"fastest"`, `"fast"` (Standard), `"natural"`, `"relaxed"` | Geschwindigkeitsstufe für humanisierte Bewegungen und Eingaben. |
| `humanize_seed` | `number \| null` | Optionaler deterministischer PRNG-Seed für reproduzierbare Pfade. |
| `audit_mode` | `"off"` (Standard), `"audit"` | Zeichnet bereinigte DOM-Snapshots, Mutationen und Aktionen pro Tab für `audit_replay` auf. |

## Umgebungsvariablen

| Variable | Zweck |
| --- | --- |
| `AGY_CHROME_UPLOAD_ROOTS` | Verzeichnisse, aus denen `upload_image` lesen und in die `computer(save_to_disk)`, `gif_creator`, `audit_replay`, `demo_recorder`, `downloads(copy_to_workspace)` und `save_as_pdf` schreiben dürfen. Standard: MCP-Workspace, dann aktuelles Arbeitsverzeichnis. |
| `AGY_CHROME_EXTENSION_IDS` | Zusätzliche kommagetrennte Erweiterungs-IDs bei abweichender ID. |
| `AGY_CHROME_AUTO_LAUNCH` | Auf `0` setzen, um den automatischen Browserstart zu deaktivieren. |
| `AGY_CHROME_BINARY` | Zu startende Browser-Binärdatei. |
| `AGY_CHROME_PORT` | WebSocket-Fallback-Port (Standard `47321`). |
| `AGY_CHROME_STATE_DIR` | Speicherort für Bridge-Status und Pairing-Schlüssel (Standard `~/.antigravity-in-chrome`). |

## Sicherheit

- Nur lokale Prozesse Ihres Benutzerkontos können den Browser steuern (Unix Domain Socket / Windows Named Pipe oder Loopback-TCP mit Token in `0600`-Datei).
- Der WebSocket-Fallback verlangt die feste Erweiterungs-Origin sowie gegenseitige HMAC-Authentifizierung per Pairing-Schlüssel.
- `execute_code` läuft in einer isolierten `worker_threads` + `node:vm`-Sandbox ohne dynamische Code-/Wasm-Erzeugung, mit Speicher- und Aufruflimit sowie harter Beendigung bei Timeout.
- Dateizugriffe sind strikt auf den Projektordner begrenzt (`O_NOFOLLOW`, Realpath-Prüfung, Symlink-Schutz): 50-MB-Limit, `downloads(copy_to_workspace)` schreibt ausschließlich neue Dateien nach `<project>/downloads/` mit unveränderter Endung und blockiert Code-, Skript- und ausführbare Dateitypen.
- `downloads` zeigt ausschließlich vom Agenten auf verwalteten Tabs gestartete Downloads.
- Kind-Tabs und Popups werden nur übernommen, wenn sie nach einer aktuellen Agenten-Aktion von einem verwalteten Tab geöffnet wurden.
- Passwörter werden in `read_page`, `find`, `audit_replay` und `demo_recorder` maskiert; `read_network_requests` / `read_network_detail` ersetzen sensible Header, Body-Felder, URL-Parameter und JWTs bestmöglich durch `[REDACTED]`.
- Inhalte in iframes werden anhand der eigenen iframe-Domain geprüft (Fail-Closed bei nicht verifizierbarer URL).
- Seitentexte, Konsolen- und Netzwerkdaten werden strikt als nicht vertrauenswürdige Daten behandelt.

## Fehlerbehebung

- **"Extension is not connected"**: Prüfen Sie, ob die Erweiterung aktiv ist, und klicken Sie im Seitenpanel auf **Reconnect**. Führen Sie ggf. `npm run install:host` erneut aus.
- **Tab abgelehnt**: Der Tab liegt außerhalb der Gruppe **Antigravity**; hängen Sie ihn über das Seitenpanel an.
- **Klicks nutzen synthetische Events**: DevTools ist in diesem Tab geöffnet; schließen Sie es für den CDP-Debugger.

## Entwicklung

```bash
npm test
```

```bash
npm run test:coverage
```

## Lizenz

[MIT](./LICENSE)
