/* Native Dark Selector — Manifest V3 Service Worker.
 * Manages chrome.storage.sync state, instant live updates across all open tabs
 * (including already-open tabs via fallback scripting injection),
 * toolbar icon/badge updates, and Alt+Shift+N / Alt+Shift+M keyboard shortcuts.
 */
importScripts("shared.js");

const NDS = globalThis.NDS;

async function loadConfig() {
  const res = await chrome.storage.sync.get(NDS.STORAGE_KEY);
  return NDS.sanitizeConfig(res && res[NDS.STORAGE_KEY]);
}

async function saveConfig(cfg) {
  const clean = NDS.sanitizeConfig(cfg);
  await chrome.storage.sync.set({ [NDS.STORAGE_KEY]: clean });
  return clean;
}

async function updateTabBadge(tab, cfg) {
  if (!tab || typeof tab.id !== "number") return;
  const tabId = tab.id;
  const url = tab.url || "";

  if (NDS.isProtectedUrl(url)) {
    try {
      await chrome.action.setBadgeText({ tabId, text: "" });
      await chrome.action.setIcon({
        tabId,
        path: {
          16: "icons/icon-off-16.png",
          32: "icons/icon-off-32.png",
          48: "icons/icon-off-48.png",
          128: "icons/icon-off-128.png"
        }
      });
      await chrome.action.setTitle({ tabId, title: "Native Dark Selector — Protected Chrome page" });
    } catch (_) {}
    return;
  }

  const host = NDS.normalizeHost(url);
  const resolved = NDS.resolveEffectiveAction(cfg, host);

  let badgeText = "";
  let badgeBg = "#2563eb";
  let activeIcon = true;
  let title = "Native Dark Selector";

  if (!cfg.enabled) {
    badgeText = "OFF";
    badgeBg = "#525866";
    activeIcon = false;
    title = "Native Dark Selector — Paused globally (Alt+Shift+M to resume)";
  } else if (resolved.action === "force-dark") {
    badgeText = "F";
    badgeBg = "#7c3aed";
    activeIcon = true;
    title = `Native Dark Selector — Forced Native Dark on ${host}`;
  } else if (resolved.action === "native-dark") {
    badgeText = "ON";
    badgeBg = "#2563eb";
    activeIcon = true;
    title = `Native Dark Selector — Native Dark active on ${host}`;
  } else {
    badgeText = "LT";
    badgeBg = "#d97706";
    activeIcon = false;
    title = `Native Dark Selector — Original Light on ${host}`;
  }

  try {
    await chrome.action.setIcon({
      tabId,
      path: activeIcon
        ? {
            16: "icons/icon-16.png",
            32: "icons/icon-32.png",
            48: "icons/icon-48.png",
            128: "icons/icon-128.png"
          }
        : {
            16: "icons/icon-off-16.png",
            32: "icons/icon-off-32.png",
            48: "icons/icon-off-48.png",
            128: "icons/icon-off-128.png"
          }
    });
    await chrome.action.setBadgeText({ tabId, text: badgeText });
    await chrome.action.setBadgeBackgroundColor({ tabId, color: badgeBg });
    await chrome.action.setBadgeTextColor({ tabId, color: "#ffffff" });
    await chrome.action.setTitle({ tabId, title });
  } catch (_) {
    // Tab may have closed mid-update
  }
}

async function applyToTab(tab, cfg) {
  await updateTabBadge(tab, cfg);
  if (!tab || typeof tab.id !== "number" || NDS.isProtectedUrl(tab.url || "")) return;
  const host = NDS.normalizeHost(tab.url || "");
  if (!host) return;

  try {
    await chrome.tabs.sendMessage(tab.id, {
      type: "APPLY_CONFIG",
      config: cfg,
      topHostname: host
    });
  } catch (_) {
    // Tab was already open before extension load; inject content script live so no reload is needed
    if (/^https?:\/\//i.test(tab.url || "")) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id, allFrames: true },
          files: ["shared.js", "content.js"]
        });
      } catch (_) {
        // Ignore discarded or restricted tabs
      }
    }
  }
}

async function broadcastAndRefreshAllTabs(cfg) {
  const tabs = await chrome.tabs.query({});
  await Promise.all(tabs.map((tab) => applyToTab(tab, cfg)));
}

chrome.runtime.onInstalled.addListener(async () => {
  const cfg = await loadConfig();
  await saveConfig(cfg);
  await broadcastAndRefreshAllTabs(cfg);
});

chrome.runtime.onStartup.addListener(async () => {
  const cfg = await loadConfig();
  await broadcastAndRefreshAllTabs(cfg);
});

chrome.storage.onChanged.addListener(async (changes, areaName) => {
  if (areaName !== "sync" || !changes[NDS.STORAGE_KEY]) return;
  const cfg = NDS.sanitizeConfig(changes[NDS.STORAGE_KEY].newValue);
  await broadcastAndRefreshAllTabs(cfg);
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    const [tab, cfg] = await Promise.all([chrome.tabs.get(tabId), loadConfig()]);
    await updateTabBadge(tab, cfg);
  } catch (_) {}
});

chrome.tabs.onUpdated.addListener(async (_tabId, changeInfo, tab) => {
  if (changeInfo.status === "loading" || changeInfo.url) {
    const cfg = await loadConfig();
    await updateTabBadge(tab, cfg);
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  const cfg = await loadConfig();
  if (command === "toggle-global") {
    const next = { ...cfg, enabled: !cfg.enabled };
    await saveConfig(next);
    return;
  }

  if (command === "toggle-site") {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab || NDS.isProtectedUrl(tab.url || "")) return;
    const host = NDS.normalizeHost(tab.url || "");
    if (!host) return;
    const next = NDS.computeToggledRule(cfg, host);
    await saveConfig(next);
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "GET_TOP_HOST") {
    loadConfig().then((cfg) => {
      const topUrl = sender && sender.tab ? sender.tab.url : "";
      sendResponse({
        hostname: NDS.normalizeHost(topUrl),
        config: cfg
      });
    });
    return true;
  }

  if (msg.type === "OPEN_CHROME_URL" && typeof msg.url === "string" && msg.url.startsWith("chrome://")) {
    chrome.tabs.create({ url: msg.url }).then(() => sendResponse({ ok: true }));
    return true;
  }
});
