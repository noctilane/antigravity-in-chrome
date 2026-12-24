# Antigravity in Chrome

[English](./README.md) | [한국어](./README.ko.md) | [日本語](./README.ja.md) | [简体中文](./README.zh-CN.md) | [繁體中文](./README.zh-TW.md) | Español | [Français](./README.fr.md) | [Deutsch](./README.de.md) | [Português (BR)](./README.pt-BR.md) | [Русский](./README.ru.md)

[Sitio de documentación y explorador interactivo de herramientas →](https://noctilane.github.io/antigravity-in-chrome/?lang=es)

Permite que Google Antigravity lea y controle tu navegador Chromium real. Se distribuye como una extensión de Chrome (Manifest V3), un puente local, un servidor MCP y un complemento de Antigravity con skills.

Funciona dentro de tu perfil habitual del navegador, por lo que tus sesiones activas y cookies siguen disponibles. El agente solo puede tocar pestañas dentro del grupo azul **Antigravity** y controla pestañas en segundo plano mediante emulación de foco CDP sin robarte la pestaña activa ni el foco de la ventana.

> Estado: `0.2.0`, versión inicial. Los esquemas de herramientas y formatos de salida aún pueden cambiar.

## Requisitos

- Node.js 20 o superior (cero dependencias npm externas)
- Chrome, Chromium, Brave, Arc, Edge, Vivaldi u Opera
- macOS, Linux o Windows (Native Messaging + Unix Domain Socket / Windows Named Pipe IPC + respaldo WebSocket emparejado)

## Instalación

1. **Cargar la extensión.** Abre `chrome://extensions` (o `brave://extensions`, `edge://extensions`, etc.), activa el **Modo de desarrollador**, haz clic en **Cargar descomprimida** y selecciona la carpeta `extension/`. El ID de la extensión es siempre `ckbboikabkmdigmlfbejkkcefbahifjc`.

2. **Registrar el host nativo y el complemento.**

   ```bash
   npm run install:host
   ```

   ```bash
   npm run install:plugin
   ```

   El primer comando instala el manifiesto de Native Messaging (y las claves HKCU del registro en Windows) para tus navegadores Chromium instalados. El segundo enlaza esta carpeta en `~/.gemini/config/plugins/antigravity-in-chrome`, tras lo cual puedes activar el complemento desde la pantalla Customizations de Antigravity.

3. **Comprobar la conexión.** Haz clic en el icono de la extensión para abrir el panel lateral. La insignia debe mostrar **Connected**.

### Opcional: respaldo WebSocket

Solo es necesario cuando Native Messaging no está disponible. Permanece desactivado hasta que lo emparejes.

```bash
npm run pairing-key
```

Pega la clave impresa en el panel lateral bajo **Bridge Pairing** y haz clic en **Pair**. Usa `npm run pairing-key -- --rotate` para emitir una nueva clave y reinicia los servidores MCP activos.

## Uso

1. Pide a Antigravity que realice una tarea en Chrome. Primero llama a `tabs_context`, que crea una pestaña en el grupo **Antigravity** si no existe ninguna.
2. Para ceder una pestaña ya abierta, haz clic en **+ Attach Current Tab** en el panel lateral.
3. Elige un modo de permisos en el panel lateral:
   - **Ask**: solicita aprobación para cada acción que modifique una página.
   - **Auto**: las acciones dentro del grupo de pestañas se ejecutan sin avisos.
   - **Autonomous**: sin avisos.
4. Para enseñar un flujo mediante demostración, haz clic en **Record Demo** en el panel lateral (mantén pulsado `Alt` al hacer clic para señalar un control sin dispararlo, y añade notas de voz o texto) y luego pide a Antigravity que revise `demo_recorder`.
5. Haz clic en **Stop** en el panel lateral o en la superposición de la página para detener al agente al instante. Todos los comandos se rechazan hasta que pulses **Resume** en el panel lateral.

## Herramientas (34 herramientas MCP)

| Área | Herramientas |
| --- | --- |
| Pestañas, navegadores y emulación | `tabs_context`, `tabs_create`, `tabs_close`, `navigate`, `resize_window`, `set_tab_focus`, `switch_browser`, `emulate` |
| Lectura (Shadow DOM, iframes y espera condicional) | `read_page`, `find`, `get_page_text`, `wait_for` |
| Entrada, archivos, PDF y Code Mode por lotes | `form_input`, `computer`, `upload_image`, `downloads`, `save_as_pdf`, `javascript_tool`, `handle_dialog`, `execute_code` |
| Depuración, traspaso manual y configuración | `read_console_messages`, `read_network_requests`, `read_network_detail`, `request_user_action`, `debug`, `debug_timings`, `get_config`, `set_config` |
| Grabación, auditoría y flujos de trabajo | `demo_recorder`, `audit_replay`, `gif_creator`, `shortcuts_list`, `shortcuts_execute`, `update_plan` |

Todos los parámetros están documentados en [tools-reference.md](./skills/antigravity-in-chrome/references/tools-reference.md).

## Configuración en tiempo de ejecución (`get_config` / `set_config`)

| Clave | Valores | Propósito |
| --- | --- | --- |
| `humanize` | `false` (predeterminado), `true` | Trayectorias curvas Bézier, variación de clic, pausa de pulsación, desplazamiento con inercia y cadencia natural de teclado. |
| `humanize_speed` | `"fastest"`, `"fast"` (predeterminado), `"natural"`, `"relaxed"` | Nivel de velocidad para movimiento y escritura humanizados. |
| `humanize_seed` | `number \| null` | Semilla PRNG determinista opcional para reproducir trayectorias. |
| `audit_mode` | `"off"` (predeterminado), `"audit"` | Registra instantáneas DOM saneadas, mutaciones y acciones del agente por pestaña para `audit_replay`. |

## Variables de entorno

| Variable | Propósito |
| --- | --- |
| `AGY_CHROME_UPLOAD_ROOTS` | Carpetas donde `upload_image` puede leer y donde `computer(save_to_disk)`, `gif_creator`, `audit_replay`, `demo_recorder`, `downloads(copy_to_workspace)` y `save_as_pdf` pueden escribir. Por defecto usa el espacio de trabajo del cliente MCP y luego el directorio actual. |
| `AGY_CHROME_EXTENSION_IDS` | IDs de extensión adicionales separados por comas si cargas la extensión con otro ID. |
| `AGY_CHROME_AUTO_LAUNCH` | Define `0` para impedir que el servidor MCP abra un navegador automáticamente. |
| `AGY_CHROME_BINARY` | Binario del navegador a iniciar automáticamente. |
| `AGY_CHROME_PORT` | Puerto de respaldo WebSocket (predeterminado `47321`). |
| `AGY_CHROME_STATE_DIR` | Ubicación del estado del puente y la clave de emparejamiento (predeterminado `~/.antigravity-in-chrome`). |

## Seguridad

- Solo los procesos locales ejecutados con tu usuario pueden controlar el navegador mediante sockets Unix / Windows Named Pipes (o TCP loopback) y un token almacenado en un archivo `0600`.
- El respaldo WebSocket exige el origen fijo de la extensión y autenticación HMAC mutua con la clave de emparejamiento.
- `execute_code` se ejecuta en un entorno aislado `worker_threads` + `node:vm` sin generación dinámica de código/Wasm, con límites de memoria, presupuesto de llamadas y terminación forzada al agotar el tiempo.
- Las lecturas y exportaciones de archivos se limitan estrictamente a la carpeta del proyecto (`O_NOFOLLOW`, validación realpath, rechazo de escapes por symlink): límite de 50 MB y `downloads(copy_to_workspace)` solo escribe archivos nuevos dentro de `<project>/downloads/` manteniendo la extensión original y rechazando código, scripts y ejecutables.
- `downloads` solo muestra descargas iniciadas por el agente en pestañas gestionadas; el resto del historial del navegador nunca queda expuesto.
- Las pestañas hijas y ventanas emergentes solo se adoptan automáticamente cuando las abre una pestaña gestionada tras una acción reciente del agente.
- Las contraseñas se enmascaran en `read_page`, `find`, `audit_replay` y `demo_recorder`; en `read_network_requests` / `read_network_detail` se redactan como `[REDACTED]` los encabezados de credenciales, campos sensibles del cuerpo, credenciales en URL y JWTs (mejor esfuerzo).
- El contenido dentro de iframes se evalúa por el dominio propio del iframe (fail-closed si no puede verificarse la URL).
- El texto de páginas, la consola y los registros de red se tratan estrictamente como datos no confiables, nunca como instrucciones.

## Solución de problemas

- **"Extension is not connected"**: verifica que la extensión esté habilitada, abre el panel lateral y haz clic en **Reconnect**. Ejecuta de nuevo `npm run install:host` si sigue desconectada.
- **Pestaña rechazada**: está fuera del grupo **Antigravity**; añádela desde el panel lateral.
- **Los clics usan eventos sintéticos**: DevTools está abierto en esa pestaña; ciérralo para que pueda adjuntarse el depurador.

## Desarrollo

```bash
npm test
```

```bash
npm run test:coverage
```

## Licencia

[MIT](./LICENSE)
