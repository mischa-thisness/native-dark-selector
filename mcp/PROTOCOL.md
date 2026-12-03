# Extension <-> native host protocol

The extension service worker (`background.js`) and the native messaging host
(`mcp/native_host.py`) talk over Chrome Native Messaging: each frame is a UTF-8 JSON object
preceded by its length as a 4-byte little-endian integer. Chrome caps host-to-extension frames
at 1 MiB; the host applies the same cap to inbound frames and skips larger ones.

This document describes **protocol version 1**. The version is a single integer,
`NATIVE_PROTOCOL_VERSION`, defined in both `background.js` and `mcp/native_host.py`.

## Versioning

- The extension sends `protocol` in `hello`; the host answers with its own `protocol` and
  `protocolOk` in `hello_ack`.
- A peer that omits `protocol` predates the field and is treated as protocol 1.
- On a mismatch the host answers `hello_ack` with `protocolOk: false` and then ignores every
  `state_sync` and `active_tab_update` from that session, sends no commands (agents get offline
  mode, and `nds_status` shows `bridge.last_bridge_error.error = "protocol_mismatch"`). The
  extension closes the port, shows **MCP Error** with both versions, and does not relaunch the
  host until the user clicks the MCP chip, grants the permission again or restarts the browser.
- Bump the version, in both files and here, for any change an older peer would misread:
  a renamed or removed frame type, field or command, or a changed meaning. Adding an optional
  field that older peers ignore does not need a bump.
- Both sides ship from one repository. The installed host copy is updated by re-running the
  installer, an unpacked extension by reloading it; do both from the same release.

## Field naming

Frame fields use camelCase (`extensionVersion`, `activeTab`, `reloadedTabs`). Config and
active-tab snapshot fields use the names `shared.js` uses (`enabled`, `mode`, `rules`,
`effective_action`). Command names and command arguments are snake_case.

## Frames: extension -> host

| `type` | Fields | When |
| --- | --- | --- |
| `hello` | `protocol`, `extensionVersion`, `profileId` (random id per browser profile, or null), `config`, `activeTab`, `updatedAt` | First frame on every new port. |
| `state_sync` | `reason`, `config`, `activeTab`, `extensionVersion`, `updatedAt` | After every change to the config in `chrome.storage.sync`, once `hello_ack` arrived. |
| `active_tab_update` | `activeTab`, `updatedAt` | The focused tab's host or rule state changed (debounced 250 ms, skipped when unchanged). |
| `command_result` | `reqId`, `ok`, `result` | Answer to a `command`; `result` is the command's result object below. |
| `pong` | `ts` | Answer to `ping`. |

`config` is `{ "enabled": bool, "mode": "blocklist" | "allowlist", "rules": { host: "light" | "dark" | "force" } }`.

`activeTab` is `null` (no focused tab, or an incognito tab) or
`{ hostname, protected, exact_rule, matched_rule, matched_host, effective_action, effective_dark }`.
It never carries the URL or page title.

## Frames: host -> extension

| `type` | Fields | When |
| --- | --- | --- |
| `hello_ack` | `protocol`, `protocolOk`, `hostVersion`, `serverUrl` (null when the HTTP port is not bound), `httpListening`, `httpError`, `profileId`, `configOk`, `configErrors`, `ts` | Answer to `hello`. The extension reports **connected** only after it. |
| `bridge_status` | `serverUrl`, `httpListening`, `httpError`, `profileId`, `ts` | A sync-only host bound (or lost) the HTTP port after `hello_ack`. |
| `command` | `reqId`, `command`, `payload` | An agent tool call needs the live browser. |
| `ping` | | Liveness check. |

## Commands

Every result has `ok`. On failure it has `error` (a code) and usually `message`; unknown
command names answer `{ "ok": false, "error": "unknown_command" }`. Results of commands that
change the config also carry the resulting `config` and `activeTab`.

| Command | Payload | Result (besides `ok`) |
| --- | --- | --- |
| `get_status` | | `config`, `activeTab`, `extensionVersion` |
| `get_active_tab` | | `activeTab` |
| `set_site_mode` | `host`, `rule` (`auto` removes the rule), `reload_tabs` | `host`, `rule`, `resolved`, `config`, `activeTab`, `reloadedTabs` |
| `remove_site_rule` | `host`, `reload_tabs` | `host`, `existed`, `resolved`, `config`, `activeTab`, `reloadedTabs` |
| `set_global_mode` | `mode` (`blocklist` / `allowlist`, or `dark_everywhere` / `selected_only`) | `mode`, `config`, `activeTab` |
| `set_paused` | `paused` (bool), or `action` (`pause` / `resume` / `toggle`) | `enabled`, `paused`, `config`, `activeTab` |
| `bulk_set_rules` | `strategy` (`merge` / `replace`), `rules`, `remove`, `snapshot` (`enabled`, `mode`, `rules`), `reload_tabs` | `config`, `activeTab`, `reloadedTabs` |
| `reset_rules` | | `config`, `activeTab` |
| `apply_config` | `config`, `reload_hosts` (list; the older `reload_tabs` flag reloads changed hosts only) | `config`, `activeTab`, `reloadedTabs` |
| `reload_matching_tabs` | `hosts` | `reloadedTabs` |

Host-side errors that never reach the extension: `chrome_not_connected`, `chrome_write_failed`,
`chrome_disconnected`, `chrome_command_timeout` (no answer within 2.5 s) and
`protocol_mismatch`.

## Connection lifecycle (extension side)

`disabled` (no `nativeMessaging` permission) -> `connecting` (port open, waiting for
`hello_ack`) -> `connected`. When the port closes, the extension retries after 2 s, 5 s, 15 s,
60 s, then 5 min; a connection that stayed up for 10 s starts over at 2 s. After 5 failures in a
row, or one `Failed to start native messaging host`, it stops with status `error`. A missing
host registration gives `not_installed`, and a protocol mismatch gives `incompatible`; neither
is retried automatically.
