# Changelog

All notable changes to **Native Dark Selector** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed
- **Linux Immediate Port Release on HTTP Bridge Stop (`mcp/native_host.py`, `close_http_bridge`):** Call `socket.shutdown(SHUT_RDWR)` prior to `socket.close()` so a thread blocked in Linux `poll()`/`epoll()` wakes immediately and releases the listening socket without `OSError: [Errno 98] Address already in use` on immediate rebind.
- **CI Node 24 LTS Alignment (`.github/workflows/ci.yml`):** Upgraded CI Node runner from `22` to `24` LTS so WHATWG/Ada URL punycode parsing matches Chrome and Python parity fixtures (`rule_engine_cases.json`).

## [v1.2.1] — 2026-12-16

### Fixed
- **Self-Healing Stale Unpacked Service Worker Recovery (`dcc0d70`, `popup.js`, `background.js`, `content.js`):** When an unpacked checkout is updated via `git pull` without manually reloading in `chrome://extensions`, Chrome keeps serving the cached pre-update service worker while loading the new `popup.js` from disk—causing `UPDATE_CONFIG` popup toggles to fail with no reply. `popup.js` now detects an unresponsive/stale worker, queues the user's edit in `chrome.storage.local` (15 s TTL, 10 s reload cooldown), and reloads the extension via `chrome.runtime.reload()` so the updated worker boots, migrates storage, applies the pending toggle/rule, and refreshes all open tabs on the very first click.
- **Pre-1.2 Legacy DOM Cleanup & Early-Load Guard (`dcc0d70`, `content.js`):** Cleans up orphaned pre-1.2 `__nds_color_scheme_style__` / `data-nds-injected` / `data-nds-orig-content` markers on already-open tabs after reloading and ensures early `document_start` styles/metas attach on `DOMContentLoaded`.
- **Version Stamp Alignment (`dcc0d70`, `manifest.json`, `mcp/native_dark_mcp.py`, `mcp/native_host.py`):** Added a contract test in `tests/native-protocol.test.js` ensuring `manifest.json` and Python `SERVER_VERSION` stay aligned, and bumped both to `1.2.1`.

### Changed
- **OLED × Google Neon Visual Rebrand & Technical Copy Polish (`README.md`, `docs/assets/`, `llms.txt`, `SECURITY.md`, `mcp/README.md`, `skills/`):** Regenerated hero banner, GitHub social preview, luminous vector icon, architecture blueprint, and showcase frames in true `#000000` OLED Neon styling, and refined repo descriptions, badges, and docs to focus on concrete engineering specifications and technical differentiators.
- **Documentation & MCP Metadata Parity (`README.md`, `mcp/README.md`, `llms.txt`, `AGENTS.md`, `manifest.json`, `mcp/native_dark_mcp.py`):** Updated `llms.txt` and `AGENTS.md` to `v1.2.1` covering Audit PRs #2–#7 (DNS-rebinding `Host` allowlist, loopback Bearer auth, 32-shard `chrome.storage.sync`, 124+ tests) and unpacked service-worker self-heal (`dcc0d70`), and aligned `README.md`, `mcp/README.md`, `manifest.json`, and `SERVER_VERSION` to `1.2.1`.

## [v1.2.0] — 2026-12-04

### Highlights
- **Audit PRs #2–#7 Security, Sync & Test Suite (`1783061`):** Closed HTTP request smuggling & DNS rebinding (`Host`), tab-data leak, and import wipe; added fail-closed config loader, destructive-tool confirmation, sender-checked service worker, DOM fingerprint removal, mutation locking, and 124 automated tests (`22` Python `unittest` + `102` `node --test`).
- **CI & Repo Hygiene (`5822df8`):** Upgraded CI to `@v7` Actions with concurrency/timeouts, normalized `.gitattributes`, and added Dependabot & Issue/PR templates.

### Changed
- **Documentation & Visual Showcase (`d06e372`, `91c1cfe`):** Added hero art, hardware icons, architecture schematics, cross-OS screenshots, and an evergreen README hero banner.

## [v1.1.0] — 2026-11-29

### Added
- **Initial MIT Public Release (`e3c3ef7`, `de2bf11`, `6a91699`):**
  - Zero-overhead Chrome Manifest V3 extension for per-site native Auto Dark Mode control with zero DOM mutation or runtime CSS injection overhead.
  - Cross-OS Native Messaging Host (`macos` / `windows` / `linux`) backed by `~/.config/native-dark-selector/config.json`.
  - AI-native MCP (Streamable HTTP + stdio), REST API v1, OpenAPI 3.1, and SSE server, portable AI agent skill (`skills/native-dark-selector/SKILL.md`), `llms.txt`, `AGENTS.md`, `SECURITY.md`, and `CONTRIBUTING.md`.
