(function () {
  "use strict";

  const NDS = globalThis.NDS;

  const masterToggle = document.getElementById("masterToggle");
  const currentHostEl = document.getElementById("currentHost");
  const statusPill = document.getElementById("statusPill");
  const siteNote = document.getElementById("siteNote");
  const segBtns = Array.from(document.querySelectorAll(".seg-btn"));
  const modeBtns = Array.from(document.querySelectorAll(".mode-btn"));
  const rulesTitle = document.getElementById("rulesTitle");
  const rulesList = document.getElementById("rulesList");
  const manualHost = document.getElementById("manualHost");
  const manualRule = document.getElementById("manualRule");
  const addRuleBtn = document.getElementById("addRuleBtn");
  const exportBtn = document.getElementById("exportBtn");
  const importBtn = document.getElementById("importBtn");
  const importFile = document.getElementById("importFile");
  const openFlagBtn = document.getElementById("openFlagBtn");
  const openShortcutsBtn = document.getElementById("openShortcutsBtn");
  const bridgeStatusBtn = document.getElementById("bridgeStatusBtn");

  let config = NDS.sanitizeConfig(null);
  let activeTab = null;
  let activeHost = null;
  let activeProtected = true;
  // Config items as last read or changed, so a storage.onChanged event (which names only the
  // changed items) rebuilds the whole config without another read.
  const configMirror = NDS.createConfigMirror();

  async function loadState() {
    const [tabs, stored] = await Promise.all([
      chrome.tabs.query({ active: true, currentWindow: true }),
      chrome.storage.sync.get(NDS.CONFIG_STORAGE_KEYS)
    ]);
    activeTab = tabs[0] || null;
    const url = activeTab ? activeTab.url || "" : "";
    activeProtected = NDS.isProtectedUrl(url);
    activeHost = activeProtected ? null : NDS.normalizeHost(url);
    config = configMirror.load(stored);
    render();
  }

  const PENDING_POPUP_PATCH_KEY = "nds_pending_popup_patch";
  const SW_RELOAD_AT_KEY = "nds_sw_reload_at";
  const SW_RELOAD_COOLDOWN_MS = 10000;

  function errorText(err) {
    return String(err && err.message ? err.message : err || "unknown error");
  }

  function isNoWorkerReplyError(err) {
    return /receiving end does not exist|could not establish connection|message port closed/i.test(errorText(err));
  }

  /* If Chrome is still running a cached pre-update service worker (common after `git pull` on an
   * unpacked checkout), UPDATE_CONFIG gets no reply. Queue the edit briefly in chrome.storage.local
   * and reload the extension once so the updated worker boots and applies it immediately. */
  async function recoverStaleWorker(patch) {
    if (typeof chrome.runtime.reload !== "function") return false;
    try {
      const now = Date.now();
      const stored = await chrome.storage.local.get(SW_RELOAD_AT_KEY);
      const lastReload = Number(stored && stored[SW_RELOAD_AT_KEY]) || 0;
      if (now - lastReload < SW_RELOAD_COOLDOWN_MS) return false;
      await chrome.storage.local.set({
        [SW_RELOAD_AT_KEY]: now,
        [PENDING_POPUP_PATCH_KEY]: { patch, ts: now }
      });
      chrome.runtime.reload();
      return true;
    } catch (err) {
      NDS.logDebug("popup recoverStaleWorker", err);
      return false;
    }
  }

  /* Sends one edit to the service worker, which applies it to the current config in the same
   * queue as native (agent) commands, so neither side can overwrite the other's change.
   * `patch` is { enabled }, { mode }, { rules: { host: rule | "auto" } } or { replace: config }.
   * Returns true once saved. On failure (for example the sync quota) the previous config
   * stays in place and the real error is shown instead of being dropped. */
  async function saveState(patch) {
    let resp;
    let noReply = false;
    try {
      resp = await chrome.runtime.sendMessage({ type: "UPDATE_CONFIG", patch });
      if (resp === undefined) noReply = true;
    } catch (err) {
      noReply = isNoWorkerReplyError(err);
      resp = { ok: false, error: errorText(err) };
    }
    if (noReply && (await recoverStaleWorker(patch))) {
      return false;
    }
    // Adopt the new config only once the write succeeded, so the popup never shows unsaved state.
    if (!resp || !resp.ok) {
      NDS.logDebug("popup saveState", resp);
      render();
      siteNote.textContent = noReply
        ? "Could not save: extension service worker did not reply. Reload Native Dark Selector at chrome://extensions."
        : `Could not save: ${(resp && resp.error) || "no reply from the extension"}. Nothing was changed.`;
      return false;
    }
    config = NDS.sanitizeConfig(resp.config);
    render();
    return true;
  }

  function render() {
    masterToggle.checked = config.enabled;

    // Mode cards
    for (const btn of modeBtns) {
      btn.classList.toggle("active", btn.dataset.mode === config.mode);
    }

    // Default dropdown choice matches current mode
    if (document.activeElement !== manualRule) {
      manualRule.value = config.mode === "blocklist" ? "light" : "dark";
    }

    // Current site card
    if (activeProtected || !activeHost) {
      currentHostEl.textContent = "Protected Chrome page";
      statusPill.textContent = "Restricted";
      statusPill.className = "status-pill paused";
      siteNote.textContent = "Chrome blocks extensions on chrome:// pages and the Chrome Web Store.";
      for (const btn of segBtns) {
        btn.disabled = true;
        btn.classList.remove("active");
      }
    } else {
      currentHostEl.textContent = activeHost;
      const exactRule = config.rules[activeHost] || "auto";
      const resolved = NDS.resolveEffectiveAction(config, activeHost);

      for (const btn of segBtns) {
        btn.disabled = false;
        btn.classList.toggle("active", btn.dataset.rule === exactRule);
      }

      if (!config.enabled) {
        statusPill.textContent = "Paused";
        statusPill.className = "status-pill paused";
        siteNote.textContent = "Master switch is paused (Alt+Shift+M to resume).";
      } else if (resolved.action === "force-dark") {
        statusPill.textContent = "Forced Dark";
        statusPill.className = "status-pill force";
        siteNote.textContent = "Overrides page color-scheme opt-outs so Chrome's native filter applies.";
      } else if (resolved.action === "native-dark") {
        statusPill.textContent = "Native Dark";
        statusPill.className = "status-pill";
        siteNote.textContent =
          resolved.matchedHost && resolved.matchedHost !== activeHost
            ? `Inherited Dark from ${resolved.matchedHost}. Zero-overhead Blink filter active.`
            : "Zero-overhead Chrome Blink native dark filter active (Alt+Shift+N to toggle).";
      } else {
        statusPill.textContent = "Original Light";
        statusPill.className = "status-pill light";
        siteNote.textContent =
          resolved.matchedHost && resolved.matchedHost !== activeHost
            ? `Inherited Light opt-out from ${resolved.matchedHost}.`
            : "Opted out of Chrome's native dark filter via color-scheme: only light.";
      }
    }

    // Rules list
    const entries = Object.entries(config.rules).sort((a, b) => a[0].localeCompare(b[0]));
    rulesTitle.textContent = `Site Rules (${entries.length})`;
    rulesList.innerHTML = "";

    if (entries.length === 0) {
      const li = document.createElement("li");
      li.className = "empty-rules";
      li.textContent =
        config.mode === "blocklist"
          ? "No exceptions yet. Click Light above or press Alt+Shift+N on any site to exclude it."
          : "No selected sites yet. Click Dark above or press Alt+Shift+N to darken a site.";
      rulesList.appendChild(li);
    } else {
      for (const [host, rule] of entries) {
        const li = document.createElement("li");
        li.className = "rule-item";

        const spanHost = document.createElement("span");
        spanHost.className = "rule-host";
        spanHost.textContent = host;
        spanHost.title = host;

        const right = document.createElement("div");
        right.className = "rule-right";

        const tag = document.createElement("span");
        tag.className = `rule-tag ${rule}`;
        tag.textContent = rule;

        const del = document.createElement("button");
        del.type = "button";
        del.className = "rule-del";
        del.title = `Remove rule for ${host}`;
        del.textContent = "×";
        del.addEventListener("click", () => {
          saveState({ rules: { [host]: "auto" } });
        });

        right.appendChild(tag);
        right.appendChild(del);
        li.appendChild(spanHost);
        li.appendChild(right);
        rulesList.appendChild(li);
      }
    }
  }

  masterToggle.addEventListener("change", () => {
    saveState({ enabled: masterToggle.checked });
  });

  for (const btn of segBtns) {
    btn.addEventListener("click", () => {
      if (!activeHost) return;
      saveState({ rules: { [activeHost]: btn.dataset.rule } });
    });
  }

  for (const btn of modeBtns) {
    btn.addEventListener("click", () => {
      saveState({ mode: btn.dataset.mode });
    });
  }

  function addManualRule() {
    const host = NDS.normalizeHost(manualHost.value);
    if (!host) {
      manualHost.focus();
      return;
    }
    manualHost.value = "";
    saveState({ rules: { [host]: manualRule.value } });
  }

  addRuleBtn.addEventListener("click", addManualRule);
  manualHost.addEventListener("keydown", (e) => {
    if (e.key === "Enter") addManualRule();
  });

  exportBtn.addEventListener("click", () => {
    const blob = new Blob([JSON.stringify(config, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "native-dark-selector-rules.json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  importBtn.addEventListener("click", () => importFile.click());
  importFile.addEventListener("change", async () => {
    const file = importFile.files && importFile.files[0];
    if (!file) return;
    try {
      let parsed;
      try {
        parsed = JSON.parse(await file.text());
      } catch (err) {
        siteNote.textContent = `Invalid JSON file: ${errorText(err)}`;
        return;
      }
      const source = NDS.extractImportConfig(parsed);
      if (!source) {
        siteNote.textContent = "Not a Native Dark Selector backup (no rules object). Nothing was changed.";
        return;
      }
      const incoming = NDS.sanitizeConfig(source);
      const limit = NDS.ruleLimitError(incoming);
      if (limit) {
        siteNote.textContent = `Import refused: ${limit} Nothing was changed.`;
        return;
      }
      const currentCount = Object.keys(config.rules).length;
      const incomingCount = Object.keys(incoming.rules).length;
      const skipped = Object.keys(source.rules).length - incomingCount;
      const plural = (n) => `${n} rule${n === 1 ? "" : "s"}`;
      let question = `Replace ${plural(currentCount)} with ${plural(incomingCount)} from "${file.name}"?`;
      if (skipped > 0) {
        question += `\n\n${skipped} invalid or duplicate ${skipped === 1 ? "entry" : "entries"} in the file will be skipped.`;
      }
      question += "\n\nThis also replaces the global mode and pause state, and cannot be undone.";
      if (!window.confirm(question)) {
        siteNote.textContent = "Import cancelled. Nothing was changed.";
        return;
      }
      if (!(await saveState({ replace: incoming }))) {
        siteNote.textContent = `Import failed: ${siteNote.textContent}`;
        return;
      }
      siteNote.textContent = `Imported ${plural(incomingCount)}.`;
    } finally {
      importFile.value = "";
    }
  });

  openFlagBtn.addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "OPEN_CHROME_URL", url: "chrome://flags/#enable-force-dark" });
  });

  openShortcutsBtn.addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "OPEN_CHROME_URL", url: "chrome://extensions/shortcuts" });
  });

  /* One line describing the bridge, built only from what the service worker reports. */
  function describeBridge(info) {
    const status = info && info.status;
    const configNote =
      info && Array.isArray(info.configErrors) && info.configErrors.length
        ? ` Bridge config.json is invalid, agent API disabled: ${info.configErrors[0]}`
        : "";
    if (status === "connected" && info.httpListening && info.serverUrl) {
      return { live: true, text: `AI/MCP bridge live at ${info.serverUrl}.${configNote}` };
    }
    if (status === "connected") {
      return {
        live: false,
        text: `Native host connected, but ${info.lastError || "its HTTP bridge is not listening"}.${configNote}`
      };
    }
    if (status === "connecting") {
      return { live: false, text: "Native MCP host is starting…" };
    }
    if (status === "disabled") {
      return {
        live: false,
        text: "AI/MCP bridge is off. Click MCP to allow native messaging and connect to the local host (installed with scripts/install-native-host)."
      };
    }
    if (status === "error") {
      return {
        live: false,
        text:
          `Native MCP host keeps failing at startup, so the extension stopped relaunching it` +
          `${info.lastError ? `: ${info.lastError}` : ""}. Check native-host.log in the state folder or re-run ` +
          "scripts/install-native-host, then click MCP to retry."
      };
    }
    if (status === "incompatible") {
      return {
        live: false,
        text:
          `Native MCP host is incompatible with this extension` +
          `${info.lastError ? ` (${info.lastError})` : ""}. Reload the extension and re-run ` +
          "scripts/install-native-host from the same release, then click MCP to retry."
      };
    }
    if (status === "not_installed") {
      return {
        live: false,
        text:
          "Native MCP host not installed (run scripts/install-native-host to enable live AI bridge)." +
          (info && info.lastError ? ` Last error: ${info.lastError}` : "")
      };
    }
    return {
      live: false,
      text: `Native MCP host disconnected${info && info.lastError ? `: ${info.lastError}` : ""}. Click MCP to retry.`
    };
  }

  function renderBridgeStatus(info) {
    if (!bridgeStatusBtn) return;
    const { live, text } = describeBridge(info);
    const syncOnly = Boolean(info && info.status === "connected" && !live);
    const failed = Boolean(info && (info.status === "error" || info.status === "incompatible"));
    bridgeStatusBtn.classList.toggle("connected", live);
    bridgeStatusBtn.classList.toggle("error", failed);
    bridgeStatusBtn.textContent = live ? "MCP Live" : syncOnly ? "MCP Sync" : failed ? "MCP Error" : "MCP";
    bridgeStatusBtn.title =
      live || (info && info.status === "disabled")
        ? text
        : `${text} (click to retry; see mcp/README.md to install)`;
  }

  function refreshBridgeStatus() {
    if (!bridgeStatusBtn) return;
    try {
      chrome.runtime.sendMessage({ type: "GET_BRIDGE_STATUS" }, (resp) => {
        if (chrome.runtime.lastError) return;
        renderBridgeStatus(resp);
      });
    } catch (err) {
      NDS.logDebug("popup GET_BRIDGE_STATUS", err);
    }
  }

  if (bridgeStatusBtn) {
    bridgeStatusBtn.addEventListener("click", () => {
      bridgeStatusBtn.textContent = "MCP…";
      // The bridge is opt-in. permissions.request needs this click as its user gesture, so it
      // runs first; it resolves at once without a prompt when the permission is already granted.
      // If Chrome closes the popup for the prompt, the service worker connects on its own
      // (permissions.onAdded).
      chrome.permissions.request({ permissions: ["nativeMessaging"] }).then(
        (granted) => {
          if (!granted) {
            siteNote.textContent = "Native messaging was not allowed, so the AI/MCP bridge stays off.";
            refreshBridgeStatus();
            return;
          }
          reconnectBridge();
        },
        (err) => {
          siteNote.textContent = `Could not request the native messaging permission: ${errorText(err)}`;
          refreshBridgeStatus();
        }
      );
    });
  }

  function reconnectBridge() {
    try {
      chrome.runtime.sendMessage({ type: "RECONNECT_BRIDGE" }, (resp) => {
        if (chrome.runtime.lastError) {
          siteNote.textContent = `Could not reach the extension service worker: ${chrome.runtime.lastError.message}`;
          return;
        }
        renderBridgeStatus(resp);
        siteNote.textContent = describeBridge(resp).text;
      });
    } catch (err) {
      siteNote.textContent = `Could not reach the extension service worker: ${errorText(err)}`;
    }
  }

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "sync") return;
    const next = configMirror.update(changes);
    if (!next) return;
    config = next;
    render();
  });

  loadState();
  refreshBridgeStatus();
})();
