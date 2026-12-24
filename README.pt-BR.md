# Antigravity in Chrome

[English](./README.md) | [한국어](./README.ko.md) | [日本語](./README.ja.md) | [简体中文](./README.zh-CN.md) | [繁體中文](./README.zh-TW.md) | [Español](./README.es.md) | [Français](./README.fr.md) | [Deutsch](./README.de.md) | Português (BR) | [Русский](./README.ru.md)

[Site de documentação e explorador interativo de ferramentas →](https://noctilane.github.io/antigravity-in-chrome/?lang=pt-BR)

Permite que o Google Antigravity leia e controle o seu navegador Chromium real. Inclui uma extensão Chrome (Manifest V3), bridge local, servidor MCP e plugin Antigravity com skills.

Opera diretamente no seu perfil diário do navegador, preservando sessões autenticadas e cookies. O agente só pode acessar guias dentro do grupo azul **Antigravity** e controla guias em segundo plano via emulação de foco CDP sem roubar sua guia ativa ou o foco da janela.

> Status: `0.2.0`, lançamento inicial. Esquemas de ferramentas e formatos de saída ainda podem mudar.

## Requisitos

- Node.js 20 ou superior (zero dependências npm externas)
- Chrome, Chromium, Brave, Arc, Edge, Vivaldi ou Opera
- macOS, Linux ou Windows (Native Messaging + Unix Domain Socket / Windows Named Pipe IPC + fallback WebSocket pareado)

## Instalação

1. **Carregar a extensão.** Abra `chrome://extensions` (ou `brave://extensions`, `edge://extensions`, etc.), ative o **Modo do desenvolvedor**, clique em **Carregar sem compactação** e selecione a pasta `extension/`. O ID da extensão é sempre `ckbboikabkmdigmlfbejkkcefbahifjc`.

2. **Registrar o host nativo e o plugin.**

   ```bash
   npm run install:host
   ```

   ```bash
   npm run install:plugin
   ```

   O primeiro comando instala o manifesto de Native Messaging (e entradas HKCU no registro do Windows) para os navegadores Chromium instalados. O segundo cria o vínculo desta pasta em `~/.gemini/config/plugins/antigravity-in-chrome`, permitindo ativar o plugin na tela Customizations do Antigravity.

3. **Verificar a conexão.** Clique no ícone da extensão para abrir o painel lateral. O selo deve exibir **Connected**.

### Opcional: fallback WebSocket

Necessário apenas onde Native Messaging não está disponível. Permanece desativado até o pareamento.

```bash
npm run pairing-key
```

Cole a chave exibida no painel lateral em **Bridge Pairing** e clique em **Pair**. Use `npm run pairing-key -- --rotate` para gerar uma nova chave e reinicie os servidores MCP ativos.

## Uso

1. Peça ao Antigravity para realizar algo no Chrome. Ele chama `tabs_context` primeiro e cria automaticamente uma guia no grupo **Antigravity** se não houver nenhuma.
2. Para entregar uma guia já aberta, clique em **+ Attach Current Tab** no painel lateral.
3. Escolha um modo de permissão no painel lateral:
   - **Ask**: solicita aprovação antes de qualquer ação que altere a página.
   - **Auto**: ações dentro do grupo de guias executam sem confirmações.
   - **Autonomous**: sem confirmações.
4. Para ensinar um fluxo por demonstração, clique em **Record Demo** no painel lateral (`Alt+Clique` demonstra um controle sem dispará-lo; notas por voz ou texto são suportadas) e peça ao Antigravity para ler `demo_recorder`.
5. Clique em **Stop** no painel lateral ou na sobreposição da página para parar imediatamente o agente. Todos os comandos ficam bloqueados até você clicar em **Resume**.

## Ferramentas (34 ferramentas MCP)

| Área | Ferramentas |
| --- | --- |
| Guias, navegadores e emulação | `tabs_context`, `tabs_create`, `tabs_close`, `navigate`, `resize_window`, `set_tab_focus`, `switch_browser`, `emulate` |
| Leitura (Shadow DOM, iframes e espera condicional) | `read_page`, `find`, `get_page_text`, `wait_for` |
| Entrada, arquivos, PDF e Code Mode em lote | `form_input`, `computer`, `upload_image`, `downloads`, `save_as_pdf`, `javascript_tool`, `handle_dialog`, `execute_code` |
| Depuração, intervenção humana e configuração | `read_console_messages`, `read_network_requests`, `read_network_detail`, `request_user_action`, `debug`, `debug_timings`, `get_config`, `set_config` |
| Gravação, auditoria e fluxos | `demo_recorder`, `audit_replay`, `gif_creator`, `shortcuts_list`, `shortcuts_execute`, `update_plan` |

Todos os parâmetros estão em [tools-reference.md](./skills/antigravity-in-chrome/references/tools-reference.md).

## Configurações em tempo de execução (`get_config` / `set_config`)

| Chave | Valores | Finalidade |
| --- | --- | --- |
| `humanize` | `false` (padrão), `true` | Trajetórias Bézier, variação de clique, dwell de pressão, rolagem com inércia e ritmo natural de digitação. |
| `humanize_speed` | `"fastest"`, `"fast"` (padrão), `"natural"`, `"relaxed"` | Nível de velocidade para movimentos e digitação humanizados. |
| `humanize_seed` | `number \| null` | Semente PRNG determinística opcional para reproduzir trajetórias. |
| `audit_mode` | `"off"` (padrão), `"audit"` | Registra snapshots DOM sanitizados, mutações e ações por guia para `audit_replay`. |

## Variáveis de ambiente

| Variável | Finalidade |
| --- | --- |
| `AGY_CHROME_UPLOAD_ROOTS` | Pastas em que `upload_image` pode ler e `computer(save_to_disk)`, `gif_creator`, `audit_replay`, `demo_recorder`, `downloads(copy_to_workspace)` e `save_as_pdf` podem gravar. Padrão: workspace do cliente MCP, depois o diretório atual. |
| `AGY_CHROME_EXTENSION_IDS` | IDs extras de extensão separados por vírgula caso carregue com outro ID. |
| `AGY_CHROME_AUTO_LAUNCH` | Defina como `0` para desativar o início automático do navegador. |
| `AGY_CHROME_BINARY` | Binário do navegador a iniciar. |
| `AGY_CHROME_PORT` | Porta de fallback WebSocket (padrão `47321`). |
| `AGY_CHROME_STATE_DIR` | Diretório de estado da bridge e chave de pareamento (padrão `~/.antigravity-in-chrome`). |

## Segurança

- Apenas processos locais do seu usuário podem controlar o navegador via Unix Domain Socket / Windows Named Pipe (ou loopback TCP) com token armazenado em arquivo `0600`.
- O fallback WebSocket exige a origem fixa da extensão e autenticação HMAC mútua com a chave de pareamento.
- `execute_code` roda em sandbox isolado `worker_threads` + `node:vm` sem geração dinâmica de código/Wasm, com limites de memória, orçamento de chamadas e encerramento forçado por timeout.
- Leituras e exportações são restritas à pasta do projeto (`O_NOFOLLOW`, validação realpath, bloqueio de symlinks): limite de 50 MB e `downloads(copy_to_workspace)` grava apenas arquivos novos em `<project>/downloads/`, mantendo a extensão original e bloqueando código, scripts e executáveis.
- `downloads` expõe somente downloads iniciados pelo agente em guias gerenciadas.
- Guias filhas e popups só são adotados automaticamente quando abertos por uma guia já gerenciada após ação recente do agente.
- Senhas são mascaradas em `read_page`, `find`, `audit_replay` e `demo_recorder`; `read_network_requests` / `read_network_detail` substituem cabeçalhos sensíveis, campos de corpo, parâmetros de URL e JWTs por `[REDACTED]` (melhor esforço).
- Conteúdo em iframes é avaliado pelo domínio do próprio iframe (fail-closed quando a URL não pode ser verificada).
- Texto de páginas, console e logs de rede são tratados estritamente como dados não confiáveis.

## Solução de problemas

- **"Extension is not connected"**: confirme se a extensão está ativada, abra o painel lateral e clique em **Reconnect**. Execute `npm run install:host` novamente se necessário.
- **Guia rejeitada**: está fora do grupo **Antigravity**; anexe-a pelo painel lateral.
- **Cliques usando eventos sintéticos**: o DevTools está aberto nessa guia; feche-o para permitir o debugger CDP.

## Desenvolvimento

```bash
npm test
```

```bash
npm run test:coverage
```

## Licença

[MIT](./LICENSE)
