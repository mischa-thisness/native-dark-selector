# Native Dark Selector (Chrome MV3 Extension)

Zero-overhead per-site and global selector for Google Chrome's built-in **Auto Dark Mode for Web Contents** (`chrome://flags/#enable-force-dark` / `WebContentsForceDark` Blink filter).

## Why This Exists

Chrome's native `WebContentsForceDark` flag renders dark pages directly in Blink/Skia with zero JavaScript DOM-rewriting overhead, unlike JS-based extensions—but Chrome offers no built-in toolbar toggle or per-site exception list.

**Native Dark Selector** gives you instant, zero-reload control over Chrome's built-in dark mode filter:

- **Per-Site 4-Way Selector (`Auto` / `Dark` / `Force` / `Light`)**:
  - `Auto`: Inherits your global mode.
  - `Dark`: Runs Chrome's native `WebContentsForceDark` with zero JS/CSS overhead.
  - `Force`: Strips `<meta name="color-scheme" content="only light">` and applies `color-scheme: normal !important` so Chrome's native filter works even on pages that opt out.
  - `Light`: Injects `color-scheme: only light !important` at `document_start` (with instant live toggle, zero reload) to cleanly exempt broken sites.
- **Two Global Modes**:
  - **Dark Everywhere** (Blocklist): Chrome native dark on all sites except your `Light` exceptions (matches `m-book` default + per-site exceptions).
  - **Selected Only** (Allowlist): Keeps sites light by default (preserving native `color-scheme: dark` sites' dark scrollbars/controls), applying Chrome's native dark filter only to your `Dark` / `Force` list.
- **Instant Global Pause**: Pause/resume Chrome's native dark mode across all open tabs with `Alt+Shift+M` without relaunching Chrome.
- **Cross-Machine Sync (`m-legion-win` <-> `m-book`)**: Uses a deterministic manifest public key (Extension ID `gahpeifhefgehkjjbnjhflncnoonkhkl`) so `chrome.storage.sync` automatically syncs your site rules between Windows Chrome and `m-book` Chrome via Google Chrome Sync.

## Setup (2 Minutes)

1. **Enable Chrome's built-in native dark mode flag** (exact parity with `m-book`):
   - **Windows (`m-legion-win`)**: Run Raycast command `Apply Chrome 158 OLED & 240Hz Flags (Relaunch)` (or open `chrome://flags/#enable-force-dark`, select **Enabled**, and click **Relaunch**).
   - **macOS (`m-book`)**: Already enabled (`enable-force-dark@1`).
2. **Load the extension**:
   - Open `chrome://extensions`
   - Toggle **Developer mode** ON (top right)
   - Click **Load unpacked** -> select `C:\Users\Mischa\Projects\NativeDarkSelector` (Windows) or `/Users/mischa/Projects/NativeDarkSelector` (`m-book`)
   - Pin **Native Dark Selector** to your toolbar.
3. **Avoid double-inversion**: Toggle **Dark Reader** off (or disable it) while using Chrome's native `#enable-force-dark` filter.

## Shortcuts

- `Alt+Shift+N`: Toggle Chrome native dark mode for the current site
- `Alt+Shift+M`: Pause / resume Chrome native dark mode globally
