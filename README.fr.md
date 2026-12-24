# Antigravity in Chrome

[English](./README.md) | [한국어](./README.ko.md) | [日本語](./README.ja.md) | [简体中文](./README.zh-CN.md) | [繁體中文](./README.zh-TW.md) | [Español](./README.es.md) | Français | [Deutsch](./README.de.md) | [Português (BR)](./README.pt-BR.md) | [Русский](./README.ru.md)

[Documentation et explorateur interactif des outils →](https://noctilane.github.io/antigravity-in-chrome/?lang=fr)

Permet à Google Antigravity de lire et piloter votre vrai navigateur Chromium. Livré sous forme d'extension Chrome (Manifest V3), de pont local, de serveur MCP et de plugin Antigravity avec skills.

Il fonctionne directement dans votre profil habituel : vos sessions connectées et cookies restent actifs. L'agent ne peut accéder qu'aux onglets du groupe bleu **Antigravity** et pilote les onglets en arrière-plan via l'émulation de focus CDP sans voler votre onglet actif ni le focus de la fenêtre.

> Statut : `0.2.0`, première version. Les schémas d'outils et formats de sortie peuvent encore évoluer.

## Prérequis

- Node.js 20 ou ultérieur (zéro dépendance npm externe)
- Chrome, Chromium, Brave, Arc, Edge, Vivaldi ou Opera
- macOS, Linux ou Windows (Native Messaging + Unix Domain Socket / Windows Named Pipe IPC + secours WebSocket appairé)

## Installation

1. **Charger l'extension.** Ouvrez `chrome://extensions` (ou `brave://extensions`, `edge://extensions`, etc.), activez le **Mode développeur**, cliquez sur **Charger l'extension non empaquetée** et sélectionnez le dossier `extension/`. L'ID d'extension est toujours `ckbboikabkmdigmlfbejkkcefbahifjc`.

2. **Enregistrer l'hôte natif et le plugin.**

   ```bash
   npm run install:host
   ```

   ```bash
   npm run install:plugin
   ```

   La première commande installe le manifeste Native Messaging (ainsi que les clés de registre HKCU sous Windows) pour vos navigateurs Chromium installés. La seconde lie ce dossier dans `~/.gemini/config/plugins/antigravity-in-chrome`, permettant d'activer le plugin dans l'écran Customizations d'Antigravity.

3. **Vérifier la connexion.** Cliquez sur l'icône de l'extension pour ouvrir le panneau latéral. Le badge doit afficher **Connected**.

### Optionnel : secours WebSocket

Utile uniquement si Native Messaging n'est pas disponible. Ce mode reste désactivé tant qu'il n'est pas appairé.

```bash
npm run pairing-key
```

Collez la clé affichée dans le panneau latéral sous **Bridge Pairing** puis cliquez sur **Pair**. Utilisez `npm run pairing-key -- --rotate` pour renouveler la clé, puis redémarrez les serveurs MCP en cours.

## Utilisation

1. Demandez à Antigravity d'effectuer une action dans Chrome. Il appelle d'abord `tabs_context`, qui crée un onglet dans le groupe **Antigravity** s'il n'en existe aucun.
2. Pour confier un onglet déjà ouvert, cliquez sur **+ Attach Current Tab** dans le panneau latéral.
3. Choisissez un mode de permission dans le panneau latéral :
   - **Ask** : demande une validation pour chaque action modifiant la page.
   - **Auto** : les actions dans le groupe d'onglets s'exécutent sans demande.
   - **Autonomous** : aucune confirmation demandée.
4. Pour enseigner un flux par démonstration, cliquez sur **Record Demo** dans le panneau latéral (maintenez `Alt` en cliquant pour montrer un élément sans le déclencher, avec notes vocales ou écrites), puis demandez à Antigravity d'inspecter `demo_recorder`.
5. Cliquez sur **Stop** dans le panneau latéral ou sur l'overlay de page pour arrêter immédiatement l'agent. Toutes les commandes sont refusées jusqu'à ce que vous cliquiez sur **Resume**.

## Outils (34 outils MCP)

| Domaine | Outils |
| --- | --- |
| Onglets, navigateurs et émulation | `tabs_context`, `tabs_create`, `tabs_close`, `navigate`, `resize_window`, `set_tab_focus`, `switch_browser`, `emulate` |
| Lecture (Shadow DOM, iframes et attente conditionnelle) | `read_page`, `find`, `get_page_text`, `wait_for` |
| Saisie, fichiers, PDF et Code Mode par lots | `form_input`, `computer`, `upload_image`, `downloads`, `save_as_pdf`, `javascript_tool`, `handle_dialog`, `execute_code` |
| Débogage, reprise humaine et configuration | `read_console_messages`, `read_network_requests`, `read_network_detail`, `request_user_action`, `debug`, `debug_timings`, `get_config`, `set_config` |
| Enregistrement, audit et workflows | `demo_recorder`, `audit_replay`, `gif_creator`, `shortcuts_list`, `shortcuts_execute`, `update_plan` |

Les paramètres détaillés sont listés dans [tools-reference.md](./skills/antigravity-in-chrome/references/tools-reference.md).

## Paramètres d'exécution (`get_config` / `set_config`)

| Clé | Valeurs | Rôle |
| --- | --- | --- |
| `humanize` | `false` (par défaut), `true` | Trajectoires courbes de Bézier, décalage de clic, temps de pression, défilement à inertie et cadence de frappe naturelle. |
| `humanize_speed` | `"fastest"`, `"fast"` (par défaut), `"natural"`, `"relaxed"` | Niveau de vitesse du mouvement et de la frappe humanisés. |
| `humanize_seed` | `number \| null` | Graine PRNG déterministe optionnelle pour reproduire les trajectoires. |
| `audit_mode` | `"off"` (par défaut), `"audit"` | Enregistre instantanés DOM assainis, mutations et actions par onglet pour `audit_replay`. |

## Variables d'environnement

| Variable | Rôle |
| --- | --- |
| `AGY_CHROME_UPLOAD_ROOTS` | Dossiers autorisés en lecture pour `upload_image` et en écriture pour `computer(save_to_disk)`, `gif_creator`, `audit_replay`, `demo_recorder`, `downloads(copy_to_workspace)` et `save_as_pdf`. Par défaut : espace de travail MCP, puis répertoire courant. |
| `AGY_CHROME_EXTENSION_IDS` | IDs d'extension supplémentaires (séparés par des virgules) en cas d'ID personnalisé. |
| `AGY_CHROME_AUTO_LAUNCH` | Mettre à `0` pour empêcher le lancement automatique du navigateur. |
| `AGY_CHROME_BINARY` | Binaire du navigateur à lancer. |
| `AGY_CHROME_PORT` | Port de secours WebSocket (par défaut `47321`). |
| `AGY_CHROME_STATE_DIR` | Répertoire d'état du pont et de la clé d'appairage (par défaut `~/.antigravity-in-chrome`). |

## Sécurité

- Seuls les processus locaux de votre compte utilisateur peuvent piloter le navigateur via Unix Domain Socket / Windows Named Pipe (ou TCP loopback) et un jeton stocké dans un fichier `0600`.
- Le secours WebSocket impose l'origine fixe de l'extension et une authentification HMAC mutuelle par clé d'appairage.
- `execute_code` s'exécute dans un bac à sable `worker_threads` + `node:vm` sans génération dynamique de code/Wasm, avec plafond mémoire, budget d'appels et arrêt forcé au timeout.
- Les accès fichiers sont confinés au dossier du projet (`O_NOFOLLOW`, validation realpath, rejet des liens symboliques) : plafond 50 Mo et `downloads(copy_to_workspace)` n'écrit que dans `<project>/downloads/` sans écrasement, en conservant l'extension d'origine et en refusant les fichiers de code, scripts et exécutables.
- `downloads` n'expose que les téléchargements déclenchés par l'agent sur un onglet géré.
- Les onglets enfants et popups ne sont adoptés que lorsqu'ils proviennent d'un onglet déjà géré après une action récente de l'agent.
- Les mots de passe sont masqués dans `read_page`, `find`, `audit_replay` et `demo_recorder` ; `read_network_requests` / `read_network_detail` remplacent par `[REDACTED]` les en-têtes sensibles, champs de corps, paramètres d'URL et JWT (au mieux).
- Les iframes sont évaluées selon leur propre domaine (refus par défaut si l'URL ne peut pas être vérifiée).
- Le texte de page, la console et le réseau sont traités strictement comme des données non fiables, jamais comme des instructions.

## Dépannage

- **"Extension is not connected"** : vérifiez que l'extension est activée puis cliquez sur **Reconnect** dans le panneau latéral. Relancez `npm run install:host` si nécessaire.
- **Onglet refusé** : il se trouve hors du groupe **Antigravity** ; attachez-le depuis le panneau latéral.
- **Clics basculés en événements synthétiques** : DevTools est ouvert sur cet onglet ; fermez-le pour attacher le débogueur.

## Développement

```bash
npm test
```

```bash
npm run test:coverage
```

## Licence

[MIT](./LICENSE)
