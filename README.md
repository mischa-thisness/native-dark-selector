<!-- sovereign-studio:hero:start -->
<p align="center">
  <img src="docs/assets/hero-banner.png" alt="Native Dark Selector — CHROME BLINK AUTO DARK" width="100%" />
</p>
<!-- sovereign-studio:hero:end -->

# Native Dark Selector (v1.2.0)

[![Release](https://img.shields.io/github/v/release/mischa-thisness/native-dark-selector?style=flat-square)](https://github.com/mischa-thisness/native-dark-selector/releases)
[![CI](https://github.com/mischa-thisness/native-dark-selector/actions/workflows/ci.yml/badge.svg)](https://github.com/mischa-thisness/native-dark-selector/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](LICENSE)
[![Platforms](https://img.shields.io/badge/Platforms-Chrome%20%7C%20Brave%20%7C%20Edge%20MV3%20%7C%20macOS%20%7C%20Win%20%7C%20Linux-222222?style=flat-square)](#quick-start)
[![MCP](https://img.shields.io/badge/MCP-Streamable%20HTTP%20%26%20Stdio-6E56CF?style=flat-square)](#ai-agent--mcp-integration)
[![Zero Cloud](https://img.shields.io/badge/Cloud-Zero%20Cloud%20Local%20Only-16A34A?style=flat-square)](#security-model)

Zero-overhead per-site and global selector for Google Chrome's built-in **Auto Dark Mode for Web Contents** (`chrome://flags/#enable-force-dark` / Blink `WebContentsForceDark`), with an optional zero-dependency **Chrome Native Messaging Host** and full read/write **MCP / REST / OpenAPI 3.1 / SSE AI-agent server**.

[Highlights](#highlights) · [AI Agent & MCP](#ai-agent--mcp-integration) · [Repository Layout](#repository-layout) · [Quick Start](#quick-start) · [Shortcuts](#shortcuts) · [Configuration](#configuration-confignative-dark-selectorconfigjson) · [Security Model](#security-model) · [Documentation](#documentation)

Licensed under the [MIT License](LICENSE).

---

<!-- sovereign-studio:showcase:start -->
## Visual Showcase

<p align="center">
  <img src="docs/assets/showcase-desktop.png" alt="Native Dark Selector Visual Showcase" width="100%" />
</p>
<!-- sovereign-studio:showcase:end -->

---

## Highlights

- **AI-Native / Full Read & Write MCP Control (Zero Dependencies):**
  - **Streamable HTTP MCP (`http://127.0.0.1:18435/mcp`):** Hosted live whenever Chrome is running via the optional pure-Python 3.11+ stdlib Native Messaging Host (`mcp/native_host.py`), or standalone via `python3 mcp/native_dark_mcp.py --http`.
  - **Universal Stdio MCP (`mcp/native_dark_mcp.py`):** Zero pip installs across Windows, macOS, and Linux — proxies live `:18435/mcp` when Chrome is open and falls back to `~/.config/native-dark-selector/state.json` when Chrome is closed (auto-reconciling offline edits into `chrome.storage.sync` on next launch: only the changes the agent made are merged into the browser's current rules, so edits made in the popup or synced from another device meanwhile are kept).
  - **10 Intent-Shaped Tools + 3 Live Resources + 3 Prompts:** Inspect active tab & effective inheritance, set per-site `auto`/`dark`/`force`/`light` rules, switch `blocklist`/`allowlist`, pause/resume globally, bulk upsert/import/export JSON snapshots, or trigger 1-call presets (`dark_everywhere_safe`, `allowlist_minimal`, `pause_all`, `resume_all`, `reset_defaults`).
  - **Local REST API v1 + OpenAPI 3.1 + Live SSE Events:** `/api/v1/*`, `/openapi.json`, `/.well-known/agent.json`, and `/api/v1/events` real-time SSE stream, plus repo-root [llms.txt](llms.txt) and portable [skills/native-dark-selector/SKILL.md](skills/native-dark-selector/SKILL.md).
  - **Built-In Security Guardrails:** Loopback-only default (`127.0.0.1`), `Host` allowlist against DNS rebinding (`421`), browser `Origin:` CSRF rejection (`403`), `Cache-Control: no-store`, installer-generated constant-time Bearer token required on loopback too (`agent_remote_token` / `NDS_MCP_TOKEN`), master kill switch (`agent_mcp_enabled`), and automatic secret redaction.

- **Zero-Overhead Blink Native Dark Engine:**
  - Chrome's native `WebContentsForceDark` flag renders dark pages directly inside Blink/Skia without heavy JavaScript DOM rewriting — Native Dark Selector gives you instant, zero-reload per-site and global control via `color-scheme` and `<meta name="color-scheme">` at `document_start` across all frames.
- **Per-Site 4-Way Selector (`Auto` / `Dark` / `Force` / `Light`):**
  - **`Auto`**: Inherits your global mode (with exact -> `www.` alias -> parent domain inheritance).
  - Rules are keyed by hostname as the browser reports it: Unicode domains are stored punycoded (`bücher.de` -> `xn--bcher-kva.de`), IPv6 literals keep their brackets (`[::1]`), and ports and paths are ignored. A rule for `example.com` already covers its subdomains, so wildcards such as `*.example.com` are rejected.
  - **`Dark`**: Runs Chrome's native `WebContentsForceDark` filter with zero CSS/JS injection overhead.
  - **`Force`**: Strips `<meta name="color-scheme" content="only light">` and enforces `color-scheme: normal !important` so Chrome's native filter darkens even pages that explicitly opt out.
  - **`Light`**: Injects `color-scheme: only light !important` at `document_start` (instant live toggle, zero reload) to cleanly exempt canvas/design/office apps or broken pages.
  - **No dark flash for `Light` / `Force`:** the service worker compiles explicit `Light` and `Force` rules into registered content-script stylesheets (`styles/opt-out.css`, `styles/force-dark.css`, via `chrome.scripting.registerContentScripts`), which Chrome applies to the top-level page before its first paint. `content.js` still handles metas, `smart-opt-out` (allowlist `Auto` sites and global pause, which depend on what the page declares), iframes (which follow the top-level site) and live changes on open pages: it writes into the same `nds` cascade layer with higher specificity, and neutralizes a registered sheet with `revert-layer` when a rule changes while the page is open.
- **Two Global Modes:**
  - **Dark Everywhere (`blocklist`)**: Native dark on all sites except your `Light` list.
  - **Selected Only (`allowlist`)**: Keeps sites light by default (using `smart-opt-out` to preserve native `color-scheme: dark` sites' dark scrollbars and controls) while darkening only your `Dark` / `Force` list.
- **Instant Global Pause & Cross-Device Sync:**
  - Pause/resume Chrome's native dark mode across all open tabs with `Alt+Shift+M` without relaunching Chrome.
  - Uses a deterministic RSA **public** key in `manifest.json` (Extension ID `gahpeifhefgehkjjbnjhflncnoonkhkl`; zero private key in repo) so `chrome.storage.sync` automatically syncs site rules across all your signed-in Chrome computers and Native Messaging `allowed_origins` works out of the box.
  - Rules are stored as a small settings item (`nds_meta_v2`) plus 32 rule items (`nds_rules_v2_00`..`1f`) chosen by a hash of the hostname, so an edit rewrites one small item, and changes made within 300 ms are saved in one write (Chrome sync allows 120 writes a minute). Up to 2000 rules (about 90 KB, within Chrome's 100 KB sync quota) are accepted; a change beyond that is refused with a message instead of failing silently. Version 1.1 and earlier kept everything in one `nds_config_v1` item: it is moved to the new layout on update and then removed, and an edit an older version on another computer still writes there is merged in.

---

## AI Agent & MCP Integration

Connect Claude Code, Claude Desktop, Cursor, Antigravity, Codex, VS Code, Windsurf, or OpenAI Agents directly to your Chrome Auto Dark Mode rules over **Streamable HTTP MCP**, **stdio MCP**, or **REST + SSE**.

### 1-Step MCP Connection

**Option A — Streamable HTTP MCP (Recommended · Live Chrome Sync):**
Install the optional Native Messaging Host once (`.\scripts\install-native-host.ps1` on Windows or `./scripts/install-native-host.sh` on macOS/Linux), then add:

```json
{
  "mcpServers": {
    "native-dark-selector": {
      "url": "http://127.0.0.1:18435/mcp",
      "headers": { "Authorization": "Bearer <agent_remote_token from config.json>" }
    }
  }
}
```

For **VS Code** (`.vscode/mcp.json`), use `"servers": { "native-dark-selector": { "type": "http", "url": "http://127.0.0.1:18435/mcp", "headers": { "Authorization": "Bearer <token>" } } }`. The installer prints both snippets with the real token filled in (`--print-config http` / `vscode` prints them again).

**Option B — Stdio MCP (Claude Desktop / Offline Fallback):**
Pure Python 3.11+ stdlib (zero pip installs; proxies `:18435/mcp` when Chrome is live and falls back to `~/.config/native-dark-selector/state.json` when closed):

```json
{
  "mcpServers": {
    "native-dark-selector": {
      "command": "python3",
      "args": ["/path/to/native-dark-selector/mcp/native_dark_mcp.py"]
    }
  }
}
```

Print a client-specific config snippet anytime:

```bash
python3 mcp/native_dark_mcp.py --print-config [http|stdio|claude|cursor|antigravity|codex|vscode]
```

### MCP Tools, Resources & Prompts

<!-- nds:tools-table:start (generated from TOOLS_SPEC / ROUTES by `python mcp/native_dark_mcp.py --write-docs`; do not edit by hand) -->
| Tool | Read-Only | Destructive | What It Controls |
|---|---|---|---|
| `nds_status` | Yes | No | Global mode (`blocklist`/`allowlist`), paused state, rule counts, Chrome bridge status, active tab hostname (never URL or title; nothing for incognito), safety flags |
| `nds_list_rules` | Yes | No | List and filter all per-site overrides (`light`/`dark`/`force`) with resolved effective actions |
| `nds_get_site_mode` | Yes | No | Resolve effective mode for any URL or hostname (exact, `www.` alias, parent domain walk, protected URL checks) |
| `nds_set_site_mode` | No | No | Set a domain/URL to `auto`, `dark`, `force`, or `light` (optional `reload_tabs: true` reloads that site's open tabs) |
| `nds_remove_site_rule` | No | No | Remove an explicit per-site override back to `auto` |
| `nds_set_global_mode` | No | No | Switch between `blocklist` ("Dark Everywhere") and `allowlist` ("Selected Only") |
| `nds_set_paused` | No | No | Pause, resume, or toggle global dark mode across all tabs without modifying rules |
| `nds_bulk_rules` | No | Yes | Batch upsert/delete rules or import an exported JSON snapshot (`merge` vs `replace`); `replace` and `reload_tabs: true` need `confirm: true`, `dry_run: true` previews the diff |
| `nds_export_rules` | Yes | No | Export portable JSON backup compatible with the Chrome popup **Import** button (with or without `include_metadata`) |
| `nds_preset` | No | Yes | 1-call macros: `dark_everywhere_safe`, `allowlist_minimal`, `pause_all`, `resume_all`, `reset_defaults` (only `reset_defaults` clears rules; it needs `confirm: true`) |
<!-- nds:tools-table:end -->

- **3 Live Resources (`resources/read`):** `nds://status`, `nds://rules`, `nds://config` *(secret tokens automatically redacted)*.
- **3 Built-In Prompts (`prompts/get`):** `configure-dark-mode`, `fix-broken-site`, `audit-rules`.

### What Your AI Agent Can Do (Example Prompts)

- **Inspect why a site looks inverted or bright (Read):** *"Check the active Chrome tab and trace which global mode or parent-domain rule applies to `docs.google.com`."* → calls `nds_status` and `nds_get_site_mode(site="docs.google.com")`.
- **Fix a broken web app immediately without reload (Write):** *"Keep `figma.com` and `docs.google.com` in clean `light` mode, and `force` dark mode on `news.ycombinator.com`."* → calls `nds_set_site_mode` (or `nds_bulk_rules` for batch updates), applying live over Native Messaging or reconciling automatically when Chrome reopens.
- **Apply a 1-call preset or pause globally (Write):** *"Switch to Dark Everywhere with safe canvas/office exemptions, or pause dark mode across all tabs while I check color accuracy."* → calls `nds_preset(preset="dark_everywhere_safe")` or `nds_set_paused(paused=true)`.
- **Audit, back up & migrate rules across profiles (Read + Write):** *"Export all my site rules as a portable JSON snapshot, find redundant subdomain overrides, and clean them up."* → calls `nds_list_rules`, `nds_export_rules`, and `nds_remove_site_rule`.
- **Loopback-hardened browser bridge (Guardrail):** Every mutation stays on `127.0.0.1:18435` behind the installer-generated Bearer token, rejects browser `Origin:` headers (`403`), honors `agent_mcp_enabled: false` (`503`), and redacts tokens in `nds://config`.

### Local REST API v1, OpenAPI 3.1 & Real-Time SSE

All tools are also exposed as standard JSON HTTP endpoints on `http://127.0.0.1:18435`:

<!-- nds:routes-table:start (generated from TOOLS_SPEC / ROUTES by `python mcp/native_dark_mcp.py --write-docs`; do not edit by hand) -->
| Method | Route | Purpose |
|---|---|---|
| `GET` | `/.well-known/agent.json` | Machine-readable AI agent discovery manifest |
| `GET` | `/openapi.json` | Full OpenAPI 3.1.0 specification |
| `GET` | `/.well-known/nds-identity?nonce=<hex>` | Server identity proof: `HMAC-SHA256(token, nonce, client address)` for a client nonce, answered without the token so the stdio proxy can verify the bridge before sending it |
| `GET/POST/DELETE` | `/mcp` | Streamable HTTP MCP JSON-RPC 2.0 endpoint |
| `GET` | `/api/v1/status` | Live status snapshot (`?refresh=true` pulls fresh Chrome state) |
| `GET` | `/api/v1/rules` | List/filter rules (`?rule=light&query=google&sort=host`) |
| `GET` | `/api/v1/site?site=<url>` | Resolve effective mode for a URL or hostname |
| `POST` | `/api/v1/site` | Set site rule (`{"site":"docs.google.com","rule":"light"}`) |
| `DELETE` | `/api/v1/site` | Remove site override (`{"site":"docs.google.com"}` or `?site=...`) |
| `POST` | `/api/v1/site/remove` | Remove site override (POST alias of `DELETE /api/v1/site`) |
| `POST` | `/api/v1/mode` | Switch global mode (`{"mode":"blocklist"}` or `{"mode":"allowlist"}`) |
| `POST` | `/api/v1/paused` | Pause/resume/toggle (`{"action":"pause"}` or `{"paused":true}`) |
| `POST` | `/api/v1/rules/bulk` | Batch upsert/remove or snapshot import (`replace` and `reload_tabs` need `confirm: true`; `dry_run: true` previews) |
| `GET` | `/api/v1/export` | Portable JSON rules export (`?include_metadata=true`); both shapes can be restored with `nds_bulk_rules` or the popup **Import** button |
| `POST` | `/api/v1/preset` | Apply 1-call preset (`{"preset":"dark_everywhere_safe"}`; `reset_defaults` needs `confirm: true`) |
| `GET` | `/api/v1/config` | Sanitized bridge configuration (secrets redacted) |
| `GET` | `/api/v1/events` | Real-time `text/event-stream` SSE (`status`, `state_changed`, `chrome_connected`, `active_tab_changed`) |
| `POST` | `/api/v1/tool/<name>` | Direct JSON call to any MCP tool |
<!-- nds:routes-table:end -->

```bash
# The token from ~/.config/native-dark-selector/config.json (agent_remote_token)
AUTH="Authorization: Bearer <token>"

# Inspect live status & active tab
curl -s -H "$AUTH" http://127.0.0.1:18435/api/v1/status

# Exempt a design/docs site cleanly
curl -s -X POST http://127.0.0.1:18435/api/v1/site \
  -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"site":"docs.google.com","rule":"light"}'

# Apply safe Dark Everywhere preset
curl -s -X POST http://127.0.0.1:18435/api/v1/preset \
  -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"preset":"dark_everywhere_safe"}'

# Subscribe to real-time state updates (SSE)
curl -N -H "$AUTH" http://127.0.0.1:18435/api/v1/events
```

See [mcp/README.md](mcp/README.md) for complete setup instructions, remote Bearer auth, and self-test commands (`python3 mcp/native_dark_mcp.py --self-test`).

---

<!-- sovereign-studio:arch:start -->
## Architecture & Signal Flow

<p align="center">
  <img src="docs/assets/architecture.png" alt="Native Dark Selector Architecture & Signal Flow" width="100%" />
</p>
<!-- sovereign-studio:arch:end -->

---

## Repository Layout

```text
native-dark-selector/
├── manifest.json                   # Chrome MV3 manifest (deterministic public key ID)
├── shared.js                       # Pure domain normalization, inheritance & rule resolver
├── background.js                   # MV3 service worker (sync, live injection, Native Messaging bridge)
├── content.js                      # document_start all_frames color-scheme / meta controller
├── popup.html                      # Dark toolbar popup UI
├── popup.js                        # Popup state controller, JSON import/export, MCP indicator
├── popup.css                       # Popup styles
├── styles/                         # Registered before-first-paint CSS for Light / Force rules
├── icons/                          # Active & inactive toolbar/extension icons (16..128 px)
├── mcp/
│   ├── native_dark_mcp.py          # Universal zero-dep Python 3.11+ MCP / REST / OpenAPI / SSE server
│   ├── native_host.py              # Chrome Native Messaging Host (4-byte framing + :18435 HTTP bridge)
│   └── README.md                   # Detailed MCP client configs, REST/SSE API & guardrails
├── skills/
│   └── native-dark-selector/
│       └── SKILL.md                # Portable cross-agent skill definition
├── scripts/
│   ├── install-native-host.ps1     # Windows HKCU Native Messaging Host installer / uninstaller
│   ├── install-native-host.sh      # macOS & Linux user-scope Native Messaging Host installer
│   ├── build.ps1                   # Windows release zip packager
│   └── build.sh                    # macOS & Linux release zip packager
├── tests/                          # node:test suites (shared.js, extension scripts with mocked chrome / DOM) + Python unittest
├── config/
│   └── config.example.json         # ~/.config/native-dark-selector/config.json schema
├── .github/workflows/ci.yml        # Automated JS/JSON/Python/MCP self-test & PII CI pipeline
├── llms.txt                        # Machine-readable AI discovery index
├── AGENTS.md                       # Developer / coding-agent quick context
├── SECURITY.md                     # Security model & vulnerability reporting
├── CONTRIBUTING.md                 # Development & contribution guidelines
└── LICENSE                         # MIT License
```

---

## Quick Start

### 1. Enable Chrome's Native Auto Dark Mode Flag

1. Open `chrome://flags/#enable-force-dark` in Chrome (or Brave / Edge / Chromium).
2. Set **Auto Dark Mode for Web Contents** to **Enabled** (or **Enabled with selective inversion of non-image elements**).
3. Click **Relaunch**.

### 2. Load the Extension (Unpacked)

```bash
git clone https://github.com/mischa-thisness/native-dark-selector.git
```

1. Open `chrome://extensions`.
2. Toggle **Developer mode** ON (top right).
3. Click **Load unpacked** and select your cloned `native-dark-selector` folder.
4. Pin **Native Dark Selector** to your toolbar.
5. **Avoid double-inversion:** Disable or pause JS-based dark extensions (such as Dark Reader) while Chrome's native `#enable-force-dark` filter is enabled.

### 3. Optional: Enable Live AI / MCP Bridge

Install the user-level Chrome Native Messaging Host (requires Python 3.11+, zero pip packages, no Admin/`sudo`):

```powershell
# Windows
.\scripts\install-native-host.ps1
```

Windows PowerShell 5.1 blocks scripts under its default `Restricted` execution policy ("running scripts is disabled on this system"). In that case run the installer for this one invocation with `powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-native-host.ps1` (or `pwsh` instead of `powershell` for PowerShell 7); add `-Uninstall` or other parameters at the end as usual.

```bash
# macOS / Linux
./scripts/install-native-host.sh
```

The installer also generates a random 256-bit Bearer token in `~/.config/native-dark-selector/config.json` (owner-only; an existing token is kept) and prints the MCP URL plus a client config with the `Authorization: Bearer <token>` header filled in. Every HTTP client, including ones on `127.0.0.1`, must send that header; stdio clients read the token from `config.json` themselves. Print the snippet again any time with `python3 mcp/native_dark_mcp.py --print-config http` (or `vscode`, `cursor`, ...).

**Where the host runs from:** the installer copies `mcp/native_host.py` and `mcp/native_dark_mcp.py` into a versioned per-user directory (`%LOCALAPPDATA%\native-dark-selector\host\<version>` on Windows, `~/.local/share/native-dark-selector/host/<version>` on Linux or `$XDG_DATA_HOME`, `~/Library/Application Support/native-dark-selector/host/<version>` on macOS) together with a `SHA256SUMS` file, and the launcher starts that copy with `python -I`. The browser therefore never runs code straight from your checkout, and moving the clone does not break the bridge. The host refuses to start if a copied file no longer matches `SHA256SUMS`. **After a `git pull` or other update, re-run the installer** so the browser picks up the new host; `--uninstall` / `-Uninstall` removes the copy. Both installers always register Chrome and register Brave, Edge, Chromium (and on macOS/Linux, Chrome Beta, Dev and Canary) only when they find that browser, so re-run the installer after installing another browser.

Then click the **MCP** chip in the extension popup and allow **Communicate with cooperating native applications**. The bridge is opt-in: `nativeMessaging` is an optional permission, and until you grant it the extension never launches the native host. The chip turns green (**MCP Live**) once the host has answered and its HTTP bridge is listening. *(The extension works 100% standalone even if you never install the native host.)*

**Bridge permission after an upgrade:** `nativeMessaging` and `tabs` are no longer required permissions. If the chip shows **MCP** and the bridge does not connect after the update, click it once to grant native messaging again.

**Python 3.11 is now the minimum:** 3.9 and 3.10 are end of life, and both scripts exit with a clear message on an older interpreter. If your bridge was installed with an older Python, install 3.11 or newer and re-run the installer, which picks the first new-enough interpreter it finds (`py -3`, `python`, `python3`, versioned `python3.1x` names and Homebrew) or the one you pass with `-PythonPath` / `--python`. The extension now declares Chrome 110 as its minimum version.

**Upgrading from 1.1.0 or earlier:** re-run the installer (or `python3 mcp/native_dark_mcp.py --init-token`) to create the token, then add the printed header to each HTTP MCP / REST client. Until a token exists, loopback clients are still accepted without one.

### 4. Package a Release Archive (Optional)

- **Windows:** `.\scripts\build.ps1`
- **macOS / Linux:** `./scripts/build.sh`

---

## Shortcuts

- `Alt+Shift+N`: Toggle Chrome native dark mode for the current site (only that site's rule changes; while paused globally the new rule takes effect when you resume)
- `Alt+Shift+M`: Pause / resume Chrome native dark mode globally

Customize anytime at `chrome://extensions/shortcuts` (or click **Shortcuts** in the popup footer).

---

## Configuration (`~/.config/native-dark-selector/config.json`)

The Chrome extension works with zero configuration. When using the optional MCP / Native Messaging bridge, runtime settings live outside the repository at `~/.config/native-dark-selector/config.json` (schema in [config/config.example.json](config/config.example.json)) and each browser profile's synced rule state at `~/.config/native-dark-selector/profiles/<profile-id>/state.json`.

| Key | Env Override | Default | Description |
|---|---|---|---|
| `agent_mcp_enabled` | `NDS_MCP_ENABLED` | `true` | Master kill switch for `/mcp`, `/api/v1/*` and stdio tool calls, including offline ones (`false` returns `503` / a JSON-RPC error; offline agent edits are not pushed into Chrome) |
| `agent_remote_token` | `NDS_MCP_TOKEN` | `""` (the installer generates one) | Bearer token checked in constant time. `--init-token` creates a random 256-bit token if none is set |
| `require_token_on_loopback` | *(`true` if `NDS_MCP_TOKEN` set)* | `"auto"` | Require the token from `127.0.0.1` clients too. `"auto"` (or `null`) means on whenever a token is set; `false` opts loopback clients out. `true` with an empty token refuses every request (`500 auth_misconfigured`) |
| `http_host` | `NDS_MCP_HOST` | `"127.0.0.1"` | HTTP bridge bind host. A non-loopback value is refused unless `allow_remote` is on and a token is set |
| `allow_remote` | `NDS_MCP_ALLOW_REMOTE` (or `--allow-remote`) | `false` | Explicit opt-in for binding a non-loopback `http_host`. Transport is plain HTTP: use a TLS-terminating proxy or tunnel |
| `http_port` | `NDS_MCP_PORT` | `18435` | HTTP bridge bind port |
| `http_allowed_hosts` | — | `[]` | Extra exact `Host` header values to accept besides `127.0.0.1`, `localhost` and `[::1]` on the bridge port (for example the public name of a TLS reverse proxy). Requests using them always need the Bearer token |
| `extension_id` | — | `"gahpeifhefgehkjjbnjhflncnoonkhkl"` | Extension ID reported in `nds_status` (the installer's `-ExtensionId` / `--extension-id` sets the allowed origin) |
| `auto_reload_on_bulk` | — | `false` | Default for `reload_tabs` in `nds_bulk_rules` / `POST /api/v1/rules/bulk` when the call does not pass it |

*(Set `NDS_STATE_DIR` to relocate `state.json` and `config.json`, or `NDS_MCP_URL` to point stdio mode at a custom HTTP bridge URL.)*

**Validation.** `config.json` is validated every time it is read, and problems are logged to the host's stderr and reported in `nds_status` under `agent_safety.config_errors` / `config_warnings`:

- A file that is not valid JSON or not an object, or a wrong type for `agent_mcp_enabled`, `agent_remote_token`, `require_token_on_loopback`, `allow_remote` or `http_allowed_hosts`, **fails closed**: `/mcp` and `/api/v1/*` answer `503` until the file is fixed (`NDS_MCP_ENABLED=1` cannot override this).
- An invalid `http_port` (not an integer from 1 to 65535), `http_host`, `extension_id` or `auto_reload_on_bulk` falls back to its default with a warning. Unknown keys are ignored with a warning; the retired `native_host_name` key is ignored silently.
- `http_host` may be an IPv6 literal such as `"::1"`; URLs are printed with brackets (`http://[::1]:18435/mcp`).

**Several browsers or profiles.** The installer registers the same host for Chrome, Edge, Brave and Chromium, and every browser profile that runs the extension starts its own host. Each profile generates a random id (kept in `chrome.storage.local`, never synced) and sends it in `hello`; the host then keeps that profile's rule mirror in `profiles/<profile-id>/state.json`, so profiles never read or overwrite each other's rules. Only one host can own the HTTP port (on Windows the bridge binds with `SO_EXCLUSIVEADDRUSE`): the others run sync-only, report `serverUrl: null` to the extension (the popup shows **MCP Sync**) and `bridge.http_listening: false` in `nds_status`, and keep retrying the port in the background (quickly for the first seconds, which covers an extension reload while the previous host is still exiting, then every 30 s), so a sync-only host takes over and tells the extension when the owning browser closes. Agents always act on the profile whose host owns the port (`bridge.profile_id` in `nds_status`); stdio offline mode uses the profile recorded in `profiles/active-profile.json`. On upgrade, the first profile to connect adopts the shared `state.json` of older releases, including offline agent edits not yet pushed into Chrome. To serve several profiles to agents at once, give each its own `NDS_STATE_DIR` and `http_port`.

---

## Security Model

- **Zero Cloud & Zero Telemetry:** Everything runs locally inside Chrome and on `127.0.0.1`; cross-device sync uses only Chrome's built-in `chrome.storage.sync`.
- **DNS-Rebinding Defense:** Every HTTP endpoint on `:18435` rejects requests whose `Host` header is not `127.0.0.1`, `localhost` or `[::1]` with the bridge port (`421 host_not_allowed`), unless the value is listed in `http_allowed_hosts` and a valid Bearer token is sent.
- **Browser CSRF Defense:** Every HTTP endpoint rejects any request carrying a browser `Origin:` header (`403 browser_origin_forbidden`) or a page-initiated `Sec-Fetch-Site` header, requires `Content-Type: application/json` on request bodies (`415`), closes the connection after every error reply, and returns `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.
- **Constant-Time Auth & Secret Redaction:** The installer generates `agent_remote_token`, and once it is set every request, loopback included, needs `Authorization: Bearer <token>`, verified via `hmac.compare_digest` (other local accounts on a shared machine can reach `127.0.0.1` too). `"require_token_on_loopback": true` without a token fails closed. Remote requests are always denied unless the token is configured and matches. "Remote" means a non-loopback peer, a non-loopback `Host`, or any request carrying `Forwarded` / `X-Forwarded-*` / `X-Real-IP` headers, because a local reverse proxy or tunnel (`tailscale serve`, `ngrok`, `cloudflared`, `ssh -R`) connects from `127.0.0.1` on behalf of remote users. The server refuses to bind a non-loopback address unless `allow_remote` is enabled and a token is set, and it speaks plain HTTP only, so remote use requires TLS in front of it. `nds://config` and `GET /api/v1/config` automatically mask secret tokens as `***REDACTED***`.
- **Confirmed Destructive Calls & Audit Log:** `nds_bulk_rules(strategy="replace")`, an explicit `reload_tabs: true` and `nds_preset(preset="reset_defaults")` change nothing without `confirm: true` and return a preview instead (`dry_run: true` previews any bulk or preset call). Bulk reloads touch only open tabs whose host rule changed. Every applied change is appended to the owner-only `audit.log` in the state directory (time, transport, tool, diff).
- **Extension-ID-Restricted Native Messaging:** Only the configured extension ID (`chrome-extension://gahpeifhefgehkjjbnjhflncnoonkhkl/`) may launch `com.native_dark_selector.host`; the browser enforces this and the host checks it again. The ID comes from a public key, so it rules out accidental collisions but not an unpacked copy that reuses the key (see [SECURITY.md](SECURITY.md)).

See [SECURITY.md](SECURITY.md) for the complete threat model and disclosure process.

---

## AI Authorship & Provenance

This project — including its native platform implementations, embedded & stdio MCP/REST/OpenAPI/SSE server, CLI tooling, test suites, CI workflows, and documentation — was generated and built by **Gemini 4 Neon (Extra High / XHigh reasoning effort)** in **Google Antigravity**, under the direction, testing, and architectural review of Mischa.

---

## Documentation

- [mcp/README.md](mcp/README.md) — Streamable HTTP & stdio MCP setup, Native Messaging Host installer, 10 tools, 3 resources, 3 prompts, REST/SSE API, and guardrails.
- [llms.txt](llms.txt) — Concise machine-readable index for LLMs and autonomous coding agents.
- [AGENTS.md](AGENTS.md) — Developer & coding-agent workspace orientation.
- [skills/native-dark-selector/SKILL.md](skills/native-dark-selector/SKILL.md) — Drop-in portable AI agent skill.
- [config/config.example.json](config/config.example.json) — Complete `~/.config/native-dark-selector/config.json` schema.
- [CHANGELOG.md](CHANGELOG.md) — Release history and notable changes.
- [SECURITY.md](SECURITY.md) — Security architecture and vulnerability disclosure policy.
- [CONTRIBUTING.md](CONTRIBUTING.md) — Verification checklist and PR guidelines.
- [LICENSE](LICENSE) — MIT License.
