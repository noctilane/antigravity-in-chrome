# Antigravity in Chrome

[English](./README.md) | [한국어](./README.ko.md) | [日本語](./README.ja.md) | [简体中文](./README.zh-CN.md) | [繁體中文](./README.zh-TW.md) | [Español](./README.es.md) | [Français](./README.fr.md) | [Deutsch](./README.de.md) | [Português (BR)](./README.pt-BR.md) | Русский

[Сайт документации и интерактивный справочник инструментов →](https://noctilane.github.io/antigravity-in-chrome/?lang=ru)

Позволяет Google Antigravity читать и управлять вашим реальным браузером Chromium. Поставляется как расширение Chrome (Manifest V3), локальный мост, MCP-сервер и плагин Antigravity со скиллами.

Работает в вашем обычном профиле браузера, сохраняя активные сессии и cookie. Агент имеет доступ только к вкладкам в синей группе **Antigravity** и управляет фоновыми вкладками через CDP-эмуляцию фокуса, не перехватывая активную вкладку и фокус окна.

> Статус: `0.2.0`, ранний релиз. Схемы инструментов и форматы вывода могут меняться.

## Требования

- Node.js 20 или новее (ноль внешних npm-зависимостей)
- Chrome, Chromium, Brave, Arc, Edge, Vivaldi или Opera
- macOS, Linux или Windows (Native Messaging + Unix Domain Socket / Windows Named Pipe IPC + резервный WebSocket с сопряжением)

## Установка

1. **Загрузите расширение.** Откройте `chrome://extensions` (или `brave://extensions`, `edge://extensions` и т. д.), включите **Режим разработчика**, нажмите **Загрузить распакованное расширение** и выберите папку `extension/`. ID расширения всегда `ckbboikabkmdigmlfbejkkcefbahifjc`.

2. **Зарегистрируйте нативный хост и плагин.**

   ```bash
   npm run install:host
   ```

   ```bash
   npm run install:plugin
   ```

   Первая команда устанавливает манифест Native Messaging (и записи реестра HKCU в Windows) для установленных браузеров Chromium. Вторая связывает папку в `~/.gemini/config/plugins/antigravity-in-chrome`, после чего плагин можно включить в разделе Customizations в Antigravity.

3. **Проверьте подключение.** Откройте боковую панель по значку расширения — статус должен показывать **Connected**.

### Дополнительно: резервный WebSocket

Нужен только там, где недоступен Native Messaging. По умолчанию отключён до завершения сопряжения.

```bash
npm run pairing-key
```

Вставьте ключ в боковой панели в разделе **Bridge Pairing** и нажмите **Pair**. Для ротации выполните `npm run pairing-key -- --rotate` и перезапустите активные MCP-серверы.

## Использование

1. Попросите Antigravity выполнить задачу в Chrome. Сначала вызывается `tabs_context`, который создаёт вкладку в группе **Antigravity**, если управляемых вкладок нет.
2. Чтобы передать уже открытую вкладку, нажмите **+ Attach Current Tab** в боковой панели.
3. Выберите режим разрешений:
   - **Ask**: подтверждение для каждого изменяющего действия.
   - **Auto**: действия внутри группы вкладок без запросов.
   - **Autonomous**: без запросов.
4. Чтобы обучить сценарию на примере, нажмите **Record Demo** в боковой панели (`Alt+Клик` отмечает элемент без срабатывания; поддерживаются голосовые и текстовые заметки) и попросите Antigravity изучить `demo_recorder`.
5. Кнопка **Stop** в боковой панели или оверлее мгновенно останавливает агента; все команды отклоняются до нажатия **Resume**.

## Инструменты (34 MCP-инструмента)

| Категория | Инструменты |
| --- | --- |
| Вкладки, браузеры и эмуляция | `tabs_context`, `tabs_create`, `tabs_close`, `navigate`, `resize_window`, `set_tab_focus`, `switch_browser`, `emulate` |
| Чтение (Shadow DOM, iframe и ожидание) | `read_page`, `find`, `get_page_text`, `wait_for` |
| Ввод, файлы, PDF и пакетный Code Mode | `form_input`, `computer`, `upload_image`, `downloads`, `save_as_pdf`, `javascript_tool`, `handle_dialog`, `execute_code` |
| Отладка, передача человеку и настройки | `read_console_messages`, `read_network_requests`, `read_network_detail`, `request_user_action`, `debug`, `debug_timings`, `get_config`, `set_config` |
| Запись, аудит и сценарии | `demo_recorder`, `audit_replay`, `gif_creator`, `shortcuts_list`, `shortcuts_execute`, `update_plan` |

Полные параметры описаны в [tools-reference.md](./skills/antigravity-in-chrome/references/tools-reference.md).

## Настройки во время работы (`get_config` / `set_config`)

| Ключ | Значения | Назначение |
| --- | --- | --- |
| `humanize` | `false` (по умолчанию), `true` | Кривые Безье для курсора, смещение клика, задержка нажатия, инерционная прокрутка и естественный темп ввода. |
| `humanize_speed` | `"fastest"`, `"fast"` (по умолчанию), `"natural"`, `"relaxed"` | Уровень скорости гуманизированного ввода. |
| `humanize_seed` | `number \| null` | Необязательный детерминированный PRNG seed. |
| `audit_mode` | `"off"` (по умолчанию), `"audit"` | Запись очищенных DOM-снимков, мутаций и действий для `audit_replay`. |

## Переменные окружения

| Переменная | Назначение |
| --- | --- |
| `AGY_CHROME_UPLOAD_ROOTS` | Каталоги, доступные для чтения `upload_image` и записи `computer(save_to_disk)`, `gif_creator`, `audit_replay`, `demo_recorder`, `downloads(copy_to_workspace)` и `save_as_pdf`. По умолчанию рабочая область MCP-клиента, затем текущий каталог. |
| `AGY_CHROME_EXTENSION_IDS` | Дополнительные ID расширений через запятую. |
| `AGY_CHROME_AUTO_LAUNCH` | `0` отключает автозапуск браузера. |
| `AGY_CHROME_BINARY` | Исполняемый файл браузера для автозапуска. |
| `AGY_CHROME_PORT` | Порт резервного WebSocket (по умолчанию `47321`). |
| `AGY_CHROME_STATE_DIR` | Каталог состояния моста и ключа сопряжения (по умолчанию `~/.antigravity-in-chrome`). |

## Безопасность

- Управлять браузером могут только локальные процессы вашего пользователя через Unix Domain Socket / Windows Named Pipe (или loopback TCP) с токеном в файле `0600`.
- Резервный WebSocket требует фиксированный Origin расширения и взаимную HMAC-аутентификацию.
- `execute_code` работает в изолированной песочнице `worker_threads` + `node:vm` без динамической генерации кода/Wasm, с лимитами памяти, бюджета вызовов и принудительной остановкой по таймауту.
- Доступ к файлам ограничен каталогом проекта (`O_NOFOLLOW`, проверка realpath, защита от symlink): лимит 50 МБ, а `downloads(copy_to_workspace)` пишет только новые файлы в `<project>/downloads/` с исходным расширением и блокирует код, скрипты и исполняемые файлы.
- `downloads` показывает только загрузки, инициированные агентом на управляемых вкладках.
- Дочерние вкладки и всплывающие окна добавляются автоматически только после недавнего действия агента на управляемой вкладке.
- Пароли маскируются в `read_page`, `find`, `audit_replay` и `demo_recorder`; `read_network_requests` / `read_network_detail` заменяют учётные заголовки, поля тела, параметры URL и JWT на `[REDACTED]` (в меру возможностей).
- Содержимое iframe проверяется по собственному домену фрейма (fail-closed при невозможности проверить URL).
- Текст страниц, консоль и сетевые журналы рассматриваются строго как недоверенные данные.

## Устранение неполадок

- **"Extension is not connected"**: убедитесь, что расширение включено, и нажмите **Reconnect** в боковой панели; при необходимости повторите `npm run install:host`.
- **Вкладка отклонена**: она находится вне группы **Antigravity** — прикрепите её через боковую панель.
- **Клики переходят на синтетические события**: в этой вкладке открыт DevTools — закройте его для подключения отладчика.

## Разработка

```bash
npm test
```

```bash
npm run test:coverage
```

## Лицензия

[MIT](./LICENSE)
