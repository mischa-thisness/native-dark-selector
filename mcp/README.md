# MCP & AI Agent Integration (`native-dark-selector` v1.1.0)

`native-dark-selector` ships with a loopback **Streamable HTTP MCP, REST v1, OpenAPI 3.1, and SSE Native Messaging bridge** (`127.0.0.1:18435`) using zero third-party packages (pure Python 3.11+ standard library).

It supports two seamless modes:

1. **Live Chrome Native Messaging Bridge (`mcp/native_host.py`, recommended):** When installed via `scripts/install-native-host.ps1` (Windows) or `scripts/install-native-host.sh` (macOS/Linux), Chrome launches the native host automatically and keeps a loopback HTTP bridge live at `http://127.0.0.1:18435`:
   - **Streamable HTTP MCP:** `POST http://127.0.0.1:18435/mcp`
   - **Local REST API v1 + OpenAPI 3.1:** `GET http://127.0.0.1:18435/openapi.json` & `/api/v1/*`
   - **Live Server-Sent Events (SSE):** `GET http://127.0.0.1:18435/api/v1/events`
   - **Agent Discovery Manifest:** `GET http://127.0.0.1:18435/.well-known/agent.json`
2. **Universal Stdio MCP (`mcp/native_dark_mcp.py`):** Proxies live to `http://127.0.0.1:18435/mcp` whenever Chrome (or `--http`) is running, and automatically falls back to reading/writing `~/.config/native-dark-selector/state.json` when Chrome is closed. The next time Chrome launches, `native_host.py` reconciles offline MCP edits straight into `chrome.storage.sync` and all open tabs. Offline edits are stored in `state.json` as a `pending` delta (the rules, mode and pause state the agent changed, with `auto` for a removed rule), and only that delta is merged into the browser's current config, so changes made in the popup or synced in from another device while the browser was closed are kept. Until then a browser `state_sync` or `nds_status(refresh=true)` keeps the pending edits on top of the browser's config, and `nds_status` reports `bridge.pending_offline_edits`. A `state.json` from an older release, which marked offline edits only by timestamp, is migrated by setting its rules again without removing any rule in the browser.

---

## 1-Step Client Setup

### Step 0 (Optional, Recommended): Install the Chrome Native Messaging Host

Enables instant live bidirectional sync with open Chrome tabs and starts `http://127.0.0.1:18435/mcp` automatically whenever Chrome is open (no Admin/`sudo` required):

```powershell
# Windows (Chrome, Brave, Edge, Chromium — HKCU)
.\scripts\install-native-host.ps1
```

Windows PowerShell 5.1 blocks scripts under its default `Restricted` execution policy ("running scripts is disabled on this system"). In that case run the installer for this one invocation with `powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-native-host.ps1` (or `pwsh` instead of `powershell` for PowerShell 7); add `-Uninstall` or other parameters at the end as usual.

```bash
# macOS / Linux (Chrome, Chromium, Brave, Edge — user scope)
./scripts/install-native-host.sh
```

**Where the host runs from:** the installer copies `mcp/native_host.py` and `mcp/native_dark_mcp.py` into a versioned per-user directory (`%LOCALAPPDATA%\native-dark-selector\host\<version>` on Windows, `~/.local/share/native-dark-selector/host/<version>` on Linux or `$XDG_DATA_HOME`, `~/Library/Application Support/native-dark-selector/host/<version>` on macOS) together with a `SHA256SUMS` file, and the launcher starts that copy with `python -I`. The browser therefore never runs code straight from your checkout, and moving the clone does not break the bridge. The host refuses to start if a copied file no longer matches `SHA256SUMS`. **After a `git pull` or other update, re-run the installer** so the browser picks up the new host; `--uninstall` / `-Uninstall` removes the copy. Both installers always register Chrome and register Brave, Edge, Chromium (and on macOS/Linux, Chrome Beta, Dev and Canary) only when they find that browser, so re-run the installer after installing another browser.

Then click the **MCP** chip in the extension popup and allow native messaging. `nativeMessaging` is an optional permission, so the extension launches the host only after you grant it (once per browser profile; after an upgrade from 1.1.0 or earlier, click the chip again if the bridge does not connect).

The installer also generates a random Bearer token in `~/.config/native-dark-selector/config.json` (kept if one exists) and prints the client config below with the header filled in. Every HTTP client, loopback included, must send it. Run `python3 mcp/native_dark_mcp.py --init-token` to create it by hand.

*(You can also run the HTTP server standalone without installing the native host: `python3 mcp/native_dark_mcp.py --http --port 18435`.)*

### Option A — Streamable HTTP MCP (Recommended)

Works with **Antigravity, Cursor, Claude Code, Codex, Windsurf, OpenAI Agents SDK**:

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

**VS Code (`.vscode/mcp.json`):**

```json
{
  "servers": {
    "native-dark-selector": {
      "type": "http",
      "url": "http://127.0.0.1:18435/mcp",
      "headers": { "Authorization": "Bearer <agent_remote_token from config.json>" }
    }
  }
}
```

`--print-config` fills in the real port and token; keep the output private.

### Option B — Stdio MCP (Claude Desktop / Offline Fallback)

Works even when Chrome is closed (auto-proxies to `:18435/mcp` when live, falls back to `~/.config/native-dark-selector/state.json` when offline):

How the stdio server routes each message:

- It parses every line first, so each reply carries the request's `id`. A line that is not JSON gets a `-32700 Parse error`.
- While the bridge accepts connections, messages go to it over one kept-alive loopback connection. A refusal from the bridge (`401 unauthorized`, `503 agent_mcp_disabled`, ...) comes back as a JSON-RPC error with code `-32001` and the HTTP body under `error.data`; notifications never get a reply.
- Only when no connection to the bridge can be opened (nothing was sent) does the message run against `state.json`. A failed connect is remembered for 15 s, so offline mode does not retry the port on every message.
- If the bridge accepted the request but did not answer (timeout or reset), the reply is a `-32001` error with `error.data.error = "bridge_no_reply"`. The call is never re-run offline, because it may already have been applied; check `nds_status` before retrying.
- With a token configured (the installer always sets one), every new connection first proves the server's identity: the proxy sends a fresh random nonce to `GET /.well-known/nds-identity`, which the bridge answers with `HMAC-SHA256(token, nonce, client address:port)` without needing the token itself; binding the proof to the connection's address means an impostor cannot relay the nonce to the real bridge and replay its answer. Only if the proof matches is the `Authorization: Bearer` header sent. A process squatting the port (for example another local account that bound it before Chrome started) never receives the token or the request; the agent gets a `-32001` error with `error.data.error = "bridge_identity_unverified"`, which also appears when `NDS_MCP_TOKEN` does not match `config.json`. The proxy uses `http.client` directly, so `HTTP(S)_PROXY` settings are never consulted.
- `NDS_MCP_URL` may point at another bridge, but with a token set it must be a loopback address or `https://`; a plain `http://` URL to any other host is refused (the stdio server then runs offline) so the token never crosses the network unencrypted.
- `--no-proxy` skips the bridge and always uses `state.json`.
- Offline mode reads and writes the state of the browser profile whose native host last owned the HTTP port (`profiles/active-profile.json` in the state directory; each profile keeps its own `profiles/<profile-id>/state.json`), so offline edits reach that profile when its browser next connects.
- Parallel tool calls are safe: every mutating call (and every sync from Chrome) runs its read, Chrome round trip and write as one unit, one at a time, and the extension applies agent commands, popup edits and keyboard shortcuts in a single queue, so no call silently drops another's change.
- A `state.json` that exists but cannot be parsed is never treated as "no rules": tools answer `state_file_corrupt` (or `state_file_unreadable` for an I/O error) and change nothing. Fix or delete the file; when the browser next connects, the extension's config replaces it and the bad file is kept as `state.json.corrupt-<time>`.

```json
{
  "mcpServers": {
    "native-dark-selector": {
      "command": "python3",
      "args": ["/absolute/path/to/native-dark-selector/mcp/native_dark_mcp.py"]
    }
  }
}
```

Generate a ready-to-paste config snippet for your client:

```bash
python3 mcp/native_dark_mcp.py --print-config http
python3 mcp/native_dark_mcp.py --print-config stdio
python3 mcp/native_dark_mcp.py --print-config claude
python3 mcp/native_dark_mcp.py --print-config cursor
python3 mcp/native_dark_mcp.py --print-config antigravity
python3 mcp/native_dark_mcp.py --print-config codex
python3 mcp/native_dark_mcp.py --print-config vscode
```

---

## MCP Capabilities

Supports MCP JSON-RPC 2.0 protocol versions `2024-11-05` through `2026-01-26`, tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), `structuredContent`, `ping`, and `notifications/initialized`.

### 10 Tools (Read & Write)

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

*`nds_preset`: only `reset_defaults` clears existing site rules, and it needs `confirm: true`; all other presets preserve user rules.*

*`nds_bulk_rules`: `strategy: "replace"` discards every rule that is not in the supplied `snapshot` or `rules` object; `merge` (the default) only adds, updates, or removes the entries you name. `snapshot` accepts both export shapes: the plain `{ enabled, mode, rules }` object and the `include_metadata=true` wrapper (`{ ..., config: { enabled, mode, rules } }`). A `replace` call whose snapshot has no `rules` object returns `invalid_snapshot`, and a `replace` call with neither `snapshot` nor `rules` returns `missing_rules`; nothing is changed in either case. Pass `rules: {}` to clear all rules on purpose. `replace` and an explicit `reload_tabs: true` need `confirm: true`; `reload_tabs` reloads only open tabs whose host rule the call changed.*

**Confirmation and dry run.** `nds_bulk_rules(strategy="replace")`, `nds_bulk_rules(reload_tabs=true)` and `nds_preset(preset="reset_defaults")` change nothing unless the call also passes `confirm: true`; without it they return `confirmation_required` together with the preview (`added` / `updated` / `removed` hosts, `diff` with mode and pause changes, `reload_hosts`). Pass `dry_run: true` to any `nds_bulk_rules` or `nds_preset` call to get the same preview without applying it. `auto_reload_on_bulk: true` in `config.json` is the owner's own opt-in and does not need `confirm`. The same rules apply to `POST /api/v1/rules/bulk` and `POST /api/v1/preset`.

**Write results.** With the browser connected, a write tool returns `ok: true, chrome_synced: true` once the extension has saved the change. If the extension refuses it (for example a host its own validation rejects, or a storage quota error), the tool returns `ok: false` with the extension's `error` and `applied: false`, and `state.json` is not changed. If the extension does not answer within the bridge timeout, the tool returns `ok: false, error: "chrome_command_timeout", applied: "unknown"`: the change may or may not have been applied, nothing is saved locally, and the next write first pulls the browser's live config (a late answer is still applied when it arrives). Only when no browser is connected does a write return `ok: true, chrome_synced: false`; it is then kept in `state.json` as a pending offline edit and merged into the browser on its next connect.

### 3 Live Resources (`resources/read`)

- `nds://status` — Full live status snapshot JSON
- `nds://rules` — Complete sorted per-site rules list and map with effective actions
- `nds://config` — Current `~/.config/native-dark-selector/config.json` *(secret tokens automatically redacted)*

### 3 Built-In Prompts (`prompts/get`)

- `configure-dark-mode` (`preference` optional) — Set up global strategy and starter site exceptions
- `fix-broken-site` (`site` required, `symptom` optional) — Inspect a site and apply `light` or `force`
- `audit-rules` — Back up rules, flag redundant/conflicting rules, and suggest cleanups

---

## Local REST API v1, OpenAPI 3.1 & SSE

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

# Check live status
curl -s -H "$AUTH" http://127.0.0.1:18435/api/v1/status

# Exempt a site where Chrome Auto Dark Mode inverts canvas colors
curl -s -X POST http://127.0.0.1:18435/api/v1/site \
  -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"site":"figma.com","rule":"light"}'

# Stream real-time updates (SSE)
curl -N -H "$AUTH" http://127.0.0.1:18435/api/v1/events
```

---

## Safety & Security Guardrails

- **Loopback-Only by Default:** Binds `127.0.0.1:18435` (override port via `NDS_MCP_PORT` or `config.json`).
- **DNS-Rebinding Block:** Rejects any request whose `Host` header is not `127.0.0.1`, `localhost` or `[::1]` with the bridge port (`421 host_not_allowed`). Clients must connect to one of those names; add other exact `Host` values to `http_allowed_hosts` in `config.json` (they always require the Bearer token).
- **Browser CSRF Block:** Rejects any request containing a browser `Origin:` header with `403 browser_origin_forbidden` (and page-initiated `Sec-Fetch-Site` requests with `403 browser_request_forbidden`), and sets `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.
- **JSON Bodies Only, Errors Close the Connection:** `POST`/`DELETE` bodies must carry `Content-Type: application/json` (`415 unsupported_media_type` otherwise). Every `4xx`/`5xx` reply is sent with `Connection: close`.
- **Constant-Time Bearer Auth, On by Default:** The installer (or `--init-token`) writes a random 256-bit `agent_remote_token` to an owner-only `config.json`. While a token is set, every request, loopback included, needs `Authorization: Bearer <token>` (`require_token_on_loopback` defaults to `"auto"`; set it to `false` to exempt loopback clients). `"require_token_on_loopback": true` with an empty token fails closed (`500 auth_misconfigured`). `NDS_MCP_TOKEN` overrides the token for the process it is set in.
- **Remote Access Is Opt-In and Needs TLS:** A non-loopback `http_host` / `--host` is refused unless `--allow-remote` (or `"allow_remote": true`, `NDS_MCP_ALLOW_REMOTE=1`) is given and a token is set. The server speaks plain HTTP only, so reach it remotely through a TLS-terminating proxy or tunnel, add that proxy's public `Host` value to `http_allowed_hosts`, and set `"require_token_on_loopback": true`. Requests that arrive with `Forwarded` / `X-Forwarded-*` / `X-Real-IP` headers or a non-loopback `Host` always need the token, even though the proxy connects from `127.0.0.1`.
- **Master Kill Switch:** Set `"agent_mcp_enabled": false` in `config.json` (or `NDS_MCP_ENABLED=false`) to disable `/mcp` and `/api/v1/*` (`503 agent_mcp_disabled`). Stdio clients get a JSON-RPC `-32001 agent_mcp_disabled` error for `tools/call` and `resources/read`, also when running offline, and the native host does not push offline agent edits into Chrome while the switch is off (Chrome's config replaces them).
- **Automatic Secret Redaction:** `nds://config` and `GET /api/v1/config` always redact `agent_remote_token`.
- **Resource Limits:** Sockets time out after 15 s without traffic (idle keep-alive clients and stalled requests are disconnected), at most 32 connections are served at once (`503 server_busy` beyond that), at most 8 `/api/v1/events` streams may be open (`503 too_many_event_streams`), each stream is closed after 30 minutes (EventSource clients reconnect automatically), and a JSON-RPC batch may hold at most 20 entries (`-32600 Invalid Request` otherwise).
- **Owner-Only Files:** On macOS and Linux the state directory is kept at mode `0700` and `state.json` / `config.json` are written `0600` (Windows relies on the user-profile ACL). Files from older releases are tightened on the next write. `install-native-host.* --uninstall` removes `state.json` and the per-profile `profiles/` directory and lists what it keeps; add `--purge` (`-Purge` on Windows) to also delete `config.json`, `native-host.log*` and `audit.log*`.
- **Audit Log:** Every applied change made through a tool (`nds_set_site_mode`, `nds_remove_site_rule`, `nds_set_global_mode`, `nds_set_paused`, `nds_bulk_rules`, `nds_preset`) is appended as one JSON line to `audit.log` in the state directory: time, transport (`http-mcp` / `http-rest` with `:loopback`, `:proxied` or `:remote`, `stdio-offline`, or `direct`), tool, arguments (sites as hostnames, bulk payloads as counts) and the resulting diff. The file is owner-only like `state.json`, rotates to `audit.log.1` at 1 MiB, and is removed by `--uninstall --purge`. Dry runs and refused calls are not logged.
- **Invalid Config Fails Closed:** A `config.json` that is not valid JSON, or has a wrong type for an auth or exposure key, disables `/mcp` and `/api/v1/*` (`503`) until it is fixed. `nds_status` lists the reason under `agent_safety.config_errors`.

## Diagnostics

- **Host log:** The native host writes warnings (invalid config, unreadable `state.json`, HTTP port unavailable, failed Chrome commands) to stderr (Chrome's own log) and to `native-host.log` in the state directory (`~/.config/native-dark-selector/` or `NDS_STATE_DIR`; rotated at 512 KiB, 2 backups). Set `NDS_LOG_LEVEL=DEBUG` to also log HTTP access lines. Nothing is ever written to stdout.
- **`nds_status`:** `bridge.http_listening` / `bridge.http_error` show whether this host owns the HTTP port (`false` means another browser profile or a standalone `--http` server does, and this host runs sync only while it retries the port in the background, quickly at first and then every 30 s; when a retry binds, the host sends the extension a `bridge_status` message), `bridge.profile_id` the browser profile whose rules this host mirrors, `bridge.last_bridge_error` the last failed Chrome command, and `agent_safety.config_ok` / `config_errors` / `config_warnings` the result of validating `config.json`.
- **Popup chip:** **MCP Live** only after the host has answered and its HTTP bridge is listening; **MCP Sync** when the host is connected but sync-only; **MCP Error** when the host kept failing at startup and the extension stopped relaunching it; **MCP** otherwise, including before native messaging is allowed (click the chip to grant it). Hover the chip, or click it to retry, to see the last error.
- **Reconnects:** when the host exits, the extension retries after 2 s, 5 s, 15 s and 60 s; a connection that stayed up for 10 s starts the sequence over. After 5 failures in a row (or at once for `Failed to start native messaging host`, i.e. a launcher that cannot run, such as after moving the checkout) it stops and shows **MCP Error** until you click the chip, grant the permission again or restart the browser. The stop is kept in `chrome.storage.session`, so a service worker that wakes up later does not start another round. Check `native-host.log` in the state folder or re-run the installer, then click the chip.
- **Version check:** the extension and the host exchange a native protocol version in `hello` / `hello_ack` (frames and commands are documented in [PROTOCOL.md](PROTOCOL.md)). On a mismatch, for example after a `git pull` that updated the extension but not the installed host, the extension drops the connection and shows **MCP Error** with both versions, and the host serves agents in offline mode with `bridge.last_bridge_error.error = "protocol_mismatch"`. Reload the extension and re-run the installer from the same release, then click the chip.
- **Extension debug logging:** Errors the extension normally ignores (closed tabs, restricted pages) are logged with `console.debug` when debugging is on. Turn it on from the service worker console (`chrome://extensions` > Native Dark Selector > *service worker*): `chrome.storage.local.set({ nds_debug: true })`, and off with `chrome.storage.local.remove("nds_debug")`.

## Self-Test Verification

Run the isolated self-test suite anytime (uses a temporary directory — zero mutation to your real `~/.config/native-dark-selector/`):

```bash
python3 mcp/native_dark_mcp.py --self-test
python3 mcp/native_host.py --self-test
```
