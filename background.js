/* Native Dark Selector — Manifest V3 Service Worker (v1.2).
 * Manages synced state (+ automatic >8KB sharding + local fast-path cache),
 * dynamic zero-flash pre-paint CSS registration, schedule alarms, live tab updates
 * (including SPA path transitions & http/https/file fallback injection),
 * OS-native shortcut tooltips, toolbar badges, context menus, and Voice/Chat Side Panel.
 */
importScripts("shared.js");

const NDS = globalThis.NDS;

const SESSION_THEME_KEY = "nds_system_prefers_dark";
const SCHEDULE_ALARM_NAME = "nds-schedule-tick";
const PREPAINT_SCRIPT_IDS = ["nds-prepaint-light", "nds-prepaint-force"];

const ICON_ON = {
  16: "icons/icon-16.png",
  32: "icons/icon-32.png",
  48: "icons/icon-48.png",
  128: "icons/icon-128.png"
};

const ICON_OFF = {
  16: "icons/icon-off-16.png",
  32: "icons/icon-off-32.png",
  48: "icons/icon-off-48.png",
  128: "icons/icon-off-128.png"
};

let cachedState = null; // { config, prefs, scoped }
let cachedShortcuts = null;
let knownSystemPrefersDark = null;
let prepaintQueue = Promise.resolve();

async function getSystemPrefersDark() {
  if (typeof knownSystemPrefersDark === "boolean") return knownSystemPrefersDark;
  if (chrome.storage && chrome.storage.session) {
    try {
      const res = await chrome.storage.session.get(SESSION_THEME_KEY);
      if (typeof res[SESSION_THEME_KEY] === "boolean") {
        knownSystemPrefersDark = res[SESSION_THEME_KEY];
        return knownSystemPrefersDark;
      }
    } catch (_) {}
  }
  return null;
}

async function setSystemPrefersDark(prefersDark) {
  if (typeof prefersDark !== "boolean") return;
  knownSystemPrefersDark = prefersDark;
  if (chrome.storage && chrome.storage.session) {
    try {
      await chrome.storage.session.set({ [SESSION_THEME_KEY]: prefersDark });
    } catch (_) {}
  }
}

async function getShortcutMap() {
  if (cachedShortcuts) return cachedShortcuts;
  const map = {};
  try {
    const cmds = await chrome.commands.getAll();
    for (const cmd of cmds) {
      if (cmd && cmd.name) map[cmd.name] = cmd.shortcut || "";
    }
  } catch (_) {}
  cachedShortcuts = map;
  return map;
}

async function getState(forceReload) {
  if (!forceReload && cachedState) return cachedState;
  const loaded = await NDS.loadSyncedState();
  cachedState = { config: loaded.config, prefs: loaded.prefs, scoped: loaded.scoped };
  await NDS.mirrorToLocalCache(cachedState.config, cachedState.prefs, cachedState.scoped);
  return cachedState;
}

async function saveState(config, prefs, scoped) {
  const saved = await NDS.saveSyncedState(config, prefs, scoped);
  cachedState = { config: saved.config, prefs: saved.prefs, scoped: saved.scoped };
  return cachedState;
}

// --- Schedule Alarm Management ---

async function syncScheduleAlarm(prefs) {
  if (!chrome.alarms) return;
  try {
    await chrome.alarms.clear(SCHEDULE_ALARM_NAME);
    if (prefs && prefs.schedule && prefs.schedule.enabled) {
      const when = NDS.getNextScheduleBoundaryMs(prefs.schedule);
      if (when) {
        chrome.alarms.create(SCHEDULE_ALARM_NAME, { when });
      }
    }
  } catch (_) {}
}

// --- Zero-Flash Pre-Paint CSS Registration ---

function syncPrepaintScripts(state) {
  if (!chrome.scripting || typeof chrome.scripting.registerContentScripts !== "function") {
    return Promise.resolve();
  }
  prepaintQueue = prepaintQueue
    .then(async () => {
      const systemPrefersDark = state.prefs.followSystemTheme ? await getSystemPrefersDark() : null;
      const specs = NDS.buildPrepaintScriptSpecs(state.config, state.prefs, state.scoped, {
        systemPrefersDark
      });

      try {
        const existing = await chrome.scripting.getRegisteredContentScripts({ ids: PREPAINT_SCRIPT_IDS });
        if (existing && existing.length > 0) {
          await chrome.scripting.unregisterContentScripts({ ids: existing.map((s) => s.id) });
        }
      } catch (_) {}

      if (specs.length > 0) {
        try {
          await chrome.scripting.registerContentScripts(specs);
        } catch (_) {
          // Ignore invalid pattern edge cases without disrupting normal content.js operation
        }
      }
    })
    .catch(() => {});
  return prepaintQueue;
}

// --- Tab Badge & Live Application ---

async function updateTabBadge(tab, state) {
  if (!tab || typeof tab.id !== "number") return;
  const tabId = tab.id;
  const url = tab.url || "";
  const cfg = state.config;
  const prefs = state.prefs;
  const scoped = state.scoped;

  if (NDS.isProtectedUrl(url)) {
    try {
      await chrome.action.setBadgeText({ tabId, text: "" });
      await chrome.action.setIcon({ tabId, path: ICON_OFF });
      await chrome.action.setTitle({ tabId, title: "Native Dark Selector — Protected browser page" });
    } catch (_) {}
    return;
  }

  const ctx = NDS.parseUrlContext(url);
  const host = ctx.host;
  const systemPrefersDark = prefs.followSystemTheme ? await getSystemPrefersDark() : null;
  const resolved = NDS.resolveEffectiveAction(cfg, url, { prefs, scoped, systemPrefersDark });
  const shortcuts = await getShortcutMap();
  const toggleSiteKey = shortcuts["toggle-site"];
  const toggleGlobalKey = shortcuts["toggle-global"];

  let badgeText = "";
  let badgeBg = "#2563eb";
  let activeIcon = true;
  let title = "Native Dark Selector";

  if (!cfg.enabled) {
    badgeText = "OFF";
    badgeBg = "#525866";
    activeIcon = false;
    title = toggleGlobalKey
      ? `Native Dark Selector — Paused globally (${toggleGlobalKey} to resume)`
      : "Native Dark Selector — Paused globally";
  } else if (resolved.pausedReason === "schedule") {
    badgeText = "SCH";
    badgeBg = "#64748b";
    activeIcon = false;
    title = `Native Dark Selector — Outside scheduled dark hours (${prefs.schedule.start}–${prefs.schedule.end})`;
  } else if (resolved.pausedReason === "system-light") {
    badgeText = "SYS";
    badgeBg = "#64748b";
    activeIcon = false;
    title = `Native Dark Selector — Paused (OS is in Light mode) on ${host}`;
  } else if (resolved.action === "force-dark") {
    badgeText = "F";
    badgeBg = "#7c3aed";
    activeIcon = true;
    title = `Native Dark Selector — Forced Native Dark on ${resolved.matchedHost || host}`;
  } else if (resolved.action === "native-dark") {
    badgeText = "ON";
    badgeBg = "#2563eb";
    activeIcon = true;
    title = toggleSiteKey
      ? `Native Dark Selector — Native Dark active on ${host} (${toggleSiteKey} to toggle)`
      : `Native Dark Selector — Native Dark active on ${host}`;
  } else {
    badgeText = "LT";
    badgeBg = "#d97706";
    activeIcon = false;
    title = toggleSiteKey
      ? `Native Dark Selector — Original Light on ${resolved.matchedHost || host} (${toggleSiteKey} to toggle)`
      : `Native Dark Selector — Original Light on ${resolved.matchedHost || host}`;
  }

  const finalBadge = prefs.showBadge ? badgeText : "";

  try {
    await chrome.action.setIcon({ tabId, path: activeIcon ? ICON_ON : ICON_OFF });
    await chrome.action.setBadgeText({ tabId, text: finalBadge });
    if (finalBadge) {
      await chrome.action.setBadgeBackgroundColor({ tabId, color: badgeBg });
      await chrome.action.setBadgeTextColor({ tabId, color: "#ffffff" });
    }
    await chrome.action.setTitle({ tabId, title });
  } catch (_) {}
}

async function injectContentScriptIntoTab(tabId) {
  await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    files: ["shared.js", "content.js"]
  });
}

async function applyToTab(tab, state, options) {
  await updateTabBadge(tab, state);
  if (!tab || typeof tab.id !== "number" || NDS.isProtectedUrl(tab.url || "")) return;
  const url = tab.url || "";
  const host = NDS.normalizeHost(url);
  if (!host) return;

  const sendLive = !options || options.sendMessage !== false;
  if (!sendLive) return;

  try {
    await chrome.tabs.sendMessage(tab.id, {
      type: "APPLY_CONFIG",
      config: state.config,
      prefs: state.prefs,
      scoped: state.scoped,
      topHostname: host,
      topUrl: url
    });
  } catch (_) {
    if (/^(https?|file):\/\//i.test(url)) {
      try {
        await injectContentScriptIntoTab(tab.id);
      } catch (_) {}
    }
  }
}

async function refreshAllTabs(state, options) {
  const tabs = await chrome.tabs.query({});
  await Promise.all(tabs.map((tab) => applyToTab(tab, state, options)));
}

async function syncAllSubsystems(state, options) {
  await Promise.all([
    syncScheduleAlarm(state.prefs),
    syncPrepaintScripts(state),
    refreshAllTabs(state, options)
  ]);
}

// --- Right-Click Context Menus ---

function rebuildContextMenus() {
  if (!chrome.contextMenus) return;
  chrome.contextMenus.removeAll(() => {
    void chrome.runtime.lastError;
    const patterns = ["http://*/*", "https://*/*", "file://*/*"];
    const contexts = ["page", "frame", "selection", "link", "image"];

    chrome.contextMenus.create({
      id: "nds-root",
      title: "Native Dark Selector",
      contexts,
      documentUrlPatterns: patterns
    });
    chrome.contextMenus.create({
      id: "nds-toggle-site",
      parentId: "nds-root",
      title: "Toggle Dark / Light for this site",
      contexts,
      documentUrlPatterns: patterns
    });
    chrome.contextMenus.create({
      id: "nds-force-site",
      parentId: "nds-root",
      title: "Force Native Dark (bypass opt-out)",
      contexts,
      documentUrlPatterns: patterns
    });
    chrome.contextMenus.create({
      id: "nds-light-site",
      parentId: "nds-root",
      title: "Keep Original Light on this site",
      contexts,
      documentUrlPatterns: patterns
    });
    chrome.contextMenus.create({
      id: "nds-auto-site",
      parentId: "nds-root",
      title: "Reset site to Auto",
      contexts,
      documentUrlPatterns: patterns
    });
    chrome.contextMenus.create({
      id: "nds-sep-1",
      parentId: "nds-root",
      type: "separator",
      contexts,
      documentUrlPatterns: patterns
    });
    chrome.contextMenus.create({
      id: "nds-open-assistant",
      parentId: "nds-root",
      title: "Open Dark Assistant (Voice & Chat)",
      contexts,
      documentUrlPatterns: patterns
    });
    chrome.contextMenus.create({
      id: "nds-toggle-global",
      parentId: "nds-root",
      title: "Pause / Resume Globally",
      contexts,
      documentUrlPatterns: patterns
    });
  });
}

async function openAssistantSidePanel(tab) {
  if (chrome.sidePanel && typeof chrome.sidePanel.open === "function" && tab && typeof tab.windowId === "number") {
    try {
      await chrome.sidePanel.open({ windowId: tab.windowId });
      return true;
    } catch (_) {}
  }
  await chrome.tabs.create({ url: chrome.runtime.getURL("assistant.html") });
  return true;
}

// --- Lifecycle & Event Listeners ---

chrome.runtime.onInstalled.addListener(async () => {
  cachedShortcuts = null;
  rebuildContextMenus();
  const state = await getState(true);
  await syncAllSubsystems(state);
});

chrome.runtime.onStartup.addListener(async () => {
  cachedShortcuts = null;
  rebuildContextMenus();
  const state = await getState(true);
  await syncAllSubsystems(state);
});

chrome.storage.onChanged.addListener(async (changes, areaName) => {
  if (areaName !== "sync" || !NDS.isSyncChangeRelevant(changes)) return;
  const state = await getState(true);
  await syncAllSubsystems(state);
});

if (chrome.alarms && chrome.alarms.onAlarm) {
  chrome.alarms.onAlarm.addListener(async (alarm) => {
    if (!alarm || alarm.name !== SCHEDULE_ALARM_NAME) return;
    const state = await getState(false);
    await syncAllSubsystems(state);
  });
}

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    const [tab, state] = await Promise.all([chrome.tabs.get(tabId), getState(false)]);
    await updateTabBadge(tab, state);
  } catch (_) {}
});

chrome.tabs.onUpdated.addListener(async (_tabId, changeInfo, tab) => {
  if (changeInfo.status === "loading" || changeInfo.url) {
    const state = await getState(false);
    await updateTabBadge(tab, state);
    // On SPA client-side URL changes, re-apply live if scoped rules exist for this host
    if (changeInfo.url && !NDS.isProtectedUrl(changeInfo.url)) {
      const host = NDS.normalizeHost(changeInfo.url);
      if (host && Object.keys(state.scoped.scopedRules).length > 0) {
        const hasHostScoped = Object.keys(state.scoped.scopedRules).some((k) => {
          const p = NDS.normalizeScopeKey(k);
          return p && (p.host === host || NDS.isWwwAlias(p.host, host));
        });
        if (hasHostScoped) {
          await applyToTab(tab, state, { sendMessage: true });
        }
      }
    }
  }
});

async function handleSiteAction(tab, transformFn) {
  if (!tab || NDS.isProtectedUrl(tab.url || "")) return;
  const host = NDS.normalizeHost(tab.url || "");
  if (!host) return;
  const state = await getState(false);
  const nextConfig = transformFn(state.config, host);
  await saveState(nextConfig, state.prefs, state.scoped);
}

chrome.commands.onCommand.addListener(async (command) => {
  cachedShortcuts = null;
  const state = await getState(false);

  if (command === "toggle-global") {
    await saveState({ ...state.config, enabled: !state.config.enabled }, state.prefs, state.scoped);
    return;
  }

  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (command === "open-assistant") {
    await openAssistantSidePanel(tab);
    return;
  }
  if (command === "toggle-site") {
    await handleSiteAction(tab, (cfg, host) => NDS.computeToggledRule(cfg, host));
  } else if (command === "force-site") {
    await handleSiteAction(tab, (cfg, host) => NDS.computeForcedRule(cfg, host));
  }
});

if (chrome.contextMenus && chrome.contextMenus.onClicked) {
  chrome.contextMenus.onClicked.addListener(async (info, tab) => {
    if (info.menuItemId === "nds-open-assistant") {
      await openAssistantSidePanel(tab);
      return;
    }
    const state = await getState(false);
    if (info.menuItemId === "nds-toggle-global") {
      await saveState({ ...state.config, enabled: !state.config.enabled }, state.prefs, state.scoped);
      return;
    }
    if (info.menuItemId === "nds-toggle-site") {
      await handleSiteAction(tab, (cfg, host) => NDS.computeToggledRule(cfg, host));
    } else if (info.menuItemId === "nds-force-site") {
      await handleSiteAction(tab, (cfg, host) => NDS.setSiteRule(cfg, host, "force"));
    } else if (info.menuItemId === "nds-light-site") {
      await handleSiteAction(tab, (cfg, host) => NDS.setSiteRule(cfg, host, "light"));
    } else if (info.menuItemId === "nds-auto-site") {
      await handleSiteAction(tab, (cfg, host) => NDS.setSiteRule(cfg, host, "auto"));
    }
  });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "GET_TOP_HOST") {
    getState(false).then((state) => {
      const topUrl = sender && sender.tab ? sender.tab.url : "";
      sendResponse({
        hostname: NDS.normalizeHost(topUrl),
        url: topUrl,
        config: state.config,
        prefs: state.prefs,
        scoped: state.scoped
      });
    });
    return true;
  }

  if (msg.type === "SYSTEM_THEME_CHANGED" && typeof msg.prefersDark === "boolean") {
    (async () => {
      const prev = await getSystemPrefersDark();
      await setSystemPrefersDark(msg.prefersDark);
      if (prev !== msg.prefersDark) {
        const state = await getState(false);
        if (state.prefs.followSystemTheme) {
          await Promise.all([
            syncPrepaintScripts(state),
            refreshAllTabs(state, { sendMessage: false })
          ]);
        }
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === "REINJECT_TAB" && typeof msg.tabId === "number") {
    injectContentScriptIntoTab(msg.tabId)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err && err.message ? err.message : "Failed to inject" }));
    return true;
  }

  if (msg.type === "OPEN_ASSISTANT") {
    chrome.tabs
      .query({ active: true, lastFocusedWindow: true })
      .then(([tab]) => openAssistantSidePanel(tab))
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg.type === "OPEN_CHROME_URL" && typeof msg.url === "string" && msg.url.startsWith("chrome://")) {
    chrome.tabs.create({ url: msg.url }).then(() => sendResponse({ ok: true }));
    return true;
  }
});
