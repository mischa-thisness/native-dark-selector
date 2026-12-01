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

  async function loadState() {
    const [tabs, stored] = await Promise.all([
      chrome.tabs.query({ active: true, currentWindow: true }),
      chrome.storage.sync.get(NDS.STORAGE_KEY)
    ]);
    activeTab = tabs[0] || null;
    const url = activeTab ? activeTab.url || "" : "";
    activeProtected = NDS.isProtectedUrl(url);
    activeHost = activeProtected ? null : NDS.normalizeHost(url);
    config = NDS.sanitizeConfig(stored && stored[NDS.STORAGE_KEY]);
    render();
  }

  async function saveState(next) {
    const sanitized = NDS.sanitizeConfig(next);
    // Adopt the new config only once the write succeeded, so the popup never shows unsaved state.
    await chrome.storage.sync.set({ [NDS.STORAGE_KEY]: sanitized });
    config = sanitized;
    render();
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
          const nextRules = { ...config.rules };
          delete nextRules[host];
          saveState({ ...config, rules: nextRules });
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
    saveState({ ...config, enabled: masterToggle.checked });
  });

  for (const btn of segBtns) {
    btn.addEventListener("click", () => {
      if (!activeHost) return;
      const rule = btn.dataset.rule;
      const nextRules = { ...config.rules };
      if (rule === "auto") {
        delete nextRules[activeHost];
      } else {
        nextRules[activeHost] = rule;
      }
      saveState({ ...config, rules: nextRules });
    });
  }

  for (const btn of modeBtns) {
    btn.addEventListener("click", () => {
      saveState({ ...config, mode: btn.dataset.mode });
    });
  }

  function addManualRule() {
    const host = NDS.normalizeHost(manualHost.value);
    if (!host) {
      manualHost.focus();
      return;
    }
    const nextRules = { ...config.rules, [host]: manualRule.value };
    manualHost.value = "";
    saveState({ ...config, rules: nextRules });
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
      } catch (_) {
        siteNote.textContent = "Invalid JSON file.";
        return;
      }
      const source = NDS.extractImportConfig(parsed);
      if (!source) {
        siteNote.textContent = "Not a Native Dark Selector backup (no rules object). Nothing was changed.";
        return;
      }
      const incoming = NDS.sanitizeConfig(source);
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
      try {
        await saveState(incoming);
      } catch (_) {
        siteNote.textContent = "Import failed: the rules could not be saved. Nothing was changed.";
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

  function renderBridgeStatus(info) {
    if (!bridgeStatusBtn) return;
    const connected = Boolean(info && info.status === "connected");
    bridgeStatusBtn.classList.toggle("connected", connected);
    bridgeStatusBtn.textContent = connected ? "MCP Live" : "MCP";
    bridgeStatusBtn.title = connected
      ? `AI/MCP Bridge connected (${info.serverUrl || "http://127.0.0.1:18435/mcp"})`
      : "Optional AI/MCP Native Host not connected (click to retry; see mcp/README.md to install)";
  }

  function refreshBridgeStatus() {
    if (!bridgeStatusBtn) return;
    try {
      chrome.runtime.sendMessage({ type: "GET_BRIDGE_STATUS" }, (resp) => {
        if (chrome.runtime.lastError) return;
        renderBridgeStatus(resp);
      });
    } catch (_) {}
  }

  if (bridgeStatusBtn) {
    bridgeStatusBtn.addEventListener("click", () => {
      try {
        chrome.runtime.sendMessage({ type: "RECONNECT_BRIDGE" }, (resp) => {
          if (chrome.runtime.lastError) return;
          renderBridgeStatus(resp);
          if (resp && resp.status === "connected") {
            siteNote.textContent = `AI/MCP bridge live at ${resp.serverUrl || "http://127.0.0.1:18435/mcp"}.`;
          } else {
            siteNote.textContent = "Native MCP host not installed (run scripts/install-native-host to enable live AI bridge).";
          }
        });
      } catch (_) {}
    });
  }

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "sync" || !changes[NDS.STORAGE_KEY]) return;
    config = NDS.sanitizeConfig(changes[NDS.STORAGE_KEY].newValue);
    render();
  });

  loadState();
  refreshBridgeStatus();
})();
