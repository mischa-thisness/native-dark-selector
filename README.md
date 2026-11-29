# Native Dark Selector (Chrome MV3 Extension)

Zero-overhead per-site, path/port, scheduled & voice-assisted selector for Google Chrome's built-in **Auto Dark Mode for Web Contents** (`chrome://flags/#enable-force-dark` / `WebContentsForceDark` Blink filter).

## Why This Exists

Chrome's native `WebContentsForceDark` flag renders dark pages directly in Blink/Skia with zero JavaScript DOM-rewriting overhead, unlike JS-based extensions—but Chrome offers no built-in toolbar toggle, OS-theme sync, schedule, element fixes, or per-site exception list.

**Native Dark Selector** gives you instant, zero-reload control over Chrome's built-in dark mode filter with **full Windows & macOS parity** from a single unified MV3 codebase:

- **Per-Site 4-Way Selector (`Auto` / `Dark` / `Force` / `Light`) + Multi-Scope Rules**:
  - Target an exact **host** (`docs.google.com`), a specific **port** (`localhost:3000`), a **path prefix** (`docs.google.com/spreadsheets`), or the entire **root domain** (`*.google.com`).
  - `Force` strips `<meta name="color-scheme" content="only light">` using a lightweight `<head>`-only observer so Blink's native filter works even on pages that opt out.
- **Zero-Flash Pre-Paint CSS**: Dynamically registers `prepaint-light.css` and `prepaint-force.css` via `chrome.scripting.registerContentScripts` so explicit `Light` and `Force` sites apply in Blink's C++ engine before first paint — and automatically yield (`data-nds-live="1"`) to `content.js` for instant zero-reload live toggles.
- **Per-Element Opt-Outs & Darkness Tuning (Pure CSS)**:
  - Keep broken `canvas` (maps, charts, whiteboards), `svg`, `img`/`video`, or custom CSS selectors (`.map-box`, `#chart`) light while keeping the rest of the page dark.
  - Optional per-site `Brightness`, `Contrast`, and `Warmth (Sepia)` sliders — **zero CSS filter overhead** when left at defaults (`100% / 100% / 0%`).
- **Voice & Natural Language Dark Assistant (`chrome.sidePanel`)**:
  - Click **Chat** in the popup, right-click **Open Dark Assistant**, or bind the `open-assistant` shortcut to open the Side Panel alongside any webpage.
  - **Built-in Instant Offline NLU + Web Speech API Voice**: Speak or type commands with zero API key — e.g. *"make it slightly darker"*, *"boost contrast"*, *"keep maps light"*, *"keep .sidebar light"*, *"make docs.google.com/spreadsheets light"*, *"force dark"*, *"schedule 7pm to 7am"*, *"why is this page still white?"*, or *"undo"*.
  - **Optional BYOK AI Fallback**: Optionally connect a **Gemini API** key or **OpenAI-compatible / local Ollama** endpoint (stored strictly in local browser storage, never synced; only privacy-safe structural hints — never page text or inputs — are sent).
- **Follow OS Theme & Time-Based Schedule**:
  - **Follow OS Theme**: Live `prefers-color-scheme` sync auto-pauses in Windows/macOS Light Mode and resumes in Dark Mode.
  - **Schedule**: `chrome.alarms`-driven custom dark hours (e.g. `19:00–07:00`, overnight or daytime) that flip open tabs right on the boundary minute with zero polling.
- **Opt-In Shadow DOM Piercing**: Applies a single shared `CSSStyleSheet` (`adoptedStyleSheets`) inside open Shadow DOM web components when enabled.
- **Live Page Diagnostics & Cross-Machine Sync (`m-legion-win` <-> `m-book`)**:
  - Detects when `#enable-force-dark` is disabled locally, flags site opt-out `<meta>` tags with 1-click **Force**, and guides `file://` access.
  - Deterministic Extension ID (`gahpeifhefgehkjjbnjhflncnoonkhkl`) with automatic >8 KB Chrome Sync sharding + `chrome.storage.local` fast-path cache.

## Windows & macOS Parity

Both Windows and macOS run the **exact same extension package** (`native-dark-selector-v1.2.0-chrome.zip`) and sync seamlessly:

| Area | Windows (`m-legion-win`) | macOS (`m-book`) |
| --- | --- | --- |
| Extension bundle / ID | Unified MV3 bundle (`gahpeifhefgehkjjbnjhflncnoonkhkl`) | Unified MV3 bundle (`gahpeifhefgehkjjbnjhflncnoonkhkl`) |
| Chrome Auto Dark flag | Local per machine (`#enable-force-dark`); popup warns if off | Local per machine (`#enable-force-dark`); popup warns if off |
| Shortcuts display | Live `chrome.commands.getAll()` (`Alt+Shift+N` / `M`) | Live `chrome.commands.getAll()` (`⌥⇧N` / `⌥⇧M`) |
| OS theme & Schedule | Live `prefers-color-scheme` + `chrome.alarms` | Live `prefers-color-scheme` + `chrome.alarms` |
| Voice & Chat Assistant | Chrome Side Panel + Web Speech API + 1-click mic tab grant | Chrome Side Panel + Web Speech API + 1-click mic tab grant |
| Packaging & CI | `scripts/build.ps1` (POSIX `/` ZIP + `SHA256SUMS.txt` + CI) | `scripts/build.sh` (POSIX `/` ZIP + `SHA256SUMS.txt` + CI) |

## Setup (2 Minutes)

1. **Enable Chrome's built-in native dark mode flag** (flags are local per machine and do not sync):
   - **Windows (`m-legion-win`)**: Run Raycast command `Apply Chrome 158 OLED & 240Hz Flags (Relaunch)` or open `chrome://flags/#enable-force-dark`, select **Enabled** (or **Enabled with selective image inversion**), and click **Relaunch**.
   - **macOS (`m-book`)**: Open `chrome://flags/#enable-force-dark`, ensure **Enabled** (`enable-force-dark@1`) is active, and click **Relaunch**.
2. **Load the extension**:
   - Open `chrome://extensions`
   - Toggle **Developer mode** ON (top right)
   - Click **Load unpacked** -> select your local clone folder
   - Pin **Native Dark Selector** to your toolbar.
   - *(Optional)* For local HTML files (`file://`), click **Details** -> enable **Allow access to file URLs**.
3. **Avoid double-inversion**: Toggle **Dark Reader** off (or disable it) while using Chrome's native `#enable-force-dark` filter.

## Shortcuts

Default shortcuts can be customized anytime at `chrome://extensions/shortcuts`:

| Command | Windows Default | macOS Default | Action |
| --- | --- | --- | --- |
| `toggle-site` | `Alt+Shift+N` | `⌥⇧N` (`Alt+Shift+N`) | Toggle Chrome native dark mode for the current site |
| `toggle-global` | `Alt+Shift+M` | `⌥⇧M` (`Alt+Shift+M`) | Pause / resume Chrome native dark mode globally |
| `force-site` | *(unbound)* | *(unbound)* | Toggle **Force** mode on the current site |
| `open-assistant` | *(unbound)* | *(unbound)* | Open the Voice & Natural Language Dark Assistant side panel |

## Testing & Packaging

```bash
# Run full unit, content-script, NLU, manifest, and packaging tests (Node 20+)
node --test tests/*.test.mjs

# Package on macOS / Linux (runs tests, builds dist/*.zip + SHA256SUMS.txt)
./scripts/build.sh
```

```powershell
# Package on Windows PowerShell / pwsh (runs tests, builds POSIX-safe dist\*.zip + SHA256SUMS.txt)
.\scripts\build.ps1
```
