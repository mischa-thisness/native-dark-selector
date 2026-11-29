/* Native Dark Selector — document_start content script (all_frames: true).
 * Controls Chrome's native Blink WebContentsForceDark engine via CSS color-scheme,
 * meta[name="color-scheme"], per-element opt-outs, optional visual filters, and
 * optional open Shadow DOM piercing — with zero page reload and zero JS DOM repaint overhead.
 */
(function () {
  "use strict";

  // Guard against duplicate execution when background.js runs fallback executeScript on open tabs
  if (globalThis.__NDS_CONTENT_LOADED__) return;
  globalThis.__NDS_CONTENT_LOADED__ = true;

  const NDS = globalThis.NDS;
  if (!NDS) return;

  const STYLE_ID = "__nds_color_scheme_style__";
  const ELEMENT_STYLE_ID = "__nds_element_optout_style__";
  const FILTER_STYLE_ID = "__nds_filter_style__";
  const META_ATTR = "data-nds-injected";
  const SAVED_META_ATTR = "data-nds-orig-content";
  const LIVE_HANDOFF_ATTR = "data-nds-live";
  const XHTML_NS = "http://www.w3.org/1999/xhtml";

  const OPTOUT_CSS = ":root, html, body, *, *::before, *::after { color-scheme: only light !important; }";
  const FORCE_DARK_CSS = ":root, html, body, *, *::before, *::after { color-scheme: normal !important; }";
  const SHADOW_OPTOUT_CSS = ":host, *, *::before, *::after { color-scheme: only light !important; }";
  const SHADOW_FORCE_CSS = ":host, *, *::before, *::after { color-scheme: normal !important; }";

  let currentAction = null;
  let currentElementCss = "";
  let currentFilterCss = "";
  let currentShadowCss = "";
  let lastState = null; // { config, prefs, scoped }
  let forceObserver = null;
  let forceObserverTarget = null;
  let suppressingMetas = false;
  let smartDomChecked = false;
  let smartLoadChecked = false;
  let topUrl = null;
  let reportedSystemTheme = null;

  // Shared Shadow DOM adoptedStyleSheet + tracked roots for clean removal
  let sharedShadowSheet = null;
  const touchedShadowRoots = new Set();

  // Per-meta mutation storm breaker
  const metaWriteCounts = new WeakMap();
  const MAX_META_WRITES_PER_WINDOW = 8;
  const META_WINDOW_MS = 1000;

  const darkMql =
    typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: dark)")
      : null;

  function getSystemPrefersDark() {
    return darkMql ? Boolean(darkMql.matches) : null;
  }

  function isHtmlLikeDocument() {
    if (document.contentType) {
      return document.contentType === "text/html" || document.contentType === "application/xhtml+xml";
    }
    return typeof HTMLDocument !== "undefined" ? document instanceof HTMLDocument : true;
  }

  function getUrlForResolution() {
    if (topUrl) return topUrl;
    try {
      if (window.top && window.top !== window && window.top.location && window.top.location.href) {
        return window.top.location.href;
      }
    } catch (_) {
      // Cross-origin iframe; topUrl arrives asynchronously from background.js
    }
    return location.href;
  }

  function removeStyleById(id) {
    const el = document.getElementById(id);
    if (el) el.remove();
  }

  function setStyleById(id, cssText) {
    const rootEl = document.documentElement;
    if (!rootEl) return false;
    let el = document.getElementById(id);
    if (!el) {
      el = isHtmlLikeDocument()
        ? document.createElement("style")
        : document.createElementNS(XHTML_NS, "style");
      el.id = id;
      el.setAttribute("data-nds", "1");
      rootEl.appendChild(el);
    } else if (el.parentNode === rootEl && rootEl.lastElementChild !== el) {
      rootEl.appendChild(el);
    }
    if (el.textContent !== cssText) {
      el.textContent = cssText;
    }
    return true;
  }

  function markLiveHandoff() {
    const rootEl = document.documentElement;
    if (rootEl && rootEl.getAttribute(LIVE_HANDOFF_ATTR) !== "1") {
      rootEl.setAttribute(LIVE_HANDOFF_ATTR, "1");
    }
  }

  function removeInjectedMeta() {
    if (!isHtmlLikeDocument()) return;
    document.querySelectorAll(`meta[${META_ATTR}="1"]`).forEach((m) => m.remove());
  }

  function ensureOptOutMeta() {
    if (!isHtmlLikeDocument()) return;
    const target = document.head || document.documentElement;
    if (!target) return;
    let meta = document.querySelector(`meta[${META_ATTR}="1"]`);
    if (!meta) {
      meta = document.createElement("meta");
      meta.name = "color-scheme";
      meta.content = "only light";
      meta.setAttribute(META_ATTR, "1");
      target.appendChild(meta);
    } else if (document.head && meta.parentNode !== document.head) {
      document.head.appendChild(meta);
    }
  }

  function restoreSuppressedSiteMetas() {
    if (!isHtmlLikeDocument()) return;
    suppressingMetas = true;
    try {
      document.querySelectorAll(`meta[${SAVED_META_ATTR}]`).forEach((m) => {
        const orig = m.getAttribute(SAVED_META_ATTR);
        m.removeAttribute(SAVED_META_ATTR);
        if (orig !== null) {
          m.setAttribute("content", orig);
        }
      });
    } finally {
      suppressingMetas = false;
    }
  }

  function canRewriteMeta(metaEl) {
    const now = Date.now();
    const rec = metaWriteCounts.get(metaEl);
    if (!rec || now - rec.windowStart > META_WINDOW_MS) {
      metaWriteCounts.set(metaEl, { windowStart: now, count: 1 });
      return true;
    }
    if (rec.count >= MAX_META_WRITES_PER_WINDOW) {
      return false;
    }
    rec.count += 1;
    return true;
  }

  function suppressSingleMeta(m) {
    if (!m || m.nodeType !== 1 || m.tagName.toLowerCase() !== "meta") return;
    if (m.getAttribute(META_ATTR) === "1") return;
    const nameAttr = (m.getAttribute("name") || "").toLowerCase();
    if (nameAttr !== "color-scheme") return;

    const content = (m.getAttribute("content") || "").trim();
    if (!m.hasAttribute(SAVED_META_ATTR)) {
      m.setAttribute(SAVED_META_ATTR, content);
    }
    if (content !== "light" && canRewriteMeta(m)) {
      m.setAttribute("content", "light");
    }
  }

  function suppressOptOutSiteMetas() {
    if (!isHtmlLikeDocument()) return;
    const container = document.head || document.documentElement;
    if (!container) return;
    suppressingMetas = true;
    try {
      container.querySelectorAll('meta[name="color-scheme" i]').forEach(suppressSingleMeta);
    } finally {
      suppressingMetas = false;
    }
  }

  function stopForceObserver() {
    if (forceObserver) {
      forceObserver.disconnect();
      forceObserver = null;
      forceObserverTarget = null;
    }
  }

  /**
   * Scoped MutationObserver for Force Dark mode:
   * observes ONLY <head> (subtree: false), never <body> subtrees.
   */
  function startForceObserver() {
    if (!isHtmlLikeDocument()) return;
    const target = document.head || document.documentElement;
    if (!target) return;
    if (forceObserver && forceObserverTarget === target) return;

    stopForceObserver();
    forceObserverTarget = target;
    const observingHead = target === document.head;

    forceObserver = new MutationObserver((mutations) => {
      if (suppressingMetas || currentAction !== "force-dark") return;

      if (!observingHead && document.head) {
        suppressOptOutSiteMetas();
        startForceObserver();
        return;
      }

      suppressingMetas = true;
      try {
        for (const mut of mutations) {
          if (mut.type === "attributes") {
            suppressSingleMeta(mut.target);
          } else if (mut.type === "childList") {
            for (const node of mut.addedNodes) {
              if (node.nodeType !== 1) continue;
              const tag = node.tagName.toLowerCase();
              if (tag === "meta") {
                suppressSingleMeta(node);
              } else if (tag === "head") {
                node.querySelectorAll('meta[name="color-scheme" i]').forEach(suppressSingleMeta);
              }
            }
          }
        }
      } finally {
        suppressingMetas = false;
      }
    });

    forceObserver.observe(target, {
      childList: true,
      subtree: false,
      attributes: observingHead,
      attributeFilter: observingHead ? ["content", "name"] : undefined
    });
  }

  // --- Opt-in Open Shadow DOM Piercing via shared adoptedStyleSheet ---

  function clearShadowDomStyles() {
    if (!sharedShadowSheet || touchedShadowRoots.size === 0) {
      currentShadowCss = "";
      return;
    }
    for (const sr of touchedShadowRoots) {
      try {
        if (sr && Array.isArray(sr.adoptedStyleSheets)) {
          sr.adoptedStyleSheets = sr.adoptedStyleSheets.filter((s) => s !== sharedShadowSheet);
        }
      } catch (_) {}
    }
    touchedShadowRoots.clear();
    currentShadowCss = "";
  }

  function applyShadowDomStyles(cssText) {
    if (!cssText) {
      clearShadowDomStyles();
      return;
    }
    if (typeof CSSStyleSheet === "undefined" || !document.documentElement) return;
    try {
      if (!sharedShadowSheet) {
        sharedShadowSheet = new CSSStyleSheet();
      }
      if (currentShadowCss !== cssText) {
        sharedShadowSheet.replaceSync(cssText);
        currentShadowCss = cssText;
      }

      // Bounded traversal of open shadow roots to stay fast even on huge DOMs
      const stack = [document.documentElement];
      let visited = 0;
      const MAX_VISIT = 2500;

      while (stack.length > 0 && visited < MAX_VISIT) {
        const node = stack.pop();
        visited += 1;
        if (node.shadowRoot && Array.isArray(node.shadowRoot.adoptedStyleSheets)) {
          const sr = node.shadowRoot;
          if (!sr.adoptedStyleSheets.includes(sharedShadowSheet)) {
            sr.adoptedStyleSheets = [...sr.adoptedStyleSheets, sharedShadowSheet];
          }
          touchedShadowRoots.add(sr);
          const srChildren = sr.children;
          if (srChildren) {
            for (let i = srChildren.length - 1; i >= 0; i--) {
              stack.push(srChildren[i]);
            }
          }
        }
        const children = node.children;
        if (children) {
          for (let i = children.length - 1; i >= 0; i--) {
            stack.push(children[i]);
          }
        }
      }
    } catch (_) {
      // Ignore if constructable stylesheets aren't supported in this frame
    }
  }

  // --- Per-Element Opt-Outs & Per-Site Visual Filter (zero-overhead when unused) ---

  function applyAuxiliaryStyles(resolved, prefs) {
    const isDark = resolved.action === "native-dark" || resolved.action === "force-dark";
    const optOuts = isDark && Array.isArray(resolved.elementOptOuts) ? resolved.elementOptOuts : [];
    const nextElementCss =
      optOuts.length > 0 ? `${optOuts.join(", ")} { color-scheme: only light !important; }` : "";

    if (nextElementCss !== currentElementCss) {
      if (nextElementCss) setStyleById(ELEMENT_STYLE_ID, nextElementCss);
      else removeStyleById(ELEMENT_STYLE_ID);
      currentElementCss = nextElementCss;
    } else if (nextElementCss && !document.getElementById(ELEMENT_STYLE_ID)) {
      setStyleById(ELEMENT_STYLE_ID, nextElementCss);
    }

    const filterVal = isDark && resolved.siteFilter ? NDS.buildFilterCssValue(resolved.siteFilter) : "";
    const nextFilterCss = filterVal ? `html { filter: ${filterVal} !important; }` : "";
    if (nextFilterCss !== currentFilterCss) {
      if (nextFilterCss) setStyleById(FILTER_STYLE_ID, nextFilterCss);
      else removeStyleById(FILTER_STYLE_ID);
      currentFilterCss = nextFilterCss;
    } else if (nextFilterCss && !document.getElementById(FILTER_STYLE_ID)) {
      setStyleById(FILTER_STYLE_ID, nextFilterCss);
    }

    if (prefs && prefs.pierceShadowDom) {
      let shadowCss = "";
      if (resolved.action === "opt-out" || (resolved.action === "smart-opt-out" && document.getElementById(STYLE_ID))) {
        shadowCss = SHADOW_OPTOUT_CSS;
      } else if (resolved.action === "force-dark") {
        shadowCss = SHADOW_FORCE_CSS;
      }
      if (nextElementCss) {
        shadowCss = shadowCss ? `${shadowCss}\n${nextElementCss}` : nextElementCss;
      }
      applyShadowDomStyles(shadowCss);
    } else if (touchedShadowRoots.size > 0) {
      clearShadowDomStyles();
    }
  }

  // --- Diagnostics & Page Inspection ---

  function hasSiteOptOutMeta() {
    if (!isHtmlLikeDocument()) return false;
    const metas = document.querySelectorAll('meta[name="color-scheme" i]');
    for (const m of metas) {
      if (m.getAttribute(META_ATTR) === "1") continue;
      const raw = m.hasAttribute(SAVED_META_ATTR)
        ? m.getAttribute(SAVED_META_ATTR)
        : m.getAttribute("content");
      const val = (raw || "").toLowerCase();
      if (/\bonly\b/.test(val) && /\blight\b/.test(val)) {
        return true;
      }
    }
    return false;
  }

  function pageDeclaresNativeDarkScheme() {
    if (isHtmlLikeDocument()) {
      const metas = document.querySelectorAll('meta[name="color-scheme" i]');
      for (const m of metas) {
        if (m.getAttribute(META_ATTR) === "1") continue;
        const raw = m.hasAttribute(SAVED_META_ATTR)
          ? m.getAttribute(SAVED_META_ATTR)
          : m.getAttribute("content");
        const val = (raw || "").toLowerCase();
        if (/\bdark\b/.test(val)) return true;
      }
    }

    const styleEl = document.getElementById(STYLE_ID);
    const prevDisabled = styleEl ? styleEl.disabled : false;
    if (styleEl) styleEl.disabled = true;

    let isNativeDark = false;
    try {
      if (document.documentElement) {
        const rootCs = getComputedStyle(document.documentElement).colorScheme || "";
        if (/\bdark\b/i.test(rootCs)) isNativeDark = true;
      }
      if (!isNativeDark && document.body) {
        const bodyCs = getComputedStyle(document.body).colorScheme || "";
        if (/\bdark\b/i.test(bodyCs)) isNativeDark = true;
      }
    } catch (_) {
      // Ignore early layout errors
    } finally {
      if (styleEl) styleEl.disabled = prevDisabled;
    }
    return isNativeDark;
  }

  function detectAutoDarkFlag() {
    if (!isHtmlLikeDocument() || !document.documentElement) return null;
    if (typeof window.matchMedia === "function" && window.matchMedia("(forced-colors: active)").matches) {
      return null;
    }
    if (currentAction !== "native-dark" && currentAction !== "force-dark") {
      return null;
    }
    if (currentAction === "native-dark" && (hasSiteOptOutMeta() || pageDeclaresNativeDarkScheme())) {
      return null;
    }

    let probe = null;
    try {
      probe = document.createElement("div");
      probe.setAttribute("data-nds-probe", "1");
      probe.style.cssText =
        "all: initial !important; position: fixed !important; left: -9999px !important; top: -9999px !important; " +
        "width: 1px !important; height: 1px !important; visibility: hidden !important; pointer-events: none !important; " +
        "color-scheme: light !important; background-color: canvas !important;";
      document.documentElement.appendChild(probe);
      const bg = getComputedStyle(probe).backgroundColor || "";
      if (bg === "rgb(255, 255, 255)" || bg === "rgba(255, 255, 255, 1)") return false;
      if (/^rgba?\(\s*\d+/.test(bg)) return true;
      return null;
    } catch (_) {
      return null;
    } finally {
      if (probe && probe.parentNode) probe.remove();
    }
  }

  /**
   * Collects privacy-safe structural hints (counts + tag/id/class names only, NEVER page text or input values)
   * on-demand for the Dark Assistant when diagnosing visual issues.
   */
  function collectSafeDomHints() {
    try {
      const counts = {
        canvas: document.querySelectorAll("canvas").length,
        svg: document.querySelectorAll("svg").length,
        img: document.querySelectorAll("img").length,
        video: document.querySelectorAll("video").length,
        iframe: document.querySelectorAll("iframe").length,
        openShadowRoots: 0
      };
      const notableSelectors = [];
      const seen = new Set();

      const captureSelector = (el) => {
        if (!el || notableSelectors.length >= 12) return;
        let sel = "";
        if (el.id && /^[a-zA-Z][\w-]{1,40}$/.test(el.id)) {
          sel = `#${el.id}`;
        } else if (typeof el.className === "string" && el.className.trim()) {
          const cls = el.className
            .trim()
            .split(/\s+/)
            .find((c) => /^[a-zA-Z][\w-]{2,40}$/.test(c));
          if (cls) sel = `${el.tagName.toLowerCase()}.${cls}`;
        }
        if (sel && !seen.has(sel)) {
          seen.add(sel);
          notableSelectors.push(sel);
        }
      };

      document.querySelectorAll("canvas, iframe").forEach(captureSelector);

      // Quick bounded shadow root count check
      if (document.documentElement) {
        const stack = [document.documentElement];
        let visited = 0;
        while (stack.length > 0 && visited < 800) {
          const n = stack.pop();
          visited += 1;
          if (n.shadowRoot) counts.openShadowRoots += 1;
          if (n.children) {
            for (let i = n.children.length - 1; i >= 0; i--) stack.push(n.children[i]);
          }
        }
      }

      return { counts, notableSelectors };
    } catch (_) {
      return null;
    }
  }

  function isDomStateAlreadyApplied(action) {
    if (action !== currentAction) return false;
    const styleEl = document.getElementById(STYLE_ID);
    const metaEl = isHtmlLikeDocument() ? document.querySelector(`meta[${META_ATTR}="1"]`) : null;

    if (action === "native-dark") return !styleEl && !metaEl;
    if (action === "force-dark") return Boolean(styleEl && styleEl.textContent === FORCE_DARK_CSS && !metaEl);
    if (action === "opt-out") return Boolean(styleEl && styleEl.textContent === OPTOUT_CSS && (!isHtmlLikeDocument() || metaEl));
    if (action === "smart-opt-out") return smartDomChecked;
    return false;
  }

  function applyAction(action) {
    if (isDomStateAlreadyApplied(action)) {
      markLiveHandoff();
      return;
    }

    currentAction = action;
    smartDomChecked = false;
    smartLoadChecked = false;
    stopForceObserver();

    if (action === "native-dark") {
      removeStyleById(STYLE_ID);
      removeInjectedMeta();
      restoreSuppressedSiteMetas();
      markLiveHandoff();
      return;
    }

    if (action === "force-dark") {
      removeInjectedMeta();
      suppressOptOutSiteMetas();
      setStyleById(STYLE_ID, FORCE_DARK_CSS);
      startForceObserver();
      markLiveHandoff();
      return;
    }

    if (action === "opt-out") {
      restoreSuppressedSiteMetas();
      setStyleById(STYLE_ID, OPTOUT_CSS);
      ensureOptOutMeta();
      markLiveHandoff();
      return;
    }

    if (action === "smart-opt-out") {
      restoreSuppressedSiteMetas();
      if (document.readyState !== "loading" && pageDeclaresNativeDarkScheme()) {
        removeStyleById(STYLE_ID);
        removeInjectedMeta();
        smartDomChecked = true;
        smartLoadChecked = document.readyState === "complete";
      } else {
        setStyleById(STYLE_ID, OPTOUT_CSS);
        ensureOptOutMeta();
        if (document.readyState === "loading") {
          document.addEventListener("DOMContentLoaded", onSmartDomReady, { once: true });
        }
        if (document.readyState !== "complete") {
          window.addEventListener("load", onSmartWindowLoad, { once: true });
        }
      }
      markLiveHandoff();
    }
  }

  function recheckSmartNativeDark() {
    if (currentAction !== "smart-opt-out") return;
    if (pageDeclaresNativeDarkScheme()) {
      removeStyleById(STYLE_ID);
      removeInjectedMeta();
      if (lastState && lastState.prefs && lastState.prefs.pierceShadowDom) {
        clearShadowDomStyles();
      }
    }
  }

  function onSmartDomReady() {
    if (currentAction !== "smart-opt-out" || smartDomChecked) return;
    smartDomChecked = true;
    recheckSmartNativeDark();
  }

  function onSmartWindowLoad() {
    if (currentAction !== "smart-opt-out" || smartLoadChecked) return;
    smartLoadChecked = true;
    recheckSmartNativeDark();
  }

  if (document.readyState === "loading") {
    document.addEventListener(
      "DOMContentLoaded",
      () => {
        if (currentAction === "opt-out" || currentAction === "force-dark") {
          setStyleById(STYLE_ID, currentAction === "force-dark" ? FORCE_DARK_CSS : OPTOUT_CSS);
        } else {
          const el = document.getElementById(STYLE_ID);
          if (el && document.documentElement && document.documentElement.lastElementChild !== el) {
            document.documentElement.appendChild(el);
          }
        }
        if (currentAction === "opt-out" || (currentAction === "smart-opt-out" && document.getElementById(STYLE_ID))) {
          ensureOptOutMeta();
        }
        if (currentAction === "force-dark") {
          suppressOptOutSiteMetas();
          startForceObserver();
        }
        if (lastState) {
          applyFromState(lastState);
        }
      },
      { once: true }
    );
  }

  function reportSystemThemeIfNeeded(prefs) {
    if (window.top !== window) return;
    if (!prefs || !prefs.followSystemTheme) return;
    const prefersDark = getSystemPrefersDark();
    if (typeof prefersDark !== "boolean" || reportedSystemTheme === prefersDark) return;
    reportedSystemTheme = prefersDark;
    try {
      chrome.runtime.sendMessage({ type: "SYSTEM_THEME_CHANGED", prefersDark }, () => {
        void chrome.runtime.lastError;
      });
    } catch (_) {}
  }

  function applyFromState(state) {
    if (!state || !state.config) return;
    lastState = {
      config: NDS.sanitizeConfig(state.config),
      prefs: NDS.sanitizePrefs(state.prefs),
      scoped: NDS.sanitizeScoped(state.scoped)
    };
    const url = getUrlForResolution();
    const ctx = NDS.parseUrlContext(url);
    if (!ctx.host) return;
    const resolved = NDS.resolveEffectiveAction(lastState.config, url, {
      prefs: lastState.prefs,
      scoped: lastState.scoped,
      systemPrefersDark: getSystemPrefersDark()
    });
    applyAction(resolved.action);
    applyAuxiliaryStyles(resolved, lastState.prefs);
    reportSystemThemeIfNeeded(lastState.prefs);
  }

  // 1. Fast path: local cache (~1ms), followed by authoritative sync reconciliation
  NDS.loadLocalCachedState().then((cached) => {
    if (cached && !lastState) {
      applyFromState(cached);
    }
  });

  NDS.loadSyncedState()
    .then((synced) => applyFromState(synced))
    .catch(() => {});

  // 2. Cross-origin iframe top-frame URL resolution
  if (window.top !== window) {
    try {
      chrome.runtime.sendMessage({ type: "GET_TOP_HOST" }, (resp) => {
        if (chrome.runtime.lastError || !resp) return;
        if (resp.url) topUrl = resp.url;
        else if (resp.hostname) topUrl = `https://${resp.hostname}/`;
        if (resp.config) {
          applyFromState({ config: resp.config, prefs: resp.prefs, scoped: resp.scoped });
        } else if (lastState) {
          applyFromState(lastState);
        }
      });
    } catch (_) {}
  }

  // 3. Live sync on storage changes
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "sync" || !NDS.isSyncChangeRelevant(changes)) return;
    NDS.loadSyncedState()
      .then((synced) => applyFromState(synced))
      .catch(() => {});
  });

  // 4. Live OS Light <-> Dark theme listener
  if (darkMql && typeof darkMql.addEventListener === "function") {
    darkMql.addEventListener("change", () => {
      if (lastState && lastState.prefs && lastState.prefs.followSystemTheme) {
        reportedSystemTheme = null;
        applyFromState(lastState);
      }
    });
  }

  // 5. Direct message channel from popup / assistant / service worker
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "APPLY_CONFIG") {
      if (msg.topUrl) topUrl = msg.topUrl;
      else if (msg.topHostname) topUrl = `https://${msg.topHostname}/`;
      applyFromState({
        config: msg.config,
        prefs: msg.prefs || (lastState ? lastState.prefs : undefined),
        scoped: msg.scoped !== undefined ? msg.scoped : lastState ? lastState.scoped : undefined
      });
      sendResponse({ ok: true, action: currentAction });
      return;
    }

    if (msg.type === "INSPECT_PAGE") {
      const url = getUrlForResolution();
      const ctx = NDS.parseUrlContext(url);
      sendResponse({
        ok: true,
        action: currentAction,
        nativeDarkDeclared: pageDeclaresNativeDarkScheme(),
        siteOptedOutMeta: hasSiteOptOutMeta(),
        autoDarkFlagDetected: detectAutoDarkFlag(),
        systemPrefersDark: getSystemPrefersDark(),
        hostname: ctx.host,
        url,
        domHints: msg.includeDomHints ? collectSafeDomHints() : null
      });
    }
  });
})();
