/* Native Dark Selector — document_start content script (all_frames: true).
 * Controls Chrome's native Blink WebContentsForceDark engine via CSS color-scheme
 * and meta[name="color-scheme"] with zero page reload and zero JS DOM repaint overhead.
 */
(function () {
  "use strict";

  const NDS = globalThis.NDS;
  if (!NDS) return;

  /* The elements this script adds carry no id, class or data-* attribute, so a page cannot
   * find them by a stable marker. They are tagged with symbol-keyed expandos instead: those
   * live on this extension's isolated-world wrappers and are invisible to page scripts, yet a
   * re-injected copy of this script (same world) still finds and reuses what an earlier copy
   * added. A site meta's original content is kept the same way instead of in an attribute. */
  const OWNED = Symbol.for("native-dark-selector.owned");
  const SAVED_CONTENT = Symbol.for("native-dark-selector.saved-content");
  /* The live copy of this script in this world. A copy injected later (the install/update
   * fallback, or an injection racing the manifest one mid-navigation) replaces it, and the
   * earlier copy retires: its observer stops and its listeners ignore everything. */
  const INSTANCE = Symbol.for("native-dark-selector.instance");
  const COLOR_SCHEME_META = 'meta[name="color-scheme" i]';

  let currentAction = null;
  let forceObserver = null;
  let smartDarkFound = false;
  let smartListening = false;
  let smartCheckPending = false;
  let topHostname = null;
  let retired = false;
  const instanceToken = {};

  /* The service worker also registers styles/opt-out.css and styles/force-dark.css for top-level
   * pages with an explicit Light or Force rule, so Chrome applies them before first paint. Those
   * sheets cannot be withdrawn from a loaded page, so this script writes into the same "nds"
   * cascade layer with a higher specificity (:is(*, #id) counts as an id but matches every
   * element) and always wins over them. Important declarations in a layer also beat the page's
   * unlayered !important ones. NEUTRAL_CSS rolls the layer back (revert-layer) to the page's own
   * value, which is how a stale registered sheet is undone after a live rule change. */
  const BOOSTED_SELECTOR = ":is(*, #nds-boost), :is(*, #nds-boost)::before, :is(*, #nds-boost)::after";
  const layeredCss = (value) => `@layer nds { ${BOOSTED_SELECTOR} { color-scheme: ${value} !important; } }`;
  const OPTOUT_CSS = layeredCss("only light");
  const FORCE_DARK_CSS = layeredCss("normal");
  const NEUTRAL_CSS = layeredCss("revert-layer");
  // True in a top-level page whose first config resolved to opt-out or force-dark, i.e. one the
  // registered sheet was most likely applied to. Such a page keeps NEUTRAL_CSS instead of
  // removing the override entirely.
  let staticSheetPossible = false;

  function getHostForResolution() {
    if (topHostname) return topHostname;
    try {
      if (window.top && window.top !== window && window.top.location && window.top.location.hostname) {
        return NDS.normalizeHost(window.top.location.href);
      }
    } catch (err) {
      // Cross-origin iframe; topHostname will arrive asynchronously from background.js
      NDS.logDebug("content: top frame not readable", err);
    }
    return NDS.normalizeHost(location.href);
  }

  let ownedStyle = null;

  function findOwned(selector) {
    for (const el of document.querySelectorAll(selector)) {
      if (el[OWNED]) return el;
    }
    return null;
  }

  function getInjectedStyle() {
    if (ownedStyle && ownedStyle.isConnected) return ownedStyle;
    ownedStyle = findOwned("style");
    return ownedStyle;
  }

  function removeInjectedStyle() {
    const el = getInjectedStyle();
    if (el) el.remove();
    ownedStyle = null;
  }

  function setInjectedStyle(cssText) {
    let el = getInjectedStyle();
    const rootEl = document.documentElement;
    if (!el) {
      el = document.createElement("style");
      el[OWNED] = true;
      ownedStyle = el;
      if (rootEl) rootEl.appendChild(el);
    } else if (rootEl && el.parentNode === rootEl && rootEl.lastElementChild !== el) {
      // Keep at the end of <html> so our !important rule wins source order against site stylesheets
      rootEl.appendChild(el);
    }
    if (el.textContent !== cssText) {
      el.textContent = cssText;
    }
  }

  // Re-pin our stylesheet at the end of <html> once parsing finishes so late <style> tags never override it
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
      if (!isLive()) return;
      const el = getInjectedStyle() || ownedStyle;
      if (el && document.documentElement && document.documentElement.lastElementChild !== el) {
        document.documentElement.appendChild(el);
      }
      if (
        (currentAction === "opt-out" || (currentAction === "smart-opt-out" && !smartDarkFound)) &&
        !findOwned(COLOR_SCHEME_META)
      ) {
        ensureOptOutMeta();
      }
    }, { once: true });
  }

  /* Drops this script's override. Where a registered sheet may be applied, the layer is
   * neutralized instead so the page falls back to its own color-scheme. */
  function clearInjectedStyle() {
    if (staticSheetPossible) {
      setInjectedStyle(NEUTRAL_CSS);
    } else {
      removeInjectedStyle();
    }
  }

  function removeInjectedMeta() {
    document.querySelectorAll(COLOR_SCHEME_META).forEach((m) => {
      if (m[OWNED]) m.remove();
    });
  }

  function ensureOptOutMeta() {
    let meta = findOwned(COLOR_SCHEME_META);
    if (!meta) {
      meta = document.createElement("meta");
      meta.name = "color-scheme";
      meta.content = "only light";
      meta[OWNED] = true;
      const target = document.head || document.documentElement;
      if (target) target.appendChild(meta);
    }
  }

  function restoreSuppressedSiteMetas() {
    document.querySelectorAll("meta").forEach((m) => {
      if (!Object.prototype.hasOwnProperty.call(m, SAVED_CONTENT)) return;
      const orig = m[SAVED_CONTENT];
      delete m[SAVED_CONTENT];
      if (typeof orig === "string") {
        m.setAttribute("content", orig);
      }
    });
  }

  function suppressOptOutSiteMetas() {
    document.querySelectorAll(COLOR_SCHEME_META).forEach((m) => {
      if (m[OWNED]) return;
      const content = (m.getAttribute("content") || "").trim();
      if (!Object.prototype.hasOwnProperty.call(m, SAVED_CONTENT)) {
        m[SAVED_CONTENT] = content;
      }
      if (content !== "light") {
        // Setting content="light" (without "only" or "dark") lets Blink WebContentsForceDark invert it
        m.setAttribute("content", "light");
      }
    });
  }

  function stopForceObserver() {
    if (forceObserver) {
      forceObserver.disconnect();
      forceObserver = null;
    }
  }

  function startForceObserver() {
    stopForceObserver();
    if (!document.documentElement) return;
    forceObserver = new MutationObserver(() => {
      if (!isLive()) return;
      if (currentAction === "force-dark") {
        suppressOptOutSiteMetas();
      }
    });
    forceObserver.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["content"]
    });
  }

  function extensionContextAlive() {
    try {
      // chrome.runtime.id becomes undefined once the extension is reloaded, updated or removed.
      return Boolean(chrome.runtime && chrome.runtime.id);
    } catch (err) {
      return false;
    }
  }

  /* Stop for good. orphaned: the extension context is gone and no newer copy took over in this
   * world, so undo what this copy did instead of leaving site metas rewritten with nobody to
   * restore them. A copy replaced by a newer one leaves the shared elements to its successor. */
  function retire(orphaned) {
    if (retired) return;
    retired = true;
    stopForceObserver();
    stopSmartRechecks();
    currentAction = null;
    if (orphaned) {
      restoreSuppressedSiteMetas();
      removeInjectedStyle();
      removeInjectedMeta();
    }
  }

  /* True while this copy is the one that should act; retires it on the first call after it has
   * been replaced or orphaned. Every observer and listener callback checks this first. */
  function isLive() {
    if (retired) return false;
    if (globalThis[INSTANCE] !== instanceToken) {
      retire(false);
      return false;
    }
    if (!extensionContextAlive()) {
      retire(true);
      return false;
    }
    return true;
  }

  function pageDeclaresNativeDarkScheme() {
    // Check non-extension <meta name="color-scheme">
    const metas = document.querySelectorAll(COLOR_SCHEME_META);
    for (const m of metas) {
      if (m[OWNED]) continue;
      const val = (m.getAttribute("content") || "").toLowerCase();
      if (/\bdark\b/.test(val)) return true;
    }

    // Temporarily inspect computed :root color-scheme without our override (and without a
    // registered sheet, which only NEUTRAL_CSS can mask)
    const styleEl = getInjectedStyle();
    const prevDisabled = styleEl ? styleEl.disabled : false;
    const prevText = styleEl ? styleEl.textContent : "";
    if (styleEl && staticSheetPossible) {
      styleEl.textContent = NEUTRAL_CSS;
    } else if (styleEl) {
      styleEl.disabled = true;
    }
    let isNativeDark = false;
    try {
      if (document.documentElement) {
        const cs = getComputedStyle(document.documentElement).colorScheme || "";
        if (/\bdark\b/i.test(cs)) {
          isNativeDark = true;
        }
      }
    } catch (err) {
      // Ignore early layout errors
      NDS.logDebug("content: color-scheme probe", err);
    } finally {
      if (styleEl && staticSheetPossible) {
        if (styleEl.textContent !== prevText) styleEl.textContent = prevText;
      } else if (styleEl) {
        styleEl.disabled = prevDisabled;
      }
    }
    return isNativeDark;
  }

  function applyAction(action) {
    currentAction = action;
    smartDarkFound = false;
    stopForceObserver();
    stopSmartRechecks();

    if (action === "native-dark") {
      clearInjectedStyle();
      removeInjectedMeta();
      restoreSuppressedSiteMetas();
      return;
    }

    if (action === "force-dark") {
      removeInjectedMeta();
      suppressOptOutSiteMetas();
      setInjectedStyle(FORCE_DARK_CSS);
      startForceObserver();
      return;
    }

    if (action === "opt-out") {
      restoreSuppressedSiteMetas();
      setInjectedStyle(OPTOUT_CSS);
      ensureOptOutMeta();
      return;
    }

    if (action === "smart-opt-out") {
      restoreSuppressedSiteMetas();
      if (document.readyState !== "loading" && pageDeclaresNativeDarkScheme()) {
        dropSmartOverride();
      } else {
        setInjectedStyle(OPTOUT_CSS);
        ensureOptOutMeta();
        startSmartRechecks();
      }
    }
  }

  function dropSmartOverride() {
    // Site natively supports dark mode (color-scheme: dark / light dark).
    // Blink's WebContentsForceDark already leaves it alone, so remove our light override
    // to preserve the site's native dark scrollbars and form controls.
    smartDarkFound = true;
    stopSmartRechecks();
    clearInjectedStyle();
    removeInjectedMeta();
  }

  /* A site's color-scheme often comes from an external stylesheet that is still loading at
   * DOMContentLoaded, so smart-opt-out checks again when parsing ends, whenever a stylesheet
   * <link> finishes loading (load does not bubble, so it is caught in the capture phase) and
   * on window load. Checks are coalesced to one per task; listening stops once dark is found
   * or the action changes. */
  function startSmartRechecks() {
    if (smartListening) return;
    smartListening = true;
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", runSmartCheck);
    }
    document.addEventListener("load", onSmartResourceLoad, true);
    if (document.readyState !== "complete") {
      window.addEventListener("load", scheduleSmartCheck);
    }
  }

  function stopSmartRechecks() {
    if (!smartListening) return;
    smartListening = false;
    document.removeEventListener("DOMContentLoaded", runSmartCheck);
    document.removeEventListener("load", onSmartResourceLoad, true);
    window.removeEventListener("load", scheduleSmartCheck);
  }

  function onSmartResourceLoad(event) {
    const el = event && event.target;
    if (!el || el.tagName !== "LINK") return;
    const rel = (typeof el.getAttribute === "function" && el.getAttribute("rel")) || "";
    if (/(^|\s)stylesheet(\s|$)/i.test(rel)) scheduleSmartCheck();
  }

  function scheduleSmartCheck() {
    if (smartCheckPending) return;
    smartCheckPending = true;
    setTimeout(() => {
      smartCheckPending = false;
      runSmartCheck();
    }, 0);
  }

  function runSmartCheck() {
    if (!isLive() || currentAction !== "smart-opt-out" || smartDarkFound) {
      stopSmartRechecks();
      return;
    }
    if (pageDeclaresNativeDarkScheme()) dropSmartOverride();
  }

  const KNOWN_ACTIONS = new Set(["native-dark", "force-dark", "opt-out", "smart-opt-out"]);

  /* Most config changes (another site's rule, a mode that resolves the same here) leave this
   * frame's action as it is. Re-applying it would restart the force observer, re-run the DOM
   * sweeps and, for smart-opt-out, force a style recalculation in every frame of every tab. */
  function applyIfChanged(action) {
    if (action === currentAction) return;
    applyAction(action);
  }

  /* Apply an action the service worker already resolved for the tab's top-level site. */
  function applyResolvedAction(action) {
    if (typeof action === "string" && KNOWN_ACTIONS.has(action)) {
      applyIfChanged(action);
    }
  }

  function applyFromConfig(rawCfg) {
    const host = getHostForResolution();
    if (!host) return;
    const { action } = NDS.resolveEffectiveAction(rawCfg, host);
    applyIfChanged(action);
  }

  /* Clean up any DOM elements left behind by a pre-1.2 copy of this script on an already-open
   * tab after an extension update/reload (pre-1.2 tagged elements with id / data-nds-* attributes). */
  function cleanupLegacyDomMarkers() {
    const legacyStyle = typeof document.getElementById === "function"
      ? document.getElementById("__nds_color_scheme_style__")
      : null;
    if (legacyStyle && !legacyStyle[OWNED]) legacyStyle.remove();
    for (const m of document.querySelectorAll("meta")) {
      if (m[OWNED]) continue;
      if (m.getAttribute("data-nds-injected") === "1") {
        m.remove();
      } else if (m.hasAttribute("data-nds-orig-content")) {
        const orig = m.getAttribute("data-nds-orig-content");
        m.removeAttribute("data-nds-orig-content");
        if (orig !== null) m.setAttribute("content", orig);
      }
    }
  }

  // 0. Become the live copy in this world and retire any earlier one right away, so its force
  //    observer cannot keep rewriting site metas behind this copy's back.
  instanceToken.retire = () => retire(false);
  const previousInstance = globalThis[INSTANCE];
  globalThis[INSTANCE] = instanceToken;
  if (previousInstance && typeof previousInstance.retire === "function") {
    try {
      previousInstance.retire();
    } catch (err) {
      NDS.logDebug("content: retire previous copy", err);
    }
  }
  cleanupLegacyDomMarkers();

  // 1. Initial load from chrome.storage.sync (fast path at document_start). The mirror keeps
  //    the config items so a later onChanged, which names only the changed items, needs no read.
  const configMirror = NDS.createConfigMirror();
  chrome.storage.sync.get(NDS.CONFIG_STORAGE_KEYS, (res) => {
    if (chrome.runtime.lastError || !isLive()) return;
    const cfg = configMirror.load(res);
    if (window.top === window) {
      // Registered sheets go to top-level pages only, matched on this page's own host.
      const { action } = NDS.resolveEffectiveAction(cfg, NDS.normalizeHost(location.href));
      staticSheetPossible = action === "opt-out" || action === "force-dark";
    }
    applyFromConfig(cfg);
  });

  // 2. If inside a cross-origin iframe, ask background for top-frame hostname so site rules cascade cleanly
  if (window.top !== window) {
    try {
      chrome.runtime.sendMessage({ type: "GET_TOP_HOST" }, (resp) => {
        if (chrome.runtime.lastError || !resp || !resp.hostname || !isLive()) return;
        topHostname = resp.hostname;
        applyResolvedAction(resp.action);
      });
    } catch (err) {
      // Ignore if context invalidated
      NDS.logDebug("content: GET_TOP_HOST", err);
    }
  }

  // 3. Live sync whenever settings change in popup, keyboard shortcut, or peer machine Chrome Sync
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "sync" || !isLive()) return;
    const cfg = configMirror.update(changes);
    if (cfg) applyFromConfig(cfg);
  });

  // 4. Direct message channel from popup / service worker for instant zero-latency updates & inspection
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg !== "object") return;
    if (!sender || sender.id !== chrome.runtime.id) return;
    // A replaced copy stays silent so the live copy is the one that answers.
    if (!isLive()) return;
    if (msg.type === "APPLY_CONFIG") {
      if (typeof msg.topHostname === "string" && msg.topHostname) topHostname = msg.topHostname;
      applyResolvedAction(msg.action);
      sendResponse({ ok: true, action: currentAction });
      return;
    }
    if (msg.type === "INSPECT_PAGE") {
      sendResponse({
        ok: true,
        action: currentAction,
        nativeDarkDeclared: pageDeclaresNativeDarkScheme(),
        hostname: getHostForResolution()
      });
    }
  });
})();
