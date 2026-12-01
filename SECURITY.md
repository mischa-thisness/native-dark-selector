# Security Policy

## Security Model & Guardrails

Native Dark Selector is designed as a **zero-cloud, local-first** Chrome MV3 extension with an optional loopback AI/MCP Native Messaging bridge:

- **Zero Telemetry & Zero Cloud Backends:** The extension never sends browsing history, hostnames, or rules to any third-party server. Cross-device rule synchronization uses only Chrome's built-in `chrome.storage.sync`.
- **Public Manifest Key Only:** `manifest.json` includes an RSA **public** key (`SubjectPublicKeyInfo`) so unpacked installs retain a deterministic Extension ID (`gahpeifhefgehkjjbnjhflncnoonkhkl`) for `chrome.storage.sync` and Native Messaging `allowed_origins`. No private key (`.pem`) is ever stored or distributed in this repository.
- **Minimal DOM Footprint:** `content.js` injects only a single `<style>` / `<meta name="color-scheme">` hint and never executes remote code or reads page content/cookies/credentials. Protected Chrome pages (`chrome://`, `chrome-extension://`, Chrome Web Store) are strictly excluded.
- **Loopback-Only MCP & REST Bridge (`127.0.0.1:18435`):**
  - The optional Native Messaging Host (`mcp/native_host.py`) and standalone HTTP server (`mcp/native_dark_mcp.py --http`) bind exclusively to `127.0.0.1` by default.
  - **DNS-Rebinding Protection:** Every HTTP route rejects requests whose `Host` header is not exactly `127.0.0.1:<port>`, `localhost:<port>` or `[::1]:<port>` for the bound port with `421 Misdirected Request` (`host_not_allowed`). A page that rebinds its own hostname to `127.0.0.1` still sends its own hostname in `Host`, so it cannot read `/api/v1/*` or the SSE stream. Other `Host` values are accepted only when listed in `http_allowed_hosts`, and then only with a valid Bearer token.
  - **CSRF Protection:** Every HTTP route rejects any request containing a browser `Origin:` header with `403 Forbidden` (`browser_origin_forbidden`), and any request whose `Sec-Fetch-Site` header shows it was started by a web page (`browser_request_forbidden`). Request bodies must be sent as `Content-Type: application/json` (`415` otherwise), which a cross-site form or `no-cors` fetch cannot do. Every error reply (`4xx`/`5xx`) is sent with `Connection: close` and the connection is closed, so the unread body of a rejected request can never be parsed as a second request. All replies set `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.
  - **Constant-Time Bearer Authentication:** Non-loopback requests are blocked unless `agent_remote_token` is configured and matched using `hmac.compare_digest` via `Authorization: Bearer <token>`. Setting `NDS_MCP_TOKEN` or `"require_token_on_loopback": true` enforces Bearer auth on loopback as well.
  - **Master Kill Switch:** Set `"agent_mcp_enabled": false` in `~/.config/native-dark-selector/config.json` (or `NDS_MCP_ENABLED=false`) to immediately disable all `/mcp` and `/api/v1/*` routes (`503 Service Unavailable`).
  - **Automatic Secret Redaction:** `nds://config` and `GET /api/v1/config` automatically mask any token/secret/password field as `***REDACTED***`.
  - **Origin-Locked Native Messaging:** The Native Messaging host manifest (`com.native_dark_selector.host.json`) restricts connections strictly to `chrome-extension://gahpeifhefgehkjjbnjhflncnoonkhkl/` (or the user's explicit `--extension-id`).

## Reporting a Vulnerability

If you discover a security vulnerability in Native Dark Selector or its MCP/Native Messaging bridge:

1. **Do not** open a public issue with exploit details.
2. Report privately via [GitHub Security Advisories](https://github.com/mischa-thisness/native-dark-selector/security/advisories/new).
3. Include affected component (`background.js`, `content.js`, `mcp/native_dark_mcp.py`, `mcp/native_host.py`, or installer scripts), reproduction steps, and potential impact.

Reports are triaged promptly and coordinated fixes will be credited upon disclosure unless anonymity is requested.
