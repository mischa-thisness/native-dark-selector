(function () {
  "use strict";

  const NDS = globalThis.NDS;

  const openAssistantBtn = document.getElementById("openAssistantBtn");
  const masterToggle = document.getElementById("masterToggle");
  const masterSwitchLabel = document.getElementById("masterSwitchLabel");
  const diagBanner = document.getElementById("diagBanner");
  const diagBannerText = document.getElementById("diagBannerText");
  const diagBannerAction = document.getElementById("diagBannerAction");
  const currentHostEl = document.getElementById("currentHost");
  const nativeDarkChip = document.getElementById("nativeDarkChip");
  const scopeToggleBtn = document.getElementById("scopeToggleBtn");
  const statusPill = document.getElementById("statusPill");
  const siteNote = document.getElementById("siteNote");
  const segBtns = Array.from(document.querySelectorAll(".seg-btn"));
  const tuneDrawer = document.getElementById("tuneDrawer");
  const tuneBadge = document.getElementById("tuneBadge");
  const optChips = Array.from(document.querySelectorAll(".opt-chip"));
  const customSelectorInput = document.getElementById("customSelectorInput");
  const addSelectorBtn = document.getElementById("addSelectorBtn");
  const activeSelectorsEl = document.getElementById("activeSelectors");
  const resetFilterBtn = document.getElementById("resetFilterBtn");
  const brightnessRange = document.getElementById("brightnessRange");
  const brightnessVal = document.getElementById("brightnessVal");
  const contrastRange = document.getElementById("contrastRange");
  const contrastVal = document.getElementById("contrastVal");
  const sepiaRange = document.getElementById("sepiaRange");
  const sepiaVal = document.getElementById("sepiaVal");
  const modeBtns = Array.from(document.querySelectorAll(".mode-btn"));
  const followSystemToggle = document.getElementById("followSystemToggle");
  const showBadgeToggle = document.getElementById("showBadgeToggle");
  const pierceShadowToggle = document.getElementById("pierceShadowToggle");
  const prepaintToggle = document.getElementById("prepaintToggle");
  const scheduleToggle = document.getElementById("scheduleToggle");
  const schedStart = document.getElementById("schedStart");
  const schedEnd = document.getElementById("schedEnd");
  const rulesTitle = document.getElementById("rulesTitle");
  const rulesList = document.getElementById("rulesList");
  const manualHost = document.getElementById("manualHost");
  const manualRule = document.getElementById("manualRule");
  const addRuleBtn = document.getElementById("addRuleBtn");
  const filterRow = document.getElementById("filterRow");
  const rulesSearch = document.getElementById("rulesSearch");
  const filterPills = Array.from(document.querySelectorAll(".filter-pill"));
  const exportBtn = document.getElementById("exportBtn");
  const importBtn = document.getElementById("importBtn");
  const clearRulesBtn = document.getElementById("clearRulesBtn");
  const importFile = document.getElementById("importFile");
  const importConfirmBar = document.getElementById("importConfirmBar");
  const importConfirmText = document.getElementById("importConfirmText");
  const importMergeBtn = document.getElementById("importMergeBtn");
  const importReplaceBtn = document.getElementById("importReplaceBtn");
  const importCancelBtn = document.getElementById("importCancelBtn");
  const toastMsg = document.getElementById("toastMsg");
  const quotaText = document.getElementById("quotaText");
  const openFlagBtn = document.getElementById("openFlagBtn");
  const openShortcutsBtn = document.getElementById("openShortcutsBtn");

  const RULE_CYCLE = ["light", "dark", "force"];

  let config = NDS.sanitizeConfig(null);
  let prefs = NDS.sanitizePrefs(null);
  let scoped = NDS.sanitizeScoped(null);
  let activeTab = null;
  let activeUrl = "";
  let activeCtx = NDS.parseUrlContext("");
  let activeHost = null;
  let activeParentDomain = null;
  let activeIsFile = false;
  let activeProtected = true;
  let scopeOptions = []; // [{ id, key, display, chipLabel }]
  let scopeIdx = 0;
  let pageInfo = null;
  let fileAccessMissing = false;
  let storageError = null;
  let shortcuts = {};
  let activeFilterType = "all";
  let clearConfirmTimer = null;
  let clearArmed = false;
  let pendingImport = null;
  let toastTimer = null;

  const darkMql =
    typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: dark)")
      : null;

  function getSystemPrefersDark() {
    if (pageInfo && typeof pageInfo.systemPrefersDark === "boolean") {
      return pageInfo.systemPrefersDark;
    }
    return darkMql ? Boolean(darkMql.matches) : null;
  }

  function showToast(text, isError) {
    if (toastTimer) clearTimeout(toastTimer);
    toastMsg.textContent = text || "";
    toastMsg.classList.toggle("error", Boolean(isError));
    if (text) {
      toastTimer = setTimeout(() => {
        toastMsg.textContent = "";
        toastMsg.classList.remove("error");
      }, 3200);
    }
  }

  function openChromeUrl(url) {
    chrome.runtime.sendMessage({ type: "OPEN_CHROME_URL", url });
  }

  function buildScopeOptions() {
    scopeOptions = [];
    if (!activeHost) return;

    scopeOptions.push({
      id: "host",
      key: activeHost,
      display: activeHost,
      chipLabel: "Host"
    });

    if (activeCtx.port) {
      scopeOptions.push({
        id: "port",
        key: activeCtx.hostPort,
        display: activeCtx.hostPort,
        chipLabel: `:${activeCtx.port}`
      });
    }

    if (activeCtx.firstPathSegment) {
      const pathKey = `${activeCtx.hostPort}${activeCtx.firstPathSegment}`;
      scopeOptions.push({
        id: "path",
        key: pathKey,
        display: pathKey,
        chipLabel: activeCtx.firstPathSegment
      });
    }

    if (activeParentDomain) {
      scopeOptions.push({
        id: "root",
        key: activeParentDomain,
        display: `*.${activeParentDomain}`,
        chipLabel: `*.${activeParentDomain}`
      });
    }

    if (scopeIdx >= scopeOptions.length) scopeIdx = 0;
  }

  function getCurrentScope() {
    return scopeOptions[scopeIdx] || null;
  }

  async function loadShortcuts() {
    const map = {};
    try {
      const cmds = await chrome.commands.getAll();
      for (const cmd of cmds) {
        if (cmd && cmd.name) map[cmd.name] = cmd.shortcut || "";
      }
    } catch (_) {}
    shortcuts = map;
  }

  async function inspectActiveTab(allowReinject) {
    if (!activeTab || typeof activeTab.id !== "number" || activeProtected) {
      pageInfo = null;
      fileAccessMissing = false;
      return;
    }

    try {
      const resp = await chrome.tabs.sendMessage(activeTab.id, { type: "INSPECT_PAGE" });
      if (resp && resp.ok) {
        pageInfo = resp;
        fileAccessMissing = false;
        return;
      }
    } catch (_) {
      if (activeIsFile) {
        pageInfo = null;
        fileAccessMissing = true;
        return;
      }
      if (allowReinject) {
        try {
          const res = await chrome.runtime.sendMessage({ type: "REINJECT_TAB", tabId: activeTab.id });
          if (res && res.ok) {
            await new Promise((r) => setTimeout(r, 70));
            await inspectActiveTab(false);
            return;
          }
        } catch (_) {}
      }
    }
    pageInfo = null;
  }

  async function loadState() {
    const [tabs, synced] = await Promise.all([
      chrome.tabs.query({ active: true, currentWindow: true }),
      NDS.loadSyncedState(),
      loadShortcuts()
    ]);
    activeTab = tabs[0] || null;
    activeUrl = activeTab ? activeTab.url || "" : "";
    activeProtected = NDS.isProtectedUrl(activeUrl);
    activeIsFile = /^file:\/\//i.test(activeUrl);
    activeCtx = NDS.parseUrlContext(activeUrl);
    activeHost = activeProtected ? null : activeCtx.host;
    activeParentDomain = activeHost ? NDS.getParentDomain(activeHost) : null;
    config = synced.config;
    prefs = synced.prefs;
    scoped = synced.scoped;
    buildScopeOptions();

    // If a scoped rule is already matching this tab, default scope selector to it for immediate clarity
    if (activeHost) {
      const scopedMatch = NDS.findMatchingScopedRule(activeCtx, scoped.scopedRules);
      if (scopedMatch.matchedHost) {
        const matchIdx = scopeOptions.findIndex((o) => o.key === scopedMatch.matchedHost);
        if (matchIdx >= 0) scopeIdx = matchIdx;
      }
    }

    render();
    await inspectActiveTab(true);
    render();
  }

  async function saveState(nextConfig, nextPrefs, nextScoped) {
    const prevConfig = config;
    const prevPrefs = prefs;
    const prevScoped = scoped;
    config = NDS.sanitizeConfig(nextConfig);
    prefs = NDS.sanitizePrefs(nextPrefs !== undefined ? nextPrefs : prefs);
    scoped = NDS.sanitizeScoped(nextScoped !== undefined ? nextScoped : scoped);
    storageError = null;
    render();

    try {
      await NDS.saveSyncedState(config, prefs, scoped);
      setTimeout(async () => {
        await inspectActiveTab(false);
        render();
      }, 90);
    } catch (err) {
      config = prevConfig;
      prefs = prevPrefs;
      scoped = prevScoped;
      storageError = err && err.message ? err.message : "Failed to save to Chrome Sync.";
      showToast(storageError, true);
      render();
    }
  }

  function getDisplayedRuleForScope(scope) {
    if (!scope) return "auto";
    if (scope.id === "port" || scope.id === "path") {
      return scoped.scopedRules[scope.key] || "auto";
    }
    if (config.rules[scope.key]) return config.rules[scope.key];
    if (!scope.key.startsWith("www.") && config.rules["www." + scope.key]) {
      return config.rules["www." + scope.key];
    }
    return "auto";
  }

  function renderDiagnosticBanner(resolved) {
    if (storageError) {
      diagBanner.hidden = false;
      diagBanner.className = "banner error";
      diagBannerText.textContent = storageError;
      diagBannerAction.hidden = false;
      diagBannerAction.textContent = "Dismiss";
      diagBannerAction.onclick = () => {
        storageError = null;
        render();
      };
      return;
    }

    if (fileAccessMissing && activeIsFile) {
      diagBanner.hidden = false;
      diagBanner.className = "banner info";
      diagBannerText.textContent = "Enable 'Allow access to file URLs' for local files.";
      diagBannerAction.hidden = false;
      diagBannerAction.textContent = "Settings";
      diagBannerAction.onclick = () => openChromeUrl(`chrome://extensions/?id=${chrome.runtime.id}`);
      return;
    }

    if (
      pageInfo &&
      pageInfo.autoDarkFlagDetected === false &&
      resolved &&
      (resolved.action === "native-dark" || resolved.action === "force-dark")
    ) {
      diagBanner.hidden = false;
      diagBanner.className = "banner";
      diagBannerText.textContent = "Chrome's Auto Dark flag appears off on this machine.";
      diagBannerAction.hidden = false;
      diagBannerAction.textContent = "Enable Flag";
      diagBannerAction.onclick = () => openChromeUrl("chrome://flags/#enable-force-dark");
      return;
    }

    if (
      pageInfo &&
      pageInfo.siteOptedOutMeta &&
      resolved &&
      resolved.action === "native-dark" &&
      activeHost
    ) {
      diagBanner.hidden = false;
      diagBanner.className = "banner hint";
      diagBannerText.textContent = "This site blocks Auto Dark Mode.";
      diagBannerAction.hidden = false;
      diagBannerAction.textContent = "Use Force";
      diagBannerAction.onclick = () => {
        const scope = getCurrentScope();
        const res = NDS.setAnyRule(config, scoped, scope ? scope.key : activeHost, "force");
        saveState(res.config, prefs, res.scoped);
      };
      return;
    }

    diagBanner.hidden = true;
  }

  function renderTuneDrawer() {
    if (activeProtected || !activeHost) {
      tuneDrawer.hidden = true;
      return;
    }
    tuneDrawer.hidden = false;

    const hostOptOuts = scoped.elementOptOuts[activeHost] || [];
    const currentFilter = NDS.resolveSiteFilter(activeHost, scoped) || { ...NDS.DEFAULT_FILTER };
    const filterActive = !NDS.isDefaultFilter(currentFilter);
    const activeCount = hostOptOuts.length + (filterActive ? 1 : 0);

    if (activeCount > 0) {
      tuneBadge.hidden = false;
      tuneBadge.textContent = `${activeCount} active`;
    } else {
      tuneBadge.hidden = true;
    }

    for (const chip of optChips) {
      const sel = chip.dataset.selector;
      const parts = sel.split(",").map((s) => s.trim());
      const isActive = parts.every((p) => hostOptOuts.includes(p)) || hostOptOuts.includes(sel);
      chip.classList.toggle("active", isActive);
    }

    activeSelectorsEl.innerHTML = "";
    for (const sel of hostOptOuts) {
      const pill = document.createElement("span");
      pill.className = "sel-pill";
      const code = document.createElement("span");
      code.textContent = sel;
      const rm = document.createElement("button");
      rm.type = "button";
      rm.textContent = "×";
      rm.title = `Remove ${sel}`;
      rm.addEventListener("click", () => {
        saveState(config, prefs, NDS.removeElementOptOut(scoped, activeHost, [sel]));
      });
      pill.appendChild(code);
      pill.appendChild(rm);
      activeSelectorsEl.appendChild(pill);
    }

    brightnessRange.value = String(currentFilter.brightness);
    brightnessVal.textContent = `${currentFilter.brightness}%`;
    contrastRange.value = String(currentFilter.contrast);
    contrastVal.textContent = `${currentFilter.contrast}%`;
    sepiaRange.value = String(currentFilter.sepia);
    sepiaVal.textContent = `${currentFilter.sepia}%`;
  }

  function render() {
    const toggleSiteKey = shortcuts["toggle-site"] || "";
    const toggleGlobalKey = shortcuts["toggle-global"] || "";

    masterToggle.checked = config.enabled;
    masterSwitchLabel.title = toggleGlobalKey ? `Master Switch (${toggleGlobalKey})` : "Master Switch";
    openShortcutsBtn.textContent = toggleSiteKey ? `Shortcuts (${toggleSiteKey})` : "Shortcuts";

    // Mode cards & preferences
    for (const btn of modeBtns) {
      const isActive = btn.dataset.mode === config.mode;
      btn.classList.toggle("active", isActive);
      btn.setAttribute("aria-pressed", String(isActive));
    }
    followSystemToggle.checked = prefs.followSystemTheme;
    showBadgeToggle.checked = prefs.showBadge;
    pierceShadowToggle.checked = prefs.pierceShadowDom;
    prepaintToggle.checked = prefs.prepaintCss;

    scheduleToggle.checked = prefs.schedule.enabled;
    if (document.activeElement !== schedStart) schedStart.value = prefs.schedule.start;
    if (document.activeElement !== schedEnd) schedEnd.value = prefs.schedule.end;
    schedStart.disabled = !prefs.schedule.enabled;
    schedEnd.disabled = !prefs.schedule.enabled;

    if (document.activeElement !== manualRule) {
      manualRule.value = config.mode === "blocklist" ? "light" : "dark";
    }

    let resolved = null;

    if (activeProtected || !activeHost) {
      currentHostEl.textContent = "Protected browser page";
      nativeDarkChip.hidden = true;
      scopeToggleBtn.hidden = true;
      statusPill.textContent = "Restricted";
      statusPill.className = "status-pill paused";
      siteNote.textContent = "Chrome blocks extensions on chrome:// pages and extension stores.";
      for (const btn of segBtns) {
        btn.disabled = true;
        btn.classList.remove("active");
        btn.setAttribute("aria-checked", "false");
      }
    } else {
      const scope = getCurrentScope();
      currentHostEl.textContent = scope ? scope.display : activeHost;
      currentHostEl.title = currentHostEl.textContent;

      nativeDarkChip.hidden = !(pageInfo && pageInfo.nativeDarkDeclared);

      if (scopeOptions.length > 1) {
        const nextScope = scopeOptions[(scopeIdx + 1) % scopeOptions.length];
        scopeToggleBtn.hidden = false;
        scopeToggleBtn.classList.toggle("scoped-active", scope.id !== "host");
        scopeToggleBtn.textContent = `Scope: ${scope.chipLabel}`;
        scopeToggleBtn.title = `Targeting ${scope.display}. Click to switch to ${nextScope.display}.`;
      } else {
        scopeToggleBtn.hidden = true;
      }

      const displayedRule = getDisplayedRuleForScope(scope);
      resolved = NDS.resolveEffectiveAction(config, activeUrl, {
        prefs,
        scoped,
        systemPrefersDark: getSystemPrefersDark()
      });

      for (const btn of segBtns) {
        const isActive = btn.dataset.rule === displayedRule;
        btn.disabled = false;
        btn.classList.toggle("active", isActive);
        btn.setAttribute("aria-checked", String(isActive));
      }

      if (!config.enabled) {
        statusPill.textContent = "Paused";
        statusPill.className = "status-pill paused";
        siteNote.textContent = toggleGlobalKey
          ? `Master switch is paused (${toggleGlobalKey} to resume).`
          : "Master switch is paused.";
      } else if (resolved.pausedReason === "schedule") {
        statusPill.textContent = "Scheduled";
        statusPill.className = "status-pill paused";
        siteNote.textContent = `Outside dark hours (${prefs.schedule.start}–${prefs.schedule.end}).`;
      } else if (resolved.pausedReason === "system-light") {
        statusPill.textContent = "OS Light";
        statusPill.className = "status-pill paused";
        siteNote.textContent = "Follow OS Theme is active — auto-paused while system is in Light mode.";
      } else if (resolved.action === "force-dark") {
        statusPill.textContent = "Forced Dark";
        statusPill.className = "status-pill force";
        siteNote.textContent =
          resolved.matchedHost && resolved.matchedHost !== activeHost
            ? `Matched rule: ${resolved.matchedHost}. Overrides page opt-outs.`
            : "Overrides page color-scheme opt-outs so Chrome's native filter applies.";
      } else if (resolved.action === "native-dark") {
        statusPill.textContent = "Native Dark";
        statusPill.className = "status-pill";
        siteNote.textContent =
          resolved.matchedHost && resolved.matchedHost !== activeHost
            ? `Matched rule: ${resolved.matchedHost}. Zero-overhead Blink filter active.`
            : toggleSiteKey
              ? `Zero-overhead Chrome Blink filter active (${toggleSiteKey} to toggle).`
              : "Zero-overhead Chrome Blink native dark filter active.";
      } else {
        statusPill.textContent = "Original Light";
        statusPill.className = "status-pill light";
        siteNote.textContent =
          resolved.matchedHost && resolved.matchedHost !== activeHost
            ? `Matched Light opt-out: ${resolved.matchedHost}.`
            : pageInfo && pageInfo.nativeDarkDeclared
              ? "Native dark site preserved (no light override needed)."
              : "Opted out of Chrome's native dark filter via color-scheme: only light.";
      }
    }

    renderTuneDrawer();
    renderDiagnosticBanner(resolved);
    renderRulesList();
  }

  function renderRulesList() {
    const hostEntries = Object.entries(config.rules).map(([key, rule]) => ({ key, rule, isScoped: false }));
    const scopedEntries = Object.entries(scoped.scopedRules).map(([key, rule]) => ({ key, rule, isScoped: true }));
    const allEntries = [...scopedEntries, ...hostEntries].sort((a, b) => a.key.localeCompare(b.key));
    const totalCount = allEntries.length;

    rulesTitle.textContent = `Site Rules (${totalCount})`;
    clearRulesBtn.hidden = totalCount === 0;
    if (!clearArmed) clearRulesBtn.textContent = "Clear";

    const query = (rulesSearch.value || "").trim().toLowerCase();
    filterRow.hidden = totalCount < 4 && !query && activeFilterType === "all";

    for (const pill of filterPills) {
      pill.classList.toggle("active", pill.dataset.filter === activeFilterType);
    }

    const filtered = allEntries.filter((entry) => {
      if (activeFilterType !== "all" && entry.rule !== activeFilterType) return false;
      if (query && !entry.key.includes(query)) return false;
      return true;
    });

    rulesList.innerHTML = "";

    if (totalCount === 0) {
      const li = document.createElement("li");
      li.className = "empty-rules";
      const keyHint = shortcuts["toggle-site"] ? ` or press ${shortcuts["toggle-site"]}` : "";
      li.textContent =
        config.mode === "blocklist"
          ? `No exceptions yet. Click Light above${keyHint} on any site to exclude it.`
          : `No selected sites yet. Click Dark above${keyHint} to darken a site.`;
      rulesList.appendChild(li);
    } else if (filtered.length === 0) {
      const li = document.createElement("li");
      li.className = "empty-rules";
      li.textContent = "No matching rules.";
      rulesList.appendChild(li);
    } else {
      for (const entry of filtered) {
        const li = document.createElement("li");
        li.className = "rule-item";

        const wrap = document.createElement("div");
        wrap.className = "rule-host-wrap";

        const spanHost = document.createElement("span");
        spanHost.className = "rule-host";
        spanHost.textContent = entry.key;
        spanHost.title = entry.key;
        wrap.appendChild(spanHost);

        if (entry.isScoped) {
          const sp = document.createElement("span");
          sp.className = "scope-pill";
          sp.textContent = entry.key.includes("/") ? "path" : "port";
          wrap.appendChild(sp);
        }

        const right = document.createElement("div");
        right.className = "rule-right";

        const tag = document.createElement("button");
        tag.type = "button";
        tag.className = `rule-tag ${entry.rule}`;
        tag.textContent = entry.rule;
        tag.title = `Click to cycle rule for ${entry.key}`;
        tag.addEventListener("click", () => {
          const nextRule = RULE_CYCLE[(RULE_CYCLE.indexOf(entry.rule) + 1) % RULE_CYCLE.length];
          const res = NDS.setAnyRule(config, scoped, entry.key, nextRule);
          saveState(res.config, prefs, res.scoped);
        });

        const del = document.createElement("button");
        del.type = "button";
        del.className = "rule-del";
        del.title = `Remove rule for ${entry.key}`;
        del.setAttribute("aria-label", `Remove rule for ${entry.key}`);
        del.textContent = "×";
        del.addEventListener("click", () => {
          const res = NDS.setAnyRule(config, scoped, entry.key, "auto");
          saveState(res.config, prefs, res.scoped);
        });

        right.appendChild(tag);
        right.appendChild(del);
        li.appendChild(wrap);
        li.appendChild(right);
        rulesList.appendChild(li);
      }
    }

    const packed = NDS.packSyncItems(config, prefs, 0, scoped);
    const kb = (packed.totalBytes / 1024).toFixed(1);
    const maxKb = Math.round(NDS.MAX_SYNC_TOTAL_BYTES / 1024);
    const shardSuffix = packed.shardCount > 0 ? ` · ${packed.shardCount + 1} shards` : "";
    quotaText.textContent = `${kb} / ${maxKb} KB sync${shardSuffix}`;
    quotaText.classList.toggle("warn", packed.totalBytes > NDS.MAX_SYNC_TOTAL_BYTES * 0.8);
  }

  // --- Event Listeners ---

  openAssistantBtn.addEventListener("click", async () => {
    try {
      if (chrome.sidePanel && typeof chrome.sidePanel.open === "function" && activeTab && typeof activeTab.windowId === "number") {
        await chrome.sidePanel.open({ windowId: activeTab.windowId });
        window.close();
        return;
      }
    } catch (_) {}
    chrome.runtime.sendMessage({ type: "OPEN_ASSISTANT" });
    window.close();
  });

  masterToggle.addEventListener("change", () => {
    saveState({ ...config, enabled: masterToggle.checked }, prefs, scoped);
  });

  scopeToggleBtn.addEventListener("click", () => {
    if (scopeOptions.length <= 1) return;
    scopeIdx = (scopeIdx + 1) % scopeOptions.length;
    render();
  });

  for (const btn of segBtns) {
    btn.addEventListener("click", () => {
      const scope = getCurrentScope();
      if (!scope) return;
      const res = NDS.setAnyRule(config, scoped, scope.key, btn.dataset.rule);
      saveState(res.config, prefs, res.scoped);
    });
  }

  for (const chip of optChips) {
    chip.addEventListener("click", () => {
      if (!activeHost) return;
      const sel = chip.dataset.selector;
      const hostList = scoped.elementOptOuts[activeHost] || [];
      const parts = sel.split(",").map((s) => s.trim());
      const already = parts.every((p) => hostList.includes(p)) || hostList.includes(sel);
      const nextScoped = already
        ? NDS.removeElementOptOut(scoped, activeHost, [sel, ...parts])
        : NDS.addElementOptOut(scoped, activeHost, [sel]);
      saveState(config, prefs, nextScoped);
    });
  }

  function addCustomSelector() {
    if (!activeHost) return;
    const raw = customSelectorInput.value.trim();
    const sel = NDS.sanitizeCssSelector(raw);
    if (!sel) {
      showToast("Enter a valid CSS selector (e.g. .map-box or #chart).", true);
      customSelectorInput.focus();
      return;
    }
    customSelectorInput.value = "";
    saveState(config, prefs, NDS.addElementOptOut(scoped, activeHost, [sel]));
    showToast(`Keeping ${sel} light`);
  }

  addSelectorBtn.addEventListener("click", addCustomSelector);
  customSelectorInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") addCustomSelector();
  });

  function onSliderChange() {
    if (!activeHost) return;
    const patch = {
      brightness: Number(brightnessRange.value),
      contrast: Number(contrastRange.value),
      sepia: Number(sepiaRange.value)
    };
    brightnessVal.textContent = `${patch.brightness}%`;
    contrastVal.textContent = `${patch.contrast}%`;
    sepiaVal.textContent = `${patch.sepia}%`;
    saveState(config, prefs, NDS.setSiteFilter(scoped, activeHost, patch));
  }

  brightnessRange.addEventListener("change", onSliderChange);
  contrastRange.addEventListener("change", onSliderChange);
  sepiaRange.addEventListener("change", onSliderChange);
  brightnessRange.addEventListener("input", () => { brightnessVal.textContent = `${brightnessRange.value}%`; });
  contrastRange.addEventListener("input", () => { contrastVal.textContent = `${contrastRange.value}%`; });
  sepiaRange.addEventListener("input", () => { sepiaVal.textContent = `${sepiaRange.value}%`; });

  resetFilterBtn.addEventListener("click", () => {
    if (!activeHost) return;
    saveState(config, prefs, NDS.setSiteFilter(scoped, activeHost, null));
    showToast("Reset filter to defaults");
  });

  for (const btn of modeBtns) {
    btn.addEventListener("click", () => {
      saveState({ ...config, mode: btn.dataset.mode }, prefs, scoped);
    });
  }

  followSystemToggle.addEventListener("change", () => {
    saveState(config, { ...prefs, followSystemTheme: followSystemToggle.checked }, scoped);
  });

  showBadgeToggle.addEventListener("change", () => {
    saveState(config, { ...prefs, showBadge: showBadgeToggle.checked }, scoped);
  });

  pierceShadowToggle.addEventListener("change", () => {
    saveState(config, { ...prefs, pierceShadowDom: pierceShadowToggle.checked }, scoped);
  });

  prepaintToggle.addEventListener("change", () => {
    saveState(config, { ...prefs, prepaintCss: prepaintToggle.checked }, scoped);
  });

  function updateScheduleFromUi() {
    saveState(
      config,
      {
        ...prefs,
        schedule: {
          enabled: scheduleToggle.checked,
          start: schedStart.value || "19:00",
          end: schedEnd.value || "07:00"
        }
      },
      scoped
    );
  }

  scheduleToggle.addEventListener("change", updateScheduleFromUi);
  schedStart.addEventListener("change", updateScheduleFromUi);
  schedEnd.addEventListener("change", updateScheduleFromUi);

  function addManualRule() {
    const raw = manualHost.value.trim();
    const parsed = NDS.normalizeScopeKey(raw);
    if (!parsed) {
      showToast(raw ? "Enter a valid domain, host:port, or host/path." : "Enter a domain first.", true);
      manualHost.focus();
      return;
    }
    const rule = manualRule.value;
    manualHost.value = "";
    const res = NDS.setAnyRule(config, scoped, parsed.key, rule);
    saveState(res.config, prefs, res.scoped);
    showToast(`Added ${parsed.key} (${rule})`);
  }

  addRuleBtn.addEventListener("click", addManualRule);
  manualHost.addEventListener("keydown", (e) => {
    if (e.key === "Enter") addManualRule();
  });

  rulesSearch.addEventListener("input", renderRulesList);

  for (const pill of filterPills) {
    pill.addEventListener("click", () => {
      activeFilterType = pill.dataset.filter;
      renderRulesList();
    });
  }

  clearRulesBtn.addEventListener("click", () => {
    const count = Object.keys(config.rules).length + Object.keys(scoped.scopedRules).length;
    if (count === 0) return;

    if (!clearArmed) {
      clearArmed = true;
      clearRulesBtn.textContent = "Confirm?";
      if (clearConfirmTimer) clearTimeout(clearConfirmTimer);
      clearConfirmTimer = setTimeout(() => {
        clearArmed = false;
        clearRulesBtn.textContent = "Clear";
      }, 3500);
      return;
    }

    clearArmed = false;
    if (clearConfirmTimer) clearTimeout(clearConfirmTimer);
    clearRulesBtn.textContent = "Clear";
    activeFilterType = "all";
    rulesSearch.value = "";
    saveState({ ...config, rules: {} }, prefs, { ...scoped, scopedRules: {} });
    showToast(`Cleared ${count} rule${count === 1 ? "" : "s"}`);
  });

  exportBtn.addEventListener("click", () => {
    const payload = NDS.buildExportPayload(config, prefs, scoped);
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "native-dark-selector-rules.json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    const count = Object.keys(config.rules).length + Object.keys(scoped.scopedRules).length;
    showToast(`Exported ${count} rule${count === 1 ? "" : "s"}`);
  });

  function hideImportBar() {
    pendingImport = null;
    importConfirmBar.hidden = true;
  }

  importBtn.addEventListener("click", () => importFile.click());
  importFile.addEventListener("change", async () => {
    const file = importFile.files && importFile.files[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const result = NDS.validateImportPayload(parsed);
      if (!result.ok) {
        showToast(result.error, true);
        return;
      }

      const existingCount = Object.keys(config.rules).length + Object.keys(scoped.scopedRules).length;
      if (existingCount === 0) {
        await saveState(result.config, result.prefs || prefs, result.scoped || scoped);
        showToast(`Imported ${result.ruleCount} rule${result.ruleCount === 1 ? "" : "s"}`);
      } else {
        pendingImport = result;
        importConfirmText.textContent = `Import ${result.ruleCount} rule${result.ruleCount === 1 ? "" : "s"}?`;
        importConfirmBar.hidden = false;
      }
    } catch (_) {
      showToast("Invalid JSON file.", true);
    } finally {
      importFile.value = "";
    }
  });

  importMergeBtn.addEventListener("click", async () => {
    if (!pendingImport) return;
    const mergedCfg = NDS.mergeConfigs(config, pendingImport.config);
    const mergedScoped = pendingImport.scoped ? NDS.mergeScoped(scoped, pendingImport.scoped) : scoped;
    const count = pendingImport.ruleCount;
    hideImportBar();
    await saveState(mergedCfg, prefs, mergedScoped);
    showToast(`Merged ${count} rule${count === 1 ? "" : "s"}`);
  });

  importReplaceBtn.addEventListener("click", async () => {
    if (!pendingImport) return;
    const nextCfg = pendingImport.config;
    const nextPrefs = pendingImport.prefs || prefs;
    const nextScoped = pendingImport.scoped || NDS.sanitizeScoped(null);
    const count = pendingImport.ruleCount;
    hideImportBar();
    await saveState(nextCfg, nextPrefs, nextScoped);
    showToast(`Replaced with ${count} rule${count === 1 ? "" : "s"}`);
  });

  importCancelBtn.addEventListener("click", hideImportBar);

  openFlagBtn.addEventListener("click", () => openChromeUrl("chrome://flags/#enable-force-dark"));
  openShortcutsBtn.addEventListener("click", () => openChromeUrl("chrome://extensions/shortcuts"));

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "sync" || !NDS.isSyncChangeRelevant(changes)) return;
    NDS.loadSyncedState()
      .then((synced) => {
        config = synced.config;
        prefs = synced.prefs;
        scoped = synced.scoped;
        render();
      })
      .catch(() => {});
  });

  if (darkMql && typeof darkMql.addEventListener === "function") {
    darkMql.addEventListener("change", render);
  }

  loadState();
})();
