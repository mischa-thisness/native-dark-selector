# Native Dark Selector — Workspace Context (v1.2.1)

Read `README.md`, `SECURITY.md`, and `mcp/README.md` for architecture, Chrome Native Messaging bridge details, security guardrails, and setup instructions.

## Quick Orientation
- **Public Repo (MIT):** `https://github.com/mischa-thisness/native-dark-selector`
- **Components:**
  - **Chrome MV3 Extension (repo root):**
    - `manifest.json`: MV3 manifest (`version` must stay aligned with `SERVER_VERSION` in `mcp/native_dark_mcp.py`, enforced by `tests/native-protocol.test.js`; deterministic RSA **public** key -> Extension ID `gahpeifhefgehkjjbnjhflncnoonkhkl` for cross-device `chrome.storage.sync` & Native Messaging `allowed_origins`).
    - `shared.js`: Pure domain normalization (`normalizeHost`), protected URL filtering (`isProtectedUrl`), rule inheritance (`findMatchingRule`: exact -> `www.` alias -> parent domain), action resolution (`resolveEffectiveAction`), and the `chrome.storage.sync` layout (`configFromStorage` / `planConfigWrite`: a `nds_meta_v2` item plus 32 hashed `nds_rules_v2_*` shards supporting up to 2,000 rules; the legacy `nds_config_v1` item is migrated by `background.js`).
    - `content.js`: `document_start` (`all_frames: true`) injector controlling Blink `WebContentsForceDark` via CSS `color-scheme` and `<meta name="color-scheme">` (`native-dark`, `force-dark`, `opt-out`, `smart-opt-out`) with zero page reload, DOM fingerprint removal, pre-1.2 legacy marker cleanup (`__nds_color_scheme_style__` / `data-nds-*`), and `DOMContentLoaded` early-load attachment guard.
    - `styles/opt-out.css`, `styles/force-dark.css`: registered by `background.js` from `compileStaticStyleScripts` (`shared.js`) for explicit Light/Force rules so they apply before first paint; `content.js` overrides them from the same `nds` cascade layer on live changes.
    - `background.js`: Sender-checked MV3 service worker managing `chrome.storage.sync`, mutation locking, instant tab broadcasts/fallback injection, toolbar icon/badge updates, `Alt+Shift+N` / `Alt+Shift+M` commands, pending popup-edit recovery after `chrome.runtime.reload()`, and optional bidirectional Chrome Native Messaging bridge (`com.native_dark_selector.host`).
    - `popup.html`, `popup.js`, `popup.css`: Dark toolbar popup UI with 4-way per-site control (`Auto`/`Dark`/`Force`/`Light`), global mode cards, rule manager, JSON Import/Export, MCP bridge indicator, and unpacked stale-worker self-heal (`dcc0d70`: queues edits in `chrome.storage.local` with 15 s TTL / 10 s cooldown and invokes `chrome.runtime.reload()`).
  - **AI / MCP Bridge (`mcp/`, `skills/`, `llms.txt`):**
    - `mcp/native_dark_mcp.py`: Pure Python 3.11+ stdlib universal MCP server (`v1.2.1`; stdio proxy + offline `state.json` delta fallback + `--http` Streamable HTTP MCP `/mcp`, REST API v1 `/api/v1/*`, OpenAPI 3.1 `/openapi.json`, `/.well-known/agent.json`, SSE `/api/v1/events`, `--print-config`, `--init-token`, `--check-docs` / `--write-docs`, `--self-test`). Enforces strict `Host:` allowlist (`421`), HTTP smuggling checks, `Origin:` CSRF rejection (`403`), constant-time Bearer auth on loopback too (`require_token_on_loopback: "auto"`), fail-closed config loader (`503`), and destructive `confirm: true` gates.
    - `mcp/native_host.py`: Pure Python 3.11+ stdlib Chrome Native Messaging Host (`com.native_dark_selector.host`) speaking 4-byte length-prefixed JSON framing on binary stdio, verifying `SHA256SUMS` for installed copies, and hosting the live loopback HTTP/MCP/SSE server on `127.0.0.1:18435`.
    - `skills/native-dark-selector/SKILL.md`: Portable drop-in agent skill.
  - **Installers & Packagers (`scripts/`):**
    - `scripts/install-native-host.ps1` (Windows HKCU Registry, no Admin) & `scripts/install-native-host.sh` (macOS/Linux user NativeMessagingHosts, no sudo).
    - `scripts/build.ps1` & `scripts/build.sh` (create `dist/native-dark-selector-v<ver>-chrome.zip`).
- **Configuration & State:** Runtime state and server guardrails live strictly outside the repo in `~/.config/native-dark-selector/` (`state.json` and `config.json`; schema in `config/config.example.json`). Never commit personal paths, hostnames, IPs, tokens, or `.pem` private keys.
- **Verification Commands:**
  - `node --check shared.js background.js content.js popup.js`
  - `python3 -m py_compile mcp/native_dark_mcp.py mcp/native_host.py`
  - `python3 mcp/native_dark_mcp.py --check-docs` (verifies `<!-- nds:* -->` generated tables in `README.md`, `mcp/README.md`, and `llms.txt`)
  - `python3 mcp/native_dark_mcp.py --self-test`
  - `python3 mcp/native_host.py --self-test`
  - `node --test tests/*.test.js` and `python3 -m unittest discover -s tests -v` (124+ stdlib tests; the unittest suite also runs both self-tests)
