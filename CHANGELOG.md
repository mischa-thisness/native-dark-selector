# Changelog

All notable changes to **Native Dark Selector** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed
- **Documentation Alignment (`2026-12-05`):** Updated `README.md` heading version to `v1.2.0` to match the latest release.

## [v1.2.0] — 2026-12-04

### Highlights
- **Audit PRs #2–#7 Security, Sync & Test Suite (`1783061`):** Closed HTTP request smuggling & DNS rebinding (`Host`), tab-data leak, and import wipe; added fail-closed config loader, destructive-tool confirmation, sender-checked service worker, DOM fingerprint removal, mutation locking, and 124 automated tests (`22` Python `unittest` + `102` `node --test`).
- **CI & Repo Hygiene (`5822df8`):** Upgraded CI to `@v7` Actions with concurrency/timeouts, normalized `.gitattributes`, and added Dependabot & Issue/PR templates.

### Changed
- **Documentation & Sovereign Studio Visuals (`d06e372`, `91c1cfe`):** Added Sovereign Studio hero art, hardware icons, architecture schematics, cross-OS screenshots, and an evergreen README hero banner.

## [v1.1.0] — 2026-11-29

### Added
- **Initial MIT Public Release (`e3c3ef7`, `de2bf11`, `6a91699`):**
  - Zero-overhead Chrome Manifest V3 extension for per-site native Auto Dark Mode control with zero DOM mutation or runtime CSS injection overhead.
  - Cross-OS Native Messaging Host (`macos` / `windows` / `linux`) backed by `~/.config/native-dark-selector/config.json`.
  - AI-native MCP (Streamable HTTP + stdio), REST API v1, OpenAPI 3.1, and SSE server, portable AI agent skill (`skills/native-dark-selector/SKILL.md`), `llms.txt`, `AGENTS.md`, `SECURITY.md`, and `CONTRIBUTING.md`.
