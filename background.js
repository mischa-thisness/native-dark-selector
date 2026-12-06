/* Native Dark Selector — Manifest V3 Service Worker.
 * Manages chrome.storage.sync state, instant live updates across all open tabs
 * (including already-open tabs via fallback scripting injection),
 * toolbar icon/badge updates, Alt+Shift+N / Alt+Shift+M keyboard shortcuts,
 * and optional bidirectional Chrome Native Messaging bridge for local AI/MCP control.
 */
importScripts("shared.js");

const NDS = globalThis.NDS;
const NATIVE_HOST_NAME = "com.native_dark_selector.host";
// The bridge is opt-in: nativeMessaging is an optional permission that the popup's MCP chip
// requests. Without it the worker never launches the native host.
const BRIDGE_PERMISSION = { permissions: ["nativeMessaging"] };
// Version of the extension <-> host frames (mcp/PROTOCOL.md), sent in hello and checked against
// hello_ack. Bump it together with NATIVE_PROTOCOL_VERSION in mcp/native_host.py.
const NATIVE_PROTOCOL_VERSION = 1;

let nativePort = null;
// "disabled" (nativeMessaging not granted) | "connecting" (port open, no hello_ack yet) |
// "connected" | "not_installed" | "disconnected" (a retry is scheduled) |
// "error" (the host kept exiting at startup; retried only on an MCP click or browser start) |
// "incompatible" (the host speaks another protocol version; not retried until a forced retry)
let bridgeStatus = "disconnected";
// Only what the host reported in hello_ack: null until then, and null when the host could
// not bind its HTTP port (it then runs sync only).
let bridgeServerUrl = null;
let bridgeHttpListening = null;
let bridgeLastError = null;
let bridgeConfigErrors = [];
let bridgeHostVersion = null; // hostVersion and protocol from the last hello_ack
let bridgeHostProtocol = null;
const bridgeStatusWaiters = [];
let reconnectTimer = null;
let reconnectAttempt = 0;
// Retry delays after a failed connection. They only grow while the host fails soon after it
// is started; a connection that stayed up for BRIDGE_STABLE_MS starts over at the first delay.
// BRIDGE_MAX_FAST_FAILURES stops the retries after the last of these delays.
const BRIDGE_RECONNECT_DELAYS_MS = [2000, 5000, 15000, 60000];
const BRIDGE_STABLE_MS = 10000;
// After this many connections in a row that failed at startup, stop retrying (status "error").
const BRIDGE_MAX_FAST_FAILURES = 5;
// chrome.storage.session key that keeps the "error" stop across service-worker restarts, so a
// worker woken by a tab event does not start another round of launches. Cleared on browser
// restart, on an MCP click and when the permission is granted again.
const BRIDGE_HALT_KEY = "nds_bridge_halt";
let bridgeConnectedAt = 0; // Date.now() of the current port's hello_ack, 0 before it
// Active-tab pushes are debounced and skipped when the host already has the same snapshot.
const ACTIVE_TAB_PUSH_DELAY_MS = 250;
let activeTabPushTimer = null;
let lastActiveTabKey = null; // JSON of the last snapshot posted on the current port

/* Random id for this browser profile, kept in chrome.storage.local (never synced). The native
 * host keeps each profile's state in its own directory, so two profiles or browsers running the
 * extension never read or overwrite each other's rules. */
const PROFILE_ID_KEY = "nds_profile_id";
const PROFILE_ID_RE = /^[a-z0-9][a-z0-9-]{7,63}$/;
let profileIdPromise = null;

function getProfileId() {
  if (!profileIdPromise) {
    profileIdPromise = (async () => {
      try {
        const res = await chrome.storage.local.get(PROFILE_ID_KEY);
        const existing = res && res[PROFILE_ID_KEY];
        if (typeof existing === "string" && PROFILE_ID_RE.test(existing)) return existing;
        const id = crypto.randomUUID();
        await chrome.storage.local.set({ [PROFILE_ID_KEY]: id });
        return id;
      } catch (err) {
        NDS.logDebug("profile id", err);
        profileIdPromise = null; // try again on the next hello
        return null;
      }
    })();
  }
  return profileIdPromise;
}

/* Config storage (layout in shared.js: a meta item plus hashed rule shards). Writes are staged
 * in memory and written once per CONFIG_WRITE_DELAY_MS, so a burst of edits (parallel agent
 * calls, quick popup clicks, a looping agent) costs one storage write of only the items that
 * changed, well inside Chrome's limit of 120 sync writes a minute. */
const CONFIG_WRITE_DELAY_MS = 300;
let lastStoredConfig = null; // config as this worker last read it from storage or wrote it
let pendingConfig = null; // newest staged config whose write has not finished yet
let pendingBatch = null; // the batch waiting for its timer: { base, promise, resolve, reject }
let configWriteChain = Promise.resolve(); // batch writes, one at a time

async function loadStoredConfig() {
  lastStoredConfig = NDS.configFromStorage(await chrome.storage.sync.get(NDS.CONFIG_STORAGE_KEYS));
  return lastStoredConfig;
}

/* The current config: the newest staged change if a write is pending, else storage. */
async function loadConfig() {
  return pendingConfig || loadStoredConfig();
}

/* An Error carrying a machine-readable code for native command results. */
function configWriteError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function errorMessage(err) {
  return String(err && err.message ? err.message : err || "unknown error");
}

/* Stages cfg as the new config and returns { config, written }. Throws "rule_limit" at once
 * (nothing staged) when the rule set is over NDS.MAX_RULES / NDS.MAX_RULES_BYTES. `written`
 * resolves once the batch holding this change is in storage, or rejects with
 * "storage_write_failed" and a readable message when Chrome refuses it (quota, write rate). */
function stageConfig(cfg) {
  const clean = NDS.sanitizeConfig(cfg);
  const limit = NDS.ruleLimitError(clean);
  if (limit) throw configWriteError("rule_limit", limit);
  if (!pendingBatch) {
    const batch = { base: pendingConfig || lastStoredConfig || NDS.sanitizeConfig(null) };
    batch.promise = new Promise((resolve, reject) => {
      batch.resolve = resolve;
      batch.reject = reject;
    });
    batch.promise.catch(() => {}); // the callers await it; a batch nobody awaits stays quiet
    setTimeout(() => flushConfigBatch(batch), CONFIG_WRITE_DELAY_MS);
    pendingBatch = batch;
  }
  pendingConfig = clean;
  cachedConfig = clean;
  return { config: clean, written: pendingBatch.promise };
}

function flushConfigBatch(batch) {
  if (pendingBatch === batch) pendingBatch = null;
  const target = pendingConfig;
  configWriteChain = configWriteChain.then(() => writeConfigBatch(batch, target));
  return configWriteChain;
}

/* Writes one batch: the change from batch.base to target is applied to what storage holds now
 * (so a rule synced from another device meanwhile is kept), and only changed items are set. */
async function writeConfigBatch(batch, target) {
  try {
    const items = await chrome.storage.sync.get(NDS.CONFIG_STORAGE_KEYS);
    const merged = NDS.rebaseConfigChange(NDS.configFromStorage(items), batch.base, target);
    const limit = NDS.ruleLimitError(merged);
    if (limit) throw configWriteError("rule_limit", limit);
    const plan = NDS.planConfigWrite(items, merged);
    if (Object.keys(plan.set).length) {
      try {
        await chrome.storage.sync.set(plan.set);
      } catch (err) {
        throw configWriteError(
          "storage_write_failed",
          NDS.describeStorageError(err, Object.keys(merged.rules).length)
        );
      }
    }
    if (plan.remove.length) {
      // The legacy single item, once the v2 items hold its config; failing to drop it is harmless.
      await chrome.storage.sync.remove(plan.remove).catch((err) => NDS.logDebug("remove legacy config", err));
    }
    lastStoredConfig = merged;
    if (pendingConfig === target) {
      pendingConfig = null;
      cachedConfig = merged;
    }
    batch.resolve(merged);
  } catch (err) {
    // A newer batch (if any) carries only its own change and is written on its own.
    if (pendingConfig === target) {
      pendingConfig = null;
      cachedConfig = null;
    }
    batch.reject(err && err.code ? err : configWriteError("storage_write_failed", NDS.describeStorageError(err)));
  }
}

/* Runs task(save) in the config queue. save(cfg) stages cfg (see stageConfig) and returns the
 * sanitized config. Resolves with the task's result once its staged write is in storage, so
 * callers answer only after the change is saved; rejects when that write fails. The queue is
 * released as soon as the task returns, so the next task joins the same pending write. */
async function runConfigTask(task) {
  let written = null;
  const save = (cfg) => {
    const staged = stageConfig(cfg);
    written = staged.written;
    return staged.config;
  };
  const result = await enqueueConfigTask(() => task(save));
  if (written) await written;
  return result;
}

/* An extension version up to 1.1 on another synced device wrote the legacy single item. Apply
 * just its edit (oldValue -> newValue) to the current config; writing it in the v2 layout also
 * removes the legacy item again. */
function adoptLegacyWrite(change) {
  const before = NDS.sanitizeConfig(change.oldValue);
  const after = NDS.sanitizeConfig(change.newValue);
  return runConfigTask(async (save) => save(NDS.rebaseConfigChange(await loadConfig(), before, after))).catch(
    (err) => NDS.logDebug("adopt legacy config write", err)
  );
}

/* A config change from a keyboard shortcut failed: nobody is waiting for a reply, so mark the
 * active tab's badge with "!" and put the reason in its tooltip until the next badge update. */
async function reportShortcutFailure(err) {
  NDS.logDebug("shortcut save", err);
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab || typeof tab.id !== "number") return;
    tabBadgeKeys.delete(tab.id);
    await Promise.all([
      chrome.action.setBadgeText({ tabId: tab.id, text: "!" }),
      chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: "#dc2626" }),
      chrome.action.setTitle({ tabId: tab.id, title: `Native Dark Selector — Could not save: ${errorMessage(err)}` })
    ]);
  } catch (badgeErr) {
    NDS.logDebug("reportShortcutFailure", badgeErr);
  }
}

/* Sanitized config for tab events (badges, active-tab pushes), kept current by stageConfig and
 * storage.onChanged so a tab switch or navigation does not read chrome.storage.sync each time.
 * Config writes still read storage itself (loadConfig). */
let cachedConfig = null;

async function getCachedConfig() {
  if (!cachedConfig) cachedConfig = await loadConfig();
  return cachedConfig;
}

/* Native commands, keyboard shortcuts and popup edits all change the config through this queue
 * (via runConfigTask), one task at a time. Each task reads the config, changes it and stages it;
 * two of them interleaving at an await would otherwise both start from the same old config, and
 * the second would drop the first one's change. A failed task does not block the ones after it. */
let configQueue = Promise.resolve();

function enqueueConfigTask(task) {
  const run = configQueue.then(() => task());
  configQueue = run.catch(() => {});
  return run;
}

/* Applies a popup edit to the current config: { enabled, mode, rules: { host: rule | "auto" } },
 * or { replace: config } for an import. Unknown fields are ignored. */
function applyConfigPatch(cfg, patch) {
  const p = patch && typeof patch === "object" ? patch : {};
  if (p.replace && typeof p.replace === "object") return NDS.sanitizeConfig(p.replace);
  const next = { ...cfg, rules: { ...cfg.rules } };
  if (typeof p.enabled === "boolean") next.enabled = p.enabled;
  if (p.mode === "blocklist" || p.mode === "allowlist") next.mode = p.mode;
  if (p.rules && typeof p.rules === "object" && !Array.isArray(p.rules)) {
    for (const [key, value] of Object.entries(p.rules)) {
      const host = NDS.normalizeHost(key);
      const rule = String(value || "").toLowerCase();
      if (!host) continue;
      if (rule === "auto") {
        delete next.rules[host];
      } else if (rule === "light" || rule === "dark" || rule === "force") {
        next.rules[host] = rule;
      }
    }
  }
  return next;
}

/* Active-tab snapshot for the optional native bridge.
 * Privacy: only the normalized hostname and the rule state derived from the user's own
 * config leave the browser. The tab's URL (path, query, fragment), title and id are never
 * sent, and an incognito tab yields no snapshot at all. */
async function getActiveTabSnapshot(cfg) {
  try {
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const tab = tabs && tabs[0];
    if (!tab || tab.incognito) return null;
    const url = tab.url || "";
    const isProtected = NDS.isProtectedUrl(url);
    const host = isProtected ? null : NDS.normalizeHost(url);
    const resolved = host ? NDS.resolveEffectiveAction(cfg, host) : null;
    return {
      hostname: host,
      protected: isProtected,
      exact_rule: host && cfg.rules[host] ? cfg.rules[host] : "auto",
      matched_rule: resolved ? resolved.rule : null,
      matched_host: resolved ? resolved.matchedHost : null,
      effective_action: isProtected ? "protected" : (resolved ? resolved.action : "native-dark"),
      effective_dark: isProtected ? false : Boolean(resolved && resolved.effectiveDark)
    };
  } catch (err) {
    NDS.logDebug("getActiveTabSnapshot", err);
    return null;
  }
}

// At most this many tab reloads are started at once, so a large session is not hit by one burst.
const RELOAD_CONCURRENCY = 4;

function tabHostMatches(tabHost, targetHosts) {
  const cleanTab = tabHost.startsWith("www.") ? tabHost.slice(4) : tabHost;
  for (const th of targetHosts) {
    const cleanTarget = th.startsWith("www.") ? th.slice(4) : th;
    if (tabHost === th || cleanTab === cleanTarget || cleanTab.endsWith("." + cleanTarget)) {
      return true;
    }
  }
  return false;
}

/* Hosts whose rule differs between two rule maps (added, changed or removed). */
function changedRuleHosts(beforeRules, afterRules) {
  const before = beforeRules && typeof beforeRules === "object" ? beforeRules : {};
  const after = afterRules && typeof afterRules === "object" ? afterRules : {};
  const hosts = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...hosts].filter((h) => before[h] !== after[h]);
}

/* Reload open tabs whose hostname matches (exactly, via www. or as a subdomain of) one of
 * `hosts`. An empty or missing list reloads nothing: there is deliberately no "all tabs"
 * shortcut. Discarded tabs are skipped (they load with the new rules when reopened), the
 * active tabs go first, and at most RELOAD_CONCURRENCY reloads run at a time. */
async function reloadMatchingTabs(hosts) {
  const targetHosts = Array.isArray(hosts)
    ? [...new Set(hosts.map((h) => NDS.normalizeHost(h)).filter(Boolean))]
    : [];
  if (targetHosts.length === 0) return 0;
  const tabs = await chrome.tabs.query({});
  const queue = tabs.filter((tab) => {
    if (!tab || typeof tab.id !== "number" || tab.discarded) return false;
    const url = tab.url || "";
    if (NDS.isProtectedUrl(url)) return false;
    const tabHost = NDS.normalizeHost(url);
    return Boolean(tabHost) && tabHostMatches(tabHost, targetHosts);
  });
  queue.sort((a, b) => Number(Boolean(b.active)) - Number(Boolean(a.active)));
  let count = 0;
  let next = 0;
  async function worker() {
    while (next < queue.length) {
      const tab = queue[next];
      next += 1;
      try {
        await chrome.tabs.reload(tab.id);
        count += 1;
      } catch (err) {
        NDS.logDebug("reloadMatchingTabs", err);
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(RELOAD_CONCURRENCY, queue.length) }, () => worker())
  );
  return count;
}

/* The toolbar draws the action icon at 16 DIP, so only the 16 and 32 px bitmaps are used. */
const ICON_PATHS = {
  on: { 16: "icons/icon-16.png", 32: "icons/icon-32.png" },
  off: { 16: "icons/icon-off-16.png", 32: "icons/icon-off-32.png" }
};
// "on" / "off" -> Promise of { size: ImageData }, or null where decoding is unavailable.
const iconImageCache = new Map();

/* setIcon({ path }) fetches and decodes the PNGs on every call. Decode each set once per
 * service-worker lifetime and pass ImageData instead; fall back to paths if that fails. */
function loadIconImageData(kind) {
  if (!iconImageCache.has(kind)) {
    const decoded = (async () => {
      if (
        typeof fetch !== "function" ||
        typeof createImageBitmap !== "function" ||
        typeof OffscreenCanvas !== "function"
      ) {
        return null;
      }
      const out = {};
      for (const [sizeKey, iconPath] of Object.entries(ICON_PATHS[kind])) {
        const size = Number(sizeKey);
        const blob = await (await fetch(chrome.runtime.getURL(iconPath))).blob();
        const bitmap = await createImageBitmap(blob);
        const ctx = new OffscreenCanvas(size, size).getContext("2d");
        ctx.drawImage(bitmap, 0, 0, size, size);
        if (typeof bitmap.close === "function") bitmap.close();
        out[sizeKey] = ctx.getImageData(0, 0, size, size);
      }
      return out;
    })().catch((err) => {
      NDS.logDebug("icon decode", err);
      return null;
    });
    iconImageCache.set(kind, decoded);
  }
  return iconImageCache.get(kind);
}

async function iconDetails(tabId, kind) {
  const imageData = await loadIconImageData(kind);
  return imageData ? { tabId, imageData } : { tabId, path: ICON_PATHS[kind] };
}

// tabId -> key of the badge state last applied to that tab; unchanged states are skipped.
const tabBadgeKeys = new Map();

/* force: re-apply even if the key is unchanged (a new page load resets per-tab action state). */
async function updateTabBadge(tab, cfg, force) {
  if (!tab || typeof tab.id !== "number") return;
  const tabId = tab.id;
  const url = tab.url || "";
  const state = badgeStateFor(url, cfg);
  const key = JSON.stringify(state);
  if (!force && tabBadgeKeys.get(tabId) === key) return;
  tabBadgeKeys.set(tabId, key);

  try {
    const calls = [
      iconDetails(tabId, state.icon).then((details) => chrome.action.setIcon(details)),
      chrome.action.setBadgeText({ tabId, text: state.text }),
      chrome.action.setTitle({ tabId, title: state.title })
    ];
    if (state.bg) {
      calls.push(
        chrome.action.setBadgeBackgroundColor({ tabId, color: state.bg }),
        chrome.action.setBadgeTextColor({ tabId, color: "#ffffff" })
      );
    }
    await Promise.all(calls);
  } catch (err) {
    // Tab may have closed mid-update; forget the key so the next update tries again.
    if (tabBadgeKeys.get(tabId) === key) tabBadgeKeys.delete(tabId);
    NDS.logDebug("updateTabBadge", err);
  }
}

/* Icon set, badge text and colour, and title for a tab URL under cfg. */
function badgeStateFor(url, cfg) {
  if (NDS.isProtectedUrl(url)) {
    return { icon: "off", text: "", bg: null, title: "Native Dark Selector — Protected Chrome page" };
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

  return { icon: activeIcon ? "on" : "off", text: badgeText, bg: badgeBg, title };
}

/* chrome.tabs.sendMessage rejects with "Could not establish connection. Receiving end does not
 * exist." when no frame of the tab has a listener, i.e. no content script is loaded. */
function isNoReceiverError(err) {
  const message = err && typeof err.message === "string" ? err.message : String(err || "");
  return /receiving end does not exist|could not establish connection/i.test(message);
}

async function applyToTab(tab, cfg) {
  await updateTabBadge(tab, cfg);
  if (!tab || typeof tab.id !== "number" || NDS.isProtectedUrl(tab.url || "")) return;
  const host = NDS.normalizeHost(tab.url || "");
  if (!host) return;

  try {
    // Every frame of the tab follows the top-level site's rule, so send only that resolved
    // action (not the full rule set) to all frames.
    await chrome.tabs.sendMessage(tab.id, {
      type: "APPLY_CONFIG",
      action: NDS.resolveEffectiveAction(cfg, host).action,
      topHostname: host
    });
  } catch (err) {
    // Tab was already open before extension load; inject content script live so no reload is needed.
    // Only when no content script answered at all: any other failure (a frame navigating away,
    // a port closed mid-load) means a copy is or soon will be running, and a second injection
    // would only stack another instance on top of it.
    NDS.logDebug("applyToTab sendMessage", err);
    if (/^https?:\/\//i.test(tab.url || "") && isNoReceiverError(err)) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id, allFrames: true },
          files: ["shared.js", "content.js"]
        });
      } catch (injectErr) {
        // Ignore discarded or restricted tabs
        NDS.logDebug("applyToTab executeScript", injectErr);
      }
    }
  }
}

/* Only after install or update: tabs that were open before the extension loaded have no
 * content script yet, so each one gets the resolved action (or a live injection). Ordinary
 * config changes need no broadcast, because every content script applies them itself from
 * storage.onChanged. */
async function broadcastAndRefreshAllTabs(cfg) {
  const tabs = await chrome.tabs.query({});
  await Promise.all(tabs.map((tab) => applyToTab(tab, cfg)));
}

/* Registered content-script CSS for explicit Light and Force rules (NDS.compileStaticStyleScripts).
 * Chrome applies it to matching top-level pages before first paint, without waiting for
 * content.js to read chrome.storage.sync, so a Light page no longer flashes dark first. The
 * registrations persist across browser sessions and are rebuilt on install/update, at startup
 * and on every config change; content.js still handles metas, smart-opt-out, frames and live
 * changes on pages that are already open. Syncs run one at a time, newest config last. */
let staticStyleQueue = Promise.resolve();
let staticStyleKey = null; // JSON of the entries last registered by this worker

function syncStaticStyles(cfg) {
  const run = staticStyleQueue.then(() => registerStaticStyles(cfg));
  staticStyleQueue = run.catch((err) => NDS.logDebug("syncStaticStyles", err));
  return staticStyleQueue;
}

async function registerStaticStyles(cfg) {
  const scripting = chrome.scripting;
  if (!scripting || typeof scripting.registerContentScripts !== "function") return;
  const entries = NDS.compileStaticStyleScripts(cfg);
  const key = JSON.stringify(entries);
  if (key === staticStyleKey) return;
  const scripts = entries.map((entry, i) => ({
    id: `${NDS.STATIC_STYLE_ID_PREFIX}${i}`,
    css: [entry.css],
    matches: entry.matches,
    ...(entry.excludeMatches.length ? { excludeMatches: entry.excludeMatches } : {}),
    runAt: "document_start",
    allFrames: false,
    persistAcrossSessions: true
  }));
  const registered = (await scripting.getRegisteredContentScripts()).filter((s) =>
    s.id.startsWith(NDS.STATIC_STYLE_ID_PREFIX)
  );
  // A fresh worker (browser start, wake-up) usually finds the persisted set already right;
  // leave it in place rather than open a gap while session restore loads tabs.
  const comparable = (list) =>
    JSON.stringify(
      list.map((s) => [s.id, s.css || [], s.matches || [], s.excludeMatches || []]).sort()
    );
  if (comparable(registered) === comparable(scripts)) {
    staticStyleKey = key;
    return;
  }
  staticStyleKey = null;
  if (registered.length) await scripting.unregisterContentScripts({ ids: registered.map((s) => s.id) });
  if (scripts.length) {
    try {
      await scripting.registerContentScripts(scripts);
    } catch (err) {
      // One pattern Chrome refuses fails the whole batch; register the others one by one.
      NDS.logDebug("registerContentScripts", err);
      for (const script of scripts) {
        try {
          await scripting.registerContentScripts([script]);
        } catch (oneErr) {
          NDS.logDebug(`registerContentScripts ${script.matches.join(" ")}`, oneErr);
        }
      }
    }
  }
  staticStyleKey = key;
}

/* Re-badges the active tab of each window. A background tab is re-badged by onActivated when
 * it gains focus, so a config change costs one badge update per window, not one per tab. */
async function refreshActiveTabBadges(cfg) {
  try {
    const tabs = await chrome.tabs.query({ active: true });
    await Promise.all(tabs.map((tab) => updateTabBadge(tab, cfg)));
  } catch (err) {
    NDS.logDebug("refreshActiveTabBadges", err);
  }
}

/* ---------------------------------------------------------------------------
 * Optional Chrome Native Messaging Bridge (AI/MCP live control)
 * Safely disabled if the native host is not installed; never breaks unpacked load.
 * ------------------------------------------------------------------------- */

function postToNative(payload) {
  if (!nativePort) return false;
  try {
    nativePort.postMessage(payload);
    const carrier = payload && payload.type === "command_result" ? payload.result : payload;
    if (carrier && Object.prototype.hasOwnProperty.call(carrier, "activeTab")) {
      lastActiveTabKey = JSON.stringify(carrier.activeTab);
    }
    return true;
  } catch (err) {
    NDS.logDebug("postToNative", err);
    return false;
  }
}

async function pushStateSync(cfg, reason) {
  if (!nativePort || bridgeStatus !== "connected") return;
  const activeTab = await getActiveTabSnapshot(cfg);
  postToNative({
    type: "state_sync",
    reason: reason || "storage_change",
    config: cfg,
    activeTab,
    extensionVersion: chrome.runtime.getManifest().version,
    updatedAt: new Date().toISOString()
  });
}

/* Tab switches and SPA route changes (pushState) fire in bursts. Send at most one
 * active_tab_update per quiet period, and none when hostname and rule state are unchanged. */
function pushActiveTabUpdate() {
  if (!nativePort || bridgeStatus !== "connected") return;
  if (activeTabPushTimer) clearTimeout(activeTabPushTimer);
  activeTabPushTimer = setTimeout(async () => {
    activeTabPushTimer = null;
    if (!nativePort || bridgeStatus !== "connected") return;
    try {
      const activeTab = await getActiveTabSnapshot(await getCachedConfig());
      if (JSON.stringify(activeTab) === lastActiveTabKey) return;
      postToNative({
        type: "active_tab_update",
        activeTab,
        updatedAt: new Date().toISOString()
      });
    } catch (err) {
      NDS.logDebug("pushActiveTabUpdate", err);
    }
  }, ACTIVE_TAB_PUSH_DELAY_MS);
}

/* Runs one native command. Config changes are staged with save() (see runConfigTask); tab
 * reloads are only recorded in reload.hosts, and runNativeCommand performs them once the change
 * is in storage, so a reloaded page reads the new rules. */
async function executeNativeCommand(command, payload, save, reload) {
  const args = payload && typeof payload === "object" ? payload : {};
  const cfg = await loadConfig();

  if (command === "get_status") {
    const activeTab = await getActiveTabSnapshot(cfg);
    return {
      ok: true,
      config: cfg,
      activeTab,
      extensionVersion: chrome.runtime.getManifest().version
    };
  }

  if (command === "get_active_tab") {
    const activeTab = await getActiveTabSnapshot(cfg);
    return { ok: true, activeTab };
  }

  if (command === "set_site_mode") {
    const host = NDS.normalizeHost(args.host || args.site);
    const rule = String(args.rule || "").toLowerCase();
    if (!host) {
      return { ok: false, error: "invalid_site", message: "Invalid or protected site/hostname." };
    }
    if (!["auto", "dark", "force", "light"].includes(rule)) {
      return { ok: false, error: "invalid_rule", message: "Rule must be one of: auto, dark, force, light." };
    }
    const nextRules = { ...cfg.rules };
    if (rule === "auto") {
      delete nextRules[host];
    } else {
      nextRules[host] = rule;
    }
    const next = save({ ...cfg, rules: nextRules });
    if (args.reload_tabs) reload.hosts = [host];
    const activeTab = await getActiveTabSnapshot(next);
    return {
      ok: true,
      host,
      rule,
      resolved: NDS.resolveEffectiveAction(next, host),
      config: next,
      activeTab,
      reloadedTabs: 0
    };
  }

  if (command === "remove_site_rule") {
    const host = NDS.normalizeHost(args.host || args.site);
    if (!host) {
      return { ok: false, error: "invalid_site", message: "Invalid or protected site/hostname." };
    }
    const existed = Object.prototype.hasOwnProperty.call(cfg.rules, host);
    const nextRules = { ...cfg.rules };
    delete nextRules[host];
    const next = save({ ...cfg, rules: nextRules });
    if (args.reload_tabs) reload.hosts = [host];
    const activeTab = await getActiveTabSnapshot(next);
    return {
      ok: true,
      host,
      existed,
      resolved: NDS.resolveEffectiveAction(next, host),
      config: next,
      activeTab,
      reloadedTabs: 0
    };
  }

  if (command === "set_global_mode") {
    const rawMode = String(args.mode || "").toLowerCase();
    const mode =
      rawMode === "dark_everywhere" ? "blocklist" :
      rawMode === "selected_only" ? "allowlist" :
      rawMode;
    if (mode !== "blocklist" && mode !== "allowlist") {
      return { ok: false, error: "invalid_mode", message: "Mode must be blocklist or allowlist." };
    }
    const next = save({ ...cfg, mode });
    const activeTab = await getActiveTabSnapshot(next);
    return { ok: true, mode, config: next, activeTab };
  }

  if (command === "set_paused") {
    let nextEnabled = cfg.enabled;
    if (typeof args.paused === "boolean") {
      nextEnabled = !args.paused;
    } else {
      const action = String(args.action || "toggle").toLowerCase();
      if (action === "pause") nextEnabled = false;
      else if (action === "resume") nextEnabled = true;
      else nextEnabled = !cfg.enabled;
    }
    const next = save({ ...cfg, enabled: nextEnabled });
    const activeTab = await getActiveTabSnapshot(next);
    return { ok: true, enabled: next.enabled, paused: !next.enabled, config: next, activeTab };
  }

  if (command === "bulk_set_rules") {
    const strategy = String(args.strategy || "merge").toLowerCase() === "replace" ? "replace" : "merge";
    let nextEnabled = cfg.enabled;
    let nextMode = cfg.mode;
    let nextRules = strategy === "replace" ? {} : { ...cfg.rules };

    if (args.snapshot && typeof args.snapshot === "object") {
      const snap = NDS.sanitizeConfig(args.snapshot);
      if (typeof args.snapshot.enabled === "boolean") nextEnabled = snap.enabled;
      if (args.snapshot.mode === "blocklist" || args.snapshot.mode === "allowlist") nextMode = snap.mode;
      nextRules = strategy === "replace" ? { ...snap.rules } : { ...nextRules, ...snap.rules };
    }

    if (args.rules && typeof args.rules === "object" && !Array.isArray(args.rules)) {
      for (const [k, v] of Object.entries(args.rules)) {
        const host = NDS.normalizeHost(k);
        const val = String(v || "").toLowerCase();
        if (!host) continue;
        if (val === "auto") {
          delete nextRules[host];
        } else if (val === "light" || val === "dark" || val === "force") {
          nextRules[host] = val;
        }
      }
    }

    if (Array.isArray(args.remove)) {
      for (const item of args.remove) {
        const host = NDS.normalizeHost(item);
        if (host) {
          delete nextRules[host];
        }
      }
    }

    const next = save({ enabled: nextEnabled, mode: nextMode, rules: nextRules });
    // Reload only hosts whose rule actually changed, for 'replace' too (never every tab).
    if (args.reload_tabs) reload.hosts = changedRuleHosts(cfg.rules, next.rules);
    const activeTab = await getActiveTabSnapshot(next);
    return { ok: true, config: next, activeTab, reloadedTabs: 0 };
  }

  if (command === "reset_rules") {
    const next = save({ enabled: true, mode: "blocklist", rules: {} });
    const activeTab = await getActiveTabSnapshot(next);
    return { ok: true, config: next, activeTab };
  }

  if (command === "apply_config") {
    const next = save(args.config || args);
    // reload_hosts (list): reload those hosts plus any whose rule changed against the live
    // config. The older reload_tabs flag maps to the changed hosts only. Neither reloads
    // unrelated tabs.
    let reloadHosts = [];
    if (Array.isArray(args.reload_hosts)) {
      reloadHosts = [...args.reload_hosts, ...changedRuleHosts(cfg.rules, next.rules)];
    } else if (args.reload_tabs) {
      reloadHosts = changedRuleHosts(cfg.rules, next.rules);
    }
    if (reloadHosts.length) reload.hosts = reloadHosts;
    const activeTab = await getActiveTabSnapshot(next);
    return { ok: true, config: next, activeTab, reloadedTabs: 0 };
  }

  if (command === "reload_matching_tabs") {
    reload.hosts = Array.isArray(args.hosts) ? args.hosts : [];
    return { ok: true, reloadedTabs: 0 };
  }

  return { ok: false, error: "unknown_command", command };
}

/* executeNativeCommand in the config queue; answers once its change is saved, then reloads the
 * tabs it asked for. Rejects (rule_limit, storage_write_failed) when the change was not saved. */
async function runNativeCommand(command, payload) {
  const reload = { hosts: null };
  const result = await runConfigTask((save) => executeNativeCommand(command, payload, save, reload));
  if (reload.hosts && result && result.ok !== false) {
    result.reloadedTabs = await reloadMatchingTabs(reload.hosts);
  }
  return result;
}

function scheduleBridgeReconnect() {
  if (reconnectTimer) return;
  const delays = BRIDGE_RECONNECT_DELAYS_MS;
  const delay = delays[Math.min(reconnectAttempt, delays.length - 1)];
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startNativeBridge(false);
  }, delay);
}

function clearReconnectTimer() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

/* Stop retrying a host that cannot start; only a forced retry (MCP click, browser start,
 * permission granted) connects again. */
function haltNativeBridge(reason, status) {
  const haltStatus = status || "error";
  clearReconnectTimer();
  bridgeLastError = reason;
  setBridgeStatus(haltStatus);
  const area = chrome.storage && chrome.storage.session;
  if (area) {
    area.set({ [BRIDGE_HALT_KEY]: { status: haltStatus, error: reason, at: new Date().toISOString() } }).catch((err) => {
      NDS.logDebug("bridge halt save", err);
    });
  }
}

/* The stored stop from an earlier worker in this browser session, or null. */
async function readBridgeHalt() {
  const area = chrome.storage && chrome.storage.session;
  if (!area) return null;
  try {
    const res = await area.get(BRIDGE_HALT_KEY);
    const halt = res && res[BRIDGE_HALT_KEY];
    return halt && typeof halt === "object" ? halt : null;
  } catch (err) {
    NDS.logDebug("bridge halt read", err);
    return null;
  }
}

async function clearBridgeHalt() {
  const area = chrome.storage && chrome.storage.session;
  if (!area) return;
  try {
    await area.remove(BRIDGE_HALT_KEY);
  } catch (err) {
    NDS.logDebug("bridge halt clear", err);
  }
}

function bridgeStatusInfo() {
  return {
    status: bridgeStatus,
    serverUrl: bridgeServerUrl,
    httpListening: bridgeHttpListening,
    lastError: bridgeLastError,
    configErrors: bridgeConfigErrors,
    hostName: NATIVE_HOST_NAME,
    hostVersion: bridgeHostVersion,
    hostProtocol: bridgeHostProtocol,
    extensionVersion: chrome.runtime.getManifest().version,
    protocol: NATIVE_PROTOCOL_VERSION
  };
}

/* HTTP bridge state as the host reports it in hello_ack and bridge_status. */
function applyHostHttpState(msg) {
  bridgeServerUrl = typeof msg.serverUrl === "string" && msg.serverUrl ? msg.serverUrl : null;
  bridgeHttpListening = typeof msg.httpListening === "boolean" ? msg.httpListening : Boolean(bridgeServerUrl);
  bridgeLastError = bridgeHttpListening
    ? null
    : `HTTP bridge not listening${msg.httpError ? ` (${String(msg.httpError)})` : ""}; running sync only`;
}

function setBridgeStatus(status) {
  bridgeStatus = status;
  if (status === "connecting") return;
  // Settle RECONNECT_BRIDGE replies waiting for the outcome of a connect attempt.
  while (bridgeStatusWaiters.length) {
    bridgeStatusWaiters.shift()();
  }
}

/* Resolves once a connect attempt has a result (hello_ack or disconnect), or after timeoutMs. */
function waitForBridgeOutcome(timeoutMs) {
  if (bridgeStatus !== "connecting") return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    bridgeStatusWaiters.push(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function connectNativeBridge(forceRetry) {
  if (nativePort) return true;
  if (["not_installed", "error", "incompatible"].includes(bridgeStatus) && !forceRetry) return false;
  if (forceRetry) {
    // A user or browser action: start a fresh round of retries.
    clearReconnectTimer();
    reconnectAttempt = 0;
  }
  if (!chrome.runtime || typeof chrome.runtime.connectNative !== "function") {
    setBridgeStatus("not_installed");
    return false;
  }

  try {
    const port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
    nativePort = port;
    bridgeConnectedAt = 0;
    // connectNative returns before the host has started (or failed to): stay "connecting"
    // until hello_ack arrives.
    setBridgeStatus("connecting");
    lastActiveTabKey = null;

    port.onMessage.addListener(async (msg) => {
      if (!msg || typeof msg !== "object") return;
      // Nothing from a port this worker dropped (incompatible host, permission revoked) is used.
      if (nativePort !== port) return;
      if (msg.type === "hello_ack") {
        // The retry counter is reset when this connection has stayed up (see onDisconnect),
        // not here: a host that acks and then dies at once is still failing at startup.
        bridgeHostVersion = typeof msg.hostVersion === "string" ? msg.hostVersion.slice(0, 32) : null;
        // A host from before the field existed speaks protocol 1; a malformed value is unknown.
        bridgeHostProtocol =
          msg.protocol === undefined ? 1 : Number.isInteger(msg.protocol) ? msg.protocol : null;
        if (bridgeHostProtocol !== NATIVE_PROTOCOL_VERSION || msg.protocolOk === false) {
          // Neither side can read the other's frames reliably: drop the port (the host then
          // exits) and do not relaunch it until the user retries after updating.
          nativePort = null;
          lastActiveTabKey = null;
          try {
            port.disconnect();
          } catch (err) {
            NDS.logDebug("native port disconnect", err);
          }
          bridgeServerUrl = null;
          bridgeHttpListening = null;
          haltNativeBridge(
            `native host ${bridgeHostVersion || "?"} speaks protocol ${bridgeHostProtocol === null ? "unknown" : bridgeHostProtocol}, ` +
              `this extension ${chrome.runtime.getManifest().version} speaks protocol ${NATIVE_PROTOCOL_VERSION}`,
            "incompatible"
          );
          return;
        }
        bridgeConnectedAt = Date.now();
        applyHostHttpState(msg);
        bridgeConfigErrors = Array.isArray(msg.configErrors) ? msg.configErrors.map(String).slice(0, 10) : [];
        setBridgeStatus("connected");
        return;
      }
      if (msg.type === "bridge_status") {
        // A sync-only host kept retrying the port and has now bound it (or lost it).
        applyHostHttpState(msg);
        return;
      }
      if (msg.type === "ping") {
        postToNative({ type: "pong", ts: new Date().toISOString() });
        return;
      }
      if (msg.type === "command") {
        try {
          // Commands arrive concurrently (parallel agent tool calls); run them one at a time.
          const result = await runNativeCommand(msg.command, msg.payload);
          postToNative({
            type: "command_result",
            reqId: msg.reqId,
            ok: Boolean(result && result.ok !== false),
            result
          });
        } catch (err) {
          // rule_limit / storage_write_failed: nothing was saved, and the host reports the
          // refusal to the agent instead of keeping the change as a pending offline edit.
          postToNative({
            type: "command_result",
            reqId: msg.reqId,
            ok: false,
            result: {
              ok: false,
              error: err && typeof err.code === "string" ? err.code : "execution_error",
              message: errorMessage(err)
            }
          });
        }
      }
    });

    port.onDisconnect.addListener(() => {
      const err = chrome.runtime.lastError;
      const rawMsg = err && err.message ? String(err.message) : "";
      const errMsg = rawMsg.toLowerCase();
      // A port this worker already replaced or closed: its end changes nothing.
      if (nativePort !== port) return;
      nativePort = null;
      lastActiveTabKey = null;
      const stable = bridgeConnectedAt > 0 && Date.now() - bridgeConnectedAt >= BRIDGE_STABLE_MS;
      bridgeConnectedAt = 0;
      bridgeServerUrl = null;
      bridgeHttpListening = null;
      bridgeLastError = rawMsg || "Native host exited";
      NDS.logDebug("native port disconnected", rawMsg);
      if (
        errMsg.includes("not found") ||
        errMsg.includes("forbidden") ||
        errMsg.includes("access to the specified native messaging host is forbidden") ||
        errMsg.includes("not registered")
      ) {
        setBridgeStatus("not_installed");
        return;
      }
      if (errMsg.includes("failed to start native messaging host")) {
        // The registered launcher cannot be run (moved checkout, missing file): retrying
        // only relaunches the same failure.
        haltNativeBridge(bridgeLastError);
        return;
      }
      if (stable) reconnectAttempt = 0;
      if (reconnectAttempt + 1 >= BRIDGE_MAX_FAST_FAILURES) {
        // e.g. "Native host has exited." on every launch: a broken install, not a hiccup.
        haltNativeBridge(
          `${bridgeLastError} (failed ${reconnectAttempt + 1} times in a row; stopped retrying)`
        );
        return;
      }
      setBridgeStatus("disconnected");
      scheduleBridgeReconnect();
    });

    // Send initial hello snapshot so the native host reconciles state immediately
    loadConfig().then(async (cfg) => {
      const [activeTab, profileId] = await Promise.all([getActiveTabSnapshot(cfg), getProfileId()]);
      postToNative({
        type: "hello",
        protocol: NATIVE_PROTOCOL_VERSION,
        extensionVersion: chrome.runtime.getManifest().version,
        profileId,
        config: cfg,
        activeTab,
        updatedAt: new Date().toISOString()
      });
    });

    return true;
  } catch (err) {
    nativePort = null;
    bridgeLastError = String(err && err.message ? err.message : err);
    NDS.logDebug("connectNative", err);
    setBridgeStatus("not_installed");
    return false;
  }
}

async function bridgePermitted() {
  try {
    return await chrome.permissions.contains(BRIDGE_PERMISSION);
  } catch (err) {
    NDS.logDebug("permissions.contains", err);
    return false;
  }
}

/* Connects only once the user has granted nativeMessaging (MCP chip in the popup); until
 * then the status is "disabled" and the native host is never launched. */
async function startNativeBridge(forceRetry) {
  if (nativePort) return true;
  if (!(await bridgePermitted())) {
    bridgeLastError = null;
    setBridgeStatus("disabled");
    return false;
  }
  if (forceRetry) {
    await clearBridgeHalt();
  } else {
    const halt = await readBridgeHalt();
    if (halt) {
      // An earlier worker in this browser session gave up on the host; do not relaunch it.
      clearReconnectTimer();
      bridgeLastError = typeof halt.error === "string" && halt.error ? halt.error : "Native host kept exiting";
      setBridgeStatus(halt.status === "incompatible" ? "incompatible" : "error");
      return false;
    }
  }
  if (nativePort) return true; // connected by a concurrent call meanwhile
  return connectNativeBridge(forceRetry);
}

/* The user revoked nativeMessaging: close the port and stop retrying. */
function stopNativeBridge() {
  clearReconnectTimer();
  clearBridgeHalt();
  reconnectAttempt = 0;
  bridgeConnectedAt = 0;
  const port = nativePort;
  nativePort = null;
  lastActiveTabKey = null;
  if (port) {
    try {
      port.disconnect();
    } catch (err) {
      NDS.logDebug("native port disconnect", err);
    }
  }
  bridgeServerUrl = null;
  bridgeHttpListening = null;
  bridgeLastError = null;
  bridgeConfigErrors = [];
  bridgeHostVersion = null;
  bridgeHostProtocol = null;
  setBridgeStatus("disabled");
}

function includesBridgePermission(perms) {
  return Boolean(perms && Array.isArray(perms.permissions) && perms.permissions.includes("nativeMessaging"));
}

chrome.permissions.onAdded.addListener((perms) => {
  if (includesBridgePermission(perms)) startNativeBridge(true);
});

chrome.permissions.onRemoved.addListener((perms) => {
  if (includesBridgePermission(perms)) stopNativeBridge();
});

/* ---------------------------------------------------------------------------
 * Chrome Extension Lifecycle & Event Listeners
 * ------------------------------------------------------------------------- */

const PENDING_POPUP_PATCH_KEY = "nds_pending_popup_patch";
const PENDING_POPUP_PATCH_MAX_AGE_MS = 15000;

/* Consumes a one-shot popup edit queued just before chrome.runtime.reload() recovered a stale
 * unpacked service worker. Expired or malformed entries are discarded. */
async function consumePendingPopupPatch() {
  try {
    const res = await chrome.storage.local.get(PENDING_POPUP_PATCH_KEY);
    const pending = res && res[PENDING_POPUP_PATCH_KEY];
    if (!pending) return null;
    await chrome.storage.local.remove(PENDING_POPUP_PATCH_KEY);
    if (
      typeof pending !== "object" ||
      !pending.patch ||
      typeof pending.patch !== "object" ||
      Array.isArray(pending.patch) ||
      typeof pending.ts !== "number" ||
      Date.now() - pending.ts > PENDING_POPUP_PATCH_MAX_AGE_MS
    ) {
      return null;
    }
    return pending.patch;
  } catch (err) {
    NDS.logDebug("consumePendingPopupPatch", err);
    return null;
  }
}

chrome.runtime.onInstalled.addListener(async () => {
  // Re-saving the stored config writes it in the current layout (migrating the legacy single
  // item of versions up to 1.1); if the popup reloaded a stale worker on a click, apply its
  // queued edit in the same write.
  const pendingPatch = await consumePendingPopupPatch();
  let cfg;
  try {
    cfg = await runConfigTask(async (save) => {
      const current = await loadConfig();
      return save(pendingPatch ? applyConfigPatch(current, pendingPatch) : current);
    });
  } catch (err) {
    // Still register styles and refresh tabs from what is stored.
    NDS.logDebug("onInstalled save", err);
    cfg = await loadStoredConfig().catch(() => NDS.sanitizeConfig(null));
  }
  await Promise.all([syncStaticStyles(cfg), broadcastAndRefreshAllTabs(cfg)]);
  startNativeBridge(true);
});

chrome.runtime.onStartup.addListener(async () => {
  // Tabs restored at startup load the content script themselves; only the badges need setting.
  // The static style registrations persist, but are re-checked in case Chrome dropped them.
  const cfg = await loadConfig();
  await Promise.all([syncStaticStyles(cfg), refreshActiveTabBadges(cfg)]);
  startNativeBridge(true);
});

chrome.storage.onChanged.addListener(async (changes, areaName) => {
  if (areaName !== "sync" || !NDS.storageChangeTouchesConfig(changes)) return;
  // An event names only the items that changed; read the whole config.
  let items;
  try {
    items = await chrome.storage.sync.get(NDS.CONFIG_STORAGE_KEYS);
  } catch (err) {
    NDS.logDebug("storage.onChanged read", err);
    return;
  }
  const legacy = changes[NDS.LEGACY_STORAGE_KEY];
  if (legacy && legacy.newValue !== undefined) adoptLegacyWrite(legacy);
  const hasMeta = items[NDS.META_STORAGE_KEY] !== undefined;
  if (hasMeta && Object.keys(changes).every((key) => key === NDS.LEGACY_STORAGE_KEY)) {
    // Only the legacy item changed (removed after migration, or about to be adopted): the
    // config in the v2 items is unchanged.
    return;
  }
  const cfg = NDS.configFromStorage(items);
  if (!pendingConfig) {
    lastStoredConfig = cfg;
    cachedConfig = cfg;
  }
  // Every change is reported, including the ones a native command just wrote: the host ingests
  // an identical config harmlessly, and Chrome fires no event for a write that changed nothing,
  // so there is no echo to suppress. Content scripts apply the change from their own
  // storage.onChanged listener, so no APPLY_CONFIG broadcast is sent here.
  await Promise.all([
    syncStaticStyles(cfg),
    pushStateSync(cfg, "storage_sync_changed"),
    refreshActiveTabBadges(pendingConfig || cfg)
  ]);
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    const [tab, cfg] = await Promise.all([chrome.tabs.get(tabId), getCachedConfig()]);
    await updateTabBadge(tab, cfg);
    pushActiveTabUpdate();
  } catch (err) {
    NDS.logDebug("tabs.onActivated", err);
  }
});

chrome.tabs.onUpdated.addListener(async (_tabId, changeInfo, tab) => {
  if (changeInfo.status === "loading" || changeInfo.url) {
    const cfg = await getCachedConfig();
    // A new page load clears the tab's action state, so it is always re-applied then; an
    // in-page URL change (pushState) is skipped when the badge would not change.
    await updateTabBadge(tab, cfg, changeInfo.status === "loading");
    if (tab && tab.active && changeInfo.url) {
      pushActiveTabUpdate();
    }
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabBadgeKeys.delete(tabId);
});

chrome.commands.onCommand.addListener((command) => {
  if (command === "toggle-global") {
    return runConfigTask(async (save) => {
      const cfg = await loadConfig();
      save({ ...cfg, enabled: !cfg.enabled });
    }).catch(reportShortcutFailure);
  }

  if (command === "toggle-site") {
    return runConfigTask(async (save) => {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (!tab || NDS.isProtectedUrl(tab.url || "")) return;
      const host = NDS.normalizeHost(tab.url || "");
      if (!host) return;
      save(NDS.computeToggledRule(await loadConfig(), host));
    }).catch(reportShortcutFailure);
  }
  return undefined;
});

/* The only chrome:// pages the popup opens. */
const POPUP_CHROME_URLS = new Set([
  "chrome://flags/#enable-force-dark",
  "chrome://extensions/shortcuts"
]);

/* True only for messages from this extension's own popup page. Content scripts run inside
 * every site's renderer (all frames), so they always carry sender.tab and never match. */
function isFromPopup(sender) {
  return Boolean(
    sender &&
      sender.id === chrome.runtime.id &&
      !sender.tab &&
      typeof sender.url === "string" &&
      sender.url.startsWith(chrome.runtime.getURL("popup.html"))
  );
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return;
  if (!sender || sender.id !== chrome.runtime.id) return;

  if (msg.type === "GET_TOP_HOST") {
    // Sub-frame content scripts ask which rule applies to the tab's top-level site. Reply with
    // that hostname and the action resolved here, never the full rule set.
    if (!sender.tab || typeof sender.tab.url !== "string") return;
    loadConfig().then((cfg) => {
      const topUrl = sender.tab.url;
      const hostname = NDS.isProtectedUrl(topUrl) ? null : NDS.normalizeHost(topUrl);
      sendResponse({
        hostname,
        action: hostname ? NDS.resolveEffectiveAction(cfg, hostname).action : null
      });
    }).catch((err) => {
      NDS.logDebug("GET_TOP_HOST", err);
      sendResponse(null);
    });
    return true;
  }

  // Everything below controls browser-level actions and is accepted only from the popup.
  if (!isFromPopup(sender)) return;

  if (msg.type === "OPEN_CHROME_URL") {
    if (typeof msg.url !== "string" || !POPUP_CHROME_URLS.has(msg.url)) {
      sendResponse({ ok: false, error: "url_not_allowed" });
      return;
    }
    chrome.tabs.create({ url: msg.url }).then(
      () => sendResponse({ ok: true }),
      (err) => sendResponse({ ok: false, error: String(err && err.message ? err.message : err) })
    );
    return true;
  }

  if (msg.type === "UPDATE_CONFIG") {
    // Popup edits go through the same queue as native commands, applied to the config as it
    // is now (not to the popup's possibly older copy).
    runConfigTask(async (save) => save(applyConfigPatch(await loadConfig(), msg.patch))).then(
      (config) => sendResponse({ ok: true, config }),
      (err) => sendResponse({ ok: false, error: errorMessage(err) })
    );
    return true;
  }

  if (msg.type === "GET_BRIDGE_STATUS") {
    sendResponse(bridgeStatusInfo());
    return;
  }

  if (msg.type === "RECONNECT_BRIDGE") {
    // Reply with the real outcome (hello_ack or disconnect), not a guess after a fixed delay.
    // Without the nativeMessaging permission this answers "disabled" at once.
    startNativeBridge(true)
      .then(() => waitForBridgeOutcome(5000))
      .then(() => sendResponse(bridgeStatusInfo()));
    return true;
  }
});

// Attempt graceful connection when the service worker wakes up
startNativeBridge(false);
