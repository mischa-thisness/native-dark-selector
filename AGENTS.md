# Native Dark Selector — Workspace Context

Read `README.md` and `mcp/README.md` for architecture, Chrome Native Messaging bridge details, and setup instructions.

## Quick Orientation
- **Public Repo (MIT):** `https://github.com/mischa-thisness/native-dark-selector`
- **Components:**
  - **Chrome MV3 Extension (repo root):**
    - `manifest.json`: MV3 manifest (deterministic RSA **public** key -> Extension ID `gahpeifhefgehkjjbnjhflncnoonkhkl` for cross-device `chrome.storage.sync` & Native Messaging `allowed_origins`).
    - `shared.js`: Pure domain normalization (`normalizeHost`), protected URL filtering (`isProtectedUrl`), rule inheritance (`findMatchingRule`: exact -> `www.` alias -> parent domain), action resolution (`resolveEffectiveAction`), and the `chrome.storage.sync` layout (`configFromStorage` / `planConfigWrite`: a `nds_meta_v2` item plus 32 hashed `nds_rules_v2_*` shards; the legacy `nds_config_v1` item is migrated by `background.js`).
    - `content.js`: `document_start` (`all_frames: true`) injector controlling Blink `WebContentsForceDark` via CSS `color-scheme` and `<meta name="color-scheme">` (`native-dark`, `force-dark`, `opt-out`, `smart-opt-out`) with zero page reload.
    - `styles/opt-out.css`, `styles/force-dark.css`: registered by `background.js` from `compileStaticStyleScripts` (shared.js) for explicit Light/Force rules so they apply before first paint; `content.js` overrides them from the same `nds` cascade layer on live changes.
    - `background.js`: MV3 service worker managing `chrome.storage.sync`, instant tab broadcasts/fallback injection, toolbar icon/badge updates, `Alt+Shift+N` / `Alt+Shift+M` commands, and optional bidirectional Chrome Native Messaging bridge (`com.native_dark_selector.host`).
    - `popup.html`, `popup.js`, `popup.css`: Dark toolbar popup UI with 4-way per-site control (`Auto`/`Dark`/`Force`/`Light`), global mode cards, rule manager, JSON Import/Export, and MCP bridge indicator.
  - **AI / MCP Bridge (`mcp/`, `skills/`, `llms.txt`):**
    - `mcp/native_dark_mcp.py`: Pure Python 3.11+ stdlib universal MCP server (stdio proxy + offline `state.json` fallback + `--http` Streamable HTTP MCP `/mcp`, REST API v1 `/api/v1/*`, OpenAPI 3.1 `/openapi.json`, `/.well-known/agent.json`, SSE `/api/v1/events`, `--print-config`, `--self-test`).
    - `mcp/native_host.py`: Pure Python 3.11+ stdlib Chrome Native Messaging Host (`com.native_dark_selector.host`) speaking 4-byte length-prefixed JSON framing on binary stdio and hosting the live loopback HTTP/MCP/SSE server on `127.0.0.1:18435`.
    - `skills/native-dark-selector/SKILL.md`: Portable drop-in agent skill.
  - **Installers & Packagers (`scripts/`):**
    - `scripts/install-native-host.ps1` (Windows HKCU Registry, no Admin) & `scripts/install-native-host.sh` (macOS/Linux user NativeMessagingHosts, no sudo).
    - `scripts/build.ps1` & `scripts/build.sh` (create `dist/native-dark-selector-v<ver>-chrome.zip`).
- **Configuration & State:** Runtime state and server guardrails live strictly outside the repo in `~/.config/native-dark-selector/` (`state.json` and `config.json`; schema in `config/config.example.json`). Never commit personal paths, hostnames, IPs, tokens, or `.pem` private keys.
- **Verification Commands:**
  - `node --check shared.js background.js content.js popup.js`
  - `python3 -m py_compile mcp/native_dark_mcp.py mcp/native_host.py`
  - `python3 mcp/native_dark_mcp.py --self-test`
  - `python3 mcp/native_host.py --self-test`
  - `node --test tests/*.test.js` and `python3 -m unittest discover -s tests -v` (stdlib runners; the unittest suite also runs both self-tests)
