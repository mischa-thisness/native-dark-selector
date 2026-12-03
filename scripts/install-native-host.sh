#!/usr/bin/env bash
# Install or uninstall the Native Dark Selector Chrome Native Messaging Host
# on macOS and Linux (user-level directories; no sudo required).
#
# Usage:
#   ./scripts/install-native-host.sh
#   ./scripts/install-native-host.sh --extension-id gahpeifhefgehkjjbnjhflncnoonkhkl
#   ./scripts/install-native-host.sh --uninstall
#   ./scripts/install-native-host.sh --uninstall --purge   # also deletes config.json (token), logs and audit.log
set -euo pipefail

HOST_NAME="com.native_dark_selector.host"
EXTENSION_ID="gahpeifhefgehkjjbnjhflncnoonkhkl"
PYTHON_BIN=""
UNINSTALL=0
PURGE=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --extension-id)
      EXTENSION_ID="${2:?Missing value for --extension-id}"
      shift 2
      ;;
    --python)
      PYTHON_BIN="${2:?Missing value for --python}"
      shift 2
      ;;
    --uninstall)
      UNINSTALL=1
      shift
      ;;
    --purge)
      PURGE=1
      shift
      ;;
    -h|--help)
      echo "Usage: $0 [--extension-id ID] [--python /path/to/python3] [--uninstall [--purge]]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
NATIVE_HOST_PY="$REPO_ROOT/mcp/native_host.py"
MCP_SERVER_PY="$REPO_ROOT/mcp/native_dark_mcp.py"
CONFIG_DIR="${HOME}/.config/native-dark-selector"
LAUNCHER_SH="${CONFIG_DIR}/native_host.sh"

OS="$(uname -s)"
# The browser runs a copy of the host from here (host/<version>/), not the git checkout.
if [[ "$OS" == "Darwin" ]]; then
  DATA_ROOT="${HOME}/Library/Application Support/native-dark-selector"
else
  DATA_ROOT="${XDG_DATA_HOME:-${HOME}/.local/share}/native-dark-selector"
fi
HOST_ROOT="${DATA_ROOT}/host"

TARGET_DIRS=()
if [[ "$OS" == "Darwin" ]]; then
  PRIMARY_DIR="${HOME}/Library/Application Support/Google/Chrome/NativeMessagingHosts"
  TARGET_DIRS=(
    "$PRIMARY_DIR"
    "${HOME}/Library/Application Support/Google/Chrome Beta/NativeMessagingHosts"
    "${HOME}/Library/Application Support/Google/Chrome Dev/NativeMessagingHosts"
    "${HOME}/Library/Application Support/Google/Chrome Canary/NativeMessagingHosts"
    "${HOME}/Library/Application Support/Chromium/NativeMessagingHosts"
    "${HOME}/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts"
    "${HOME}/Library/Application Support/Microsoft Edge/NativeMessagingHosts"
  )
else
  # Snap and Flatpak browsers cannot start a host outside their sandbox, so they are not listed.
  PRIMARY_DIR="${HOME}/.config/google-chrome/NativeMessagingHosts"
  TARGET_DIRS=(
    "$PRIMARY_DIR"
    "${HOME}/.config/google-chrome-beta/NativeMessagingHosts"
    "${HOME}/.config/google-chrome-unstable/NativeMessagingHosts"
    "${HOME}/.config/google-chrome-canary/NativeMessagingHosts"
    "${HOME}/.config/chromium/NativeMessagingHosts"
    "${HOME}/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts"
    "${HOME}/.config/microsoft-edge/NativeMessagingHosts"
  )
fi

if [[ "$UNINSTALL" -eq 1 ]]; then
  for dir in "${TARGET_DIRS[@]}"; do
    mf="${dir}/${HOST_NAME}.json"
    if [[ -f "$mf" ]]; then
      rm -f "$mf"
      echo "Removed manifest: $mf"
    fi
  done
  if [[ -f "$LAUNCHER_SH" ]]; then
    rm -f "$LAUNCHER_SH"
    echo "Removed launcher: $LAUNCHER_SH"
  fi
  if [[ -d "$HOST_ROOT" ]]; then
    rm -rf -- "$HOST_ROOT"
    echo "Removed installed host files: $HOST_ROOT"
  fi
  rmdir "$DATA_ROOT" 2>/dev/null || true
  # state.json mirrors the rule set (older versions also recorded the active tab's URL and title).
  # config.json (bridge settings and the Bearer token), the host log and audit.log are kept unless --purge.
  STATE_DIR="${NDS_STATE_DIR:-$CONFIG_DIR}"
  STATE_FILE="${STATE_DIR}/state.json"
  if [[ -f "$STATE_FILE" ]]; then
    rm -f "$STATE_FILE"
    echo "Removed bridge state: $STATE_FILE"
  fi
  # Per-profile rule mirrors (profiles/<profile-id>/state.json) and the active-profile marker.
  PROFILES_DIR="${STATE_DIR}/profiles"
  if [[ -d "$PROFILES_DIR" ]]; then
    rm -rf -- "$PROFILES_DIR"
    echo "Removed per-profile bridge state: $PROFILES_DIR"
  fi
  for f in "${STATE_DIR}/config.json" "${STATE_DIR}"/native-host.log* "${STATE_DIR}"/audit.log*; do
    [[ -f "$f" ]] || continue
    if [[ "$PURGE" -eq 1 ]]; then
      rm -f "$f"
      echo "Removed: $f"
    else
      echo "Kept: $f (run with --uninstall --purge to delete it)"
    fi
  done
  if [[ "$PURGE" -eq 1 && -d "$STATE_DIR" ]]; then
    rmdir "$STATE_DIR" 2>/dev/null && echo "Removed empty directory: $STATE_DIR" || true
  fi
  echo "Native Dark Selector native messaging host uninstalled."
  exit 0
fi

if [[ ! -f "$NATIVE_HOST_PY" ]]; then
  echo "Error: Could not find $NATIVE_HOST_PY" >&2
  exit 1
fi

# Chrome extension IDs are 32 characters a-p. The ID is written into the launcher, which
# passes it to the host so a caller with any other ID is refused.
if [[ ! "$EXTENSION_ID" =~ ^[a-p]{32}$ ]]; then
  echo "Error: invalid --extension-id '$EXTENSION_ID': expected 32 lowercase letters a-p." >&2
  exit 2
fi

# Run each candidate and keep the first one that is new enough. The launcher gets the
# sys.executable it prints, so a later PATH change does not swap the interpreter. On macOS
# the Command Line Tools /usr/bin/python3 is often older than the floor, so versioned names
# and the Homebrew locations are tried as well.
MIN_PYTHON="3.11"
probe_python() {
  "$1" -c 'import sys; sys.exit(1) if sys.version_info < (3, 11) else print(sys.executable)' 2>/dev/null
}
RESOLVED_PYTHON=""
if [[ -n "$PYTHON_BIN" ]]; then
  RESOLVED_PYTHON="$(probe_python "$PYTHON_BIN" || true)"
  if [[ -z "$RESOLVED_PYTHON" ]]; then
    echo "Error: --python '$PYTHON_BIN' did not run as Python ${MIN_PYTHON} or newer." >&2
    exit 1
  fi
else
  for cand in python3 python3.14 python3.13 python3.12 python3.11 /opt/homebrew/bin/python3 /usr/local/bin/python3; do
    command -v "$cand" >/dev/null 2>&1 || continue
    RESOLVED_PYTHON="$(probe_python "$cand" || true)"
    [[ -n "$RESOLVED_PYTHON" ]] && break
  done
  if [[ -z "$RESOLVED_PYTHON" ]]; then
    echo "Error: no Python ${MIN_PYTHON} or newer found (tried python3, python3.14 ... python3.11, Homebrew)." >&2
    echo "Install a current Python or pass --python /path/to/python3." >&2
    exit 1
  fi
fi
PYTHON_BIN="$RESOLVED_PYTHON"
echo "Using Python: $PYTHON_BIN"

# Copy the host into a versioned per-user directory with SHA-256 digests, so the browser does
# not run whatever the checkout currently holds (a pull, a branch switch, a stray file) and
# the bridge keeps working if the clone moves. native_host.py refuses to start if a copied
# file no longer matches SHA256SUMS. Re-run the installer after updating the checkout.
HOST_VERSION="$("$PYTHON_BIN" -I -c 'import json, sys; print(json.load(open(sys.argv[1], encoding="utf-8"))["version"])' "$REPO_ROOT/manifest.json")"
if [[ ! "$HOST_VERSION" =~ ^[0-9][0-9A-Za-z.+-]*$ ]]; then
  echo "Error: unexpected version '$HOST_VERSION' in manifest.json." >&2
  exit 1
fi
INSTALL_DIR="${HOST_ROOT}/${HOST_VERSION}"
STAGE_DIR="${HOST_ROOT}/.staging-$$"
mkdir -p "$HOST_ROOT"
rm -rf -- "$STAGE_DIR"
mkdir -p "$STAGE_DIR"
cp -- "$NATIVE_HOST_PY" "$MCP_SERVER_PY" "$STAGE_DIR/"
"$PYTHON_BIN" -I -c '
import hashlib, pathlib, sys
d = pathlib.Path(sys.argv[1])
lines = ["%s  %s\n" % (hashlib.sha256((d / n).read_bytes()).hexdigest(), n) for n in sys.argv[2:]]
(d / "SHA256SUMS").write_text("".join(lines), encoding="utf-8")
' "$STAGE_DIR" native_host.py native_dark_mcp.py
chmod 0444 "$STAGE_DIR"/*
rm -rf -- "$INSTALL_DIR"
mv -- "$STAGE_DIR" "$INSTALL_DIR"
# Only the version just installed is kept.
for old in "$HOST_ROOT"/*; do
  if [[ -d "$old" && "$old" != "$INSTALL_DIR" ]]; then
    rm -rf -- "$old"
  fi
done
INSTALLED_HOST_PY="${INSTALL_DIR}/native_host.py"
# Loads the copy the way the browser will (python -I), which also runs the SHA256SUMS check.
if ! "$PYTHON_BIN" -I "$INSTALLED_HOST_PY" --help >/dev/null; then
  echo "Error: the installed host at $INSTALL_DIR does not start with $PYTHON_BIN." >&2
  exit 1
fi

mkdir -p "$CONFIG_DIR"
# Each value is shell-quoted with printf %q, so quotes, $, backticks or spaces in a path stay
# literal instead of being expanded every time the browser starts the host. The launcher
# calls the interpreter explicitly, so native_host.py needs no execute bit. -I (isolated
# mode) ignores PYTHON* variables and user site-packages from the browser's environment.
{
  printf '#!/usr/bin/env bash\n'
  printf 'exec %q -I -u %q --extension-id %q "$@"\n' "$PYTHON_BIN" "$INSTALLED_HOST_PY" "$EXTENSION_ID"
} > "$LAUNCHER_SH"
chmod +x "$LAUNCHER_SH"

# json.dumps builds the manifest from argv, so no value is pasted into JSON text. -I keeps a
# json.py in the current directory from being imported instead of the stdlib module.
MANIFEST_JSON="$("$PYTHON_BIN" -I -c '
import json, sys
name, path, ext_id = sys.argv[1:4]
print(json.dumps({
    "name": name,
    "description": "Native Dark Selector \u2014 Local AI Agent & MCP Bridge",
    "path": path,
    "type": "stdio",
    "allowed_origins": ["chrome-extension://%s/" % ext_id],
}, indent=2))
' "$HOST_NAME" "$LAUNCHER_SH" "$EXTENSION_ID")"

INSTALLED=0
for dir in "${TARGET_DIRS[@]}"; do
  parent="$(dirname "$dir")"
  if [[ "$dir" == "$PRIMARY_DIR" || -d "$parent" ]]; then
    mkdir -p "$dir"
    printf '%s\n' "$MANIFEST_JSON" > "${dir}/${HOST_NAME}.json"
    echo "Installed manifest: ${dir}/${HOST_NAME}.json"
    INSTALLED=$((INSTALLED + 1))
  fi
done

echo ""
echo "Native Dark Selector Native Messaging Host installed (${INSTALLED} browser target(s))!"
echo "  Launcher : ${LAUNCHER_SH}"
echo "  Host     : ${INSTALL_DIR} (re-run this installer after updating the checkout)"
echo "  Origin  : chrome-extension://${EXTENSION_ID}/"
echo ""

# Generate the Bearer token (kept if config.json already has one) in an owner-only (0600)
# config.json. With it set, every loopback client must authenticate. The script prints
# the MCP URL and client config.
if ! "$PYTHON_BIN" "$MCP_SERVER_PY" --init-token; then
  echo "Warning: could not create the Bearer token. Fix config.json, then run: \"$PYTHON_BIN\" \"$MCP_SERVER_PY\" --init-token" >&2
fi
echo ""
echo "Next step: Click 'MCP' in the Native Dark Selector popup and allow native messaging to connect (once per browser profile)."
