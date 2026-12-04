# Contributing to Native Dark Selector

Thank you for contributing! Native Dark Selector stays fast, zero-dependency, and portable across Windows, macOS, and Linux.

## Engineering Principles

1. **Zero Runtime Dependencies:**
   - The Chrome MV3 extension uses pure vanilla JavaScript, HTML, and CSS (no build step or bundler required to load unpacked).
   - The MCP server (`mcp/native_dark_mcp.py`) and Chrome Native Messaging Host (`mcp/native_host.py`) use **Python 3.11+ standard library only** (CI tests 3.11 and the latest release) (zero `pip` packages).
2. **Exact JS <-> Python Parity:**
   - Domain normalization (`normalizeHost` / `normalize_host`), protected URL checks (`isProtectedUrl` / `is_protected_url`), and inheritance matching (`findMatchingRule` / `find_matching_rule` — exact host -> `www.` alias -> parent domain walk) MUST behave identically in `shared.js` and `mcp/native_dark_mcp.py`.
   - `shared.js` (the browser's URL parser) is the reference. `tests/fixtures/rule_engine_cases.json` holds the shared cases for normalization, protected URLs, config sanitizing and resolution; `tests/shared.test.js` and `tests/test_parity.py` run it against each side. Add a row whenever you change either engine.
3. **Unpacked Extension Safety:**
   - The extension MUST always load cleanly via `chrome://extensions` -> **Load unpacked** even when the optional Native Messaging Host is not installed.
4. **Zero PII & Zero Secrets:**
   - Never commit personal hostnames, LAN/Tailscale IPs, email addresses, home directory paths, API tokens, or `.pem` private keys.

## Local Verification Checklist

Run these checks before opening a pull request:

```bash
# 1. Verify extension JS syntax
node --check shared.js
node --check background.js
node --check content.js
node --check popup.js

# 1b. Run the JS tests: shared.js helpers, and the extension scripts loaded with a mocked
#     chrome object and DOM (node:test, no npm packages)
node --test tests/*.test.js

# 2. Validate manifest.json and example config JSON
python3 -c "import json; json.load(open('manifest.json')); json.load(open('config/config.example.json')); print('JSON OK')"

# 3. Compile Python modules
python3 -m py_compile mcp/native_dark_mcp.py mcp/native_host.py

# 4. Run the Python unittest suite (stdlib unittest). It includes the isolated end-to-end
#    MCP, REST, SSE & security self-tests of both modules (temp state dir, zero mutation to
#    ~/.config); `python3 mcp/native_dark_mcp.py --self-test` and
#    `python3 mcp/native_host.py --self-test` still run them on their own.
python3 -m unittest discover -s tests -v

# 5. Check that the generated tool/route tables in the docs match the code
python3 mcp/native_dark_mcp.py --check-docs

# 6. Verify shell script syntax (macOS/Linux)
bash -n scripts/build.sh scripts/install-native-host.sh
```

## Packaging a Release Zip

- **macOS / Linux:** `./scripts/build.sh`
- **Windows (PowerShell):** `.\scripts\build.ps1`

Output archives are created in `dist/` (gitignored).

## Pull Requests

- Keep PRs focused and well-scoped.
- Update documentation (`README.md`, `mcp/README.md`, `llms.txt`, `AGENTS.md`, or `skills/native-dark-selector/SKILL.md`) whenever adding or changing tools, REST routes, or extension behavior.
- Tools and HTTP routes are defined once in `mcp/native_dark_mcp.py` (`TOOLS_SPEC` with each tool's `doc=` summary, and `ROUTES`). That table drives request dispatch and `/openapi.json`; the tool and route tables between `<!-- nds:...:start -->` / `<!-- nds:...:end -->` markers in `README.md`, `mcp/README.md` and `llms.txt` are generated from it. Never edit those blocks by hand: change the code and run `python3 mcp/native_dark_mcp.py --write-docs`.
- Ensure GitHub Actions CI (`.github/workflows/ci.yml`) passes cleanly.
