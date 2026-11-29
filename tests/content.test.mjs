import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SHARED_SRC = fs.readFileSync(path.join(ROOT, "shared.js"), "utf8");
const CONTENT_SRC = fs.readFileSync(path.join(ROOT, "content.js"), "utf8");

function createMockEnv({
  url = "https://example.com/page",
  syncItems = {},
  localItems = {},
  prefersDark = true,
  siteMetaContent = null,
  canvasBg = "rgb(18, 18, 18)",
  withShadowHost = false
} = {}) {
  class MockCSSStyleSheet {
    constructor() {
      this.cssText = "";
    }
    replaceSync(css) {
      this.cssText = css;
    }
  }

  class MockElement {
    constructor(tagName) {
      this.tagName = tagName.toUpperCase();
      this.nodeType = 1;
      this.id = "";
      this.className = "";
      this.attrs = new Map();
      this.children = [];
      this.parentNode = null;
      this.textContent = "";
      this.disabled = false;
      this.style = { cssText: "" };
      this.shadowRoot = null;
    }
    set name(v) { this.attrs.set("name", v); }
    get name() { return this.attrs.get("name") || ""; }
    set content(v) { this.attrs.set("content", v); }
    get content() { return this.attrs.get("content") || ""; }
    get lastElementChild() { return this.children[this.children.length - 1] || null; }
    setAttribute(k, v) { this.attrs.set(k.toLowerCase(), String(v)); }
    getAttribute(k) { return this.attrs.has(k.toLowerCase()) ? this.attrs.get(k.toLowerCase()) : null; }
    hasAttribute(k) { return this.attrs.has(k.toLowerCase()); }
    removeAttribute(k) { this.attrs.delete(k.toLowerCase()); }
    appendChild(child) {
      if (child.parentNode) child.remove();
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }
    querySelectorAll(sel) {
      const results = [];
      const walk = (node) => {
        for (const c of node.children) {
          if (matchesSelector(c, sel)) results.push(c);
          walk(c);
        }
      };
      walk(this);
      return results;
    }
  }

  function matchesSelector(el, sel) {
    if (sel === 'meta[data-nds-injected="1"]') {
      return el.tagName === "META" && el.getAttribute("data-nds-injected") === "1";
    }
    if (sel === "meta[data-nds-orig-content]") {
      return el.tagName === "META" && el.hasAttribute("data-nds-orig-content");
    }
    if (sel === 'meta[name="color-scheme" i]') {
      return el.tagName === "META" && (el.getAttribute("name") || "").toLowerCase() === "color-scheme";
    }
    if (sel === "canvas, iframe") {
      return el.tagName === "CANVAS" || el.tagName === "IFRAME";
    }
    return el.tagName.toLowerCase() === sel.toLowerCase();
  }

  const rootEl = new MockElement("html");
  const headEl = new MockElement("head");
  const bodyEl = new MockElement("body");
  rootEl.appendChild(headEl);
  rootEl.appendChild(bodyEl);

  let shadowRoot = null;
  if (withShadowHost) {
    const host = new MockElement("custom-widget");
    shadowRoot = { adoptedStyleSheets: [], children: [] };
    host.shadowRoot = shadowRoot;
    bodyEl.appendChild(host);

    const canvas = new MockElement("canvas");
    canvas.id = "mapCanvas";
    bodyEl.appendChild(canvas);
  }

  let siteMeta = null;
  if (siteMetaContent !== null) {
    siteMeta = new MockElement("meta");
    siteMeta.setAttribute("name", "color-scheme");
    siteMeta.setAttribute("content", siteMetaContent);
    headEl.appendChild(siteMeta);
  }

  const document = {
    contentType: "text/html",
    readyState: "complete",
    documentElement: rootEl,
    head: headEl,
    body: bodyEl,
    createElement: (tag) => new MockElement(tag),
    createElementNS: (_ns, tag) => new MockElement(tag),
    getElementById: (id) => {
      let found = null;
      const walk = (node) => {
        for (const c of node.children) {
          if (c.id === id) { found = c; return; }
          walk(c);
          if (found) return;
        }
      };
      walk(rootEl);
      return found;
    },
    querySelectorAll: (sel) => rootEl.querySelectorAll(sel),
    querySelector: (sel) => rootEl.querySelectorAll(sel)[0] || null,
    addEventListener: () => {}
  };

  let onMessageListener = null;
  let mqlChangeListener = null;
  let currentPrefersDark = prefersDark;
  const sentMessages = [];
  const observers = [];

  class MockMutationObserver {
    constructor(cb) { this.cb = cb; this.target = null; this.opts = null; observers.push(this); }
    observe(target, opts) { this.target = target; this.opts = opts; }
    disconnect() { this.target = null; }
  }

  const mql = {
    get matches() { return currentPrefersDark; },
    addEventListener: (ev, cb) => { if (ev === "change") mqlChangeListener = cb; }
  };

  const sandbox = {
    console,
    Date,
    WeakMap,
    Set,
    URL,
    TextEncoder,
    CSSStyleSheet: MockCSSStyleSheet,
    document,
    location: new URL(url),
    MutationObserver: MockMutationObserver,
    addEventListener: () => {},
    matchMedia: (q) => {
      if (q.includes("prefers-color-scheme: dark")) return mql;
      return { matches: false, addEventListener: () => {} };
    },
    getComputedStyle: (el) => {
      if (el.getAttribute("data-nds-probe") === "1") {
        return { backgroundColor: canvasBg, colorScheme: "light" };
      }
      return { colorScheme: "light", backgroundColor: "rgb(255, 255, 255)" };
    },
    chrome: {
      runtime: {
        lastError: null,
        sendMessage: (msg, cb) => { sentMessages.push(msg); if (cb) cb({ ok: true }); },
        onMessage: { addListener: (fn) => { onMessageListener = fn; } }
      },
      storage: {
        local: { get: async () => localItems, set: async () => {} },
        sync: { get: async () => syncItems, set: async () => {}, remove: async () => {} },
        onChanged: { addListener: () => {} }
      }
    }
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  const ctx = vm.createContext(sandbox);
  vm.runInContext(SHARED_SRC, ctx);
  vm.runInContext(CONTENT_SRC, ctx);

  return {
    ctx,
    document,
    headEl,
    rootEl,
    shadowRoot,
    siteMeta,
    observers,
    sentMessages,
    sendMessage: (msg) => {
      let resp;
      onMessageListener(msg, {}, (r) => { resp = r; });
      return resp;
    },
    setSystemDark: (val) => {
      currentPrefersDark = val;
      if (mqlChangeListener) mqlChangeListener({ matches: val });
    }
  };
}

test("content.js enforces duplicate guard, Force head-only observer, live handoff attribute, and diagnostics", async () => {
  const env = createMockEnv({
    url: "https://light-only.example.com/",
    syncItems: {
      nds_config_v1: { enabled: true, mode: "blocklist", rules: {} }
    },
    siteMetaContent: "only light",
    canvasBg: "rgb(255, 255, 255)"
  });

  await new Promise((r) => setTimeout(r, 10));
  assert.equal(env.rootEl.getAttribute("data-nds-live"), "1", "Must mark live handoff to yield pre-paint CSS");

  const beforeObservers = env.observers.length;
  vm.runInContext(CONTENT_SRC, env.ctx);
  assert.equal(env.observers.length, beforeObservers);

  const inspectNative = env.sendMessage({ type: "INSPECT_PAGE" });
  assert.equal(inspectNative.action, "native-dark");
  assert.equal(inspectNative.siteOptedOutMeta, true);
  assert.equal(inspectNative.autoDarkFlagDetected, null);

  env.sendMessage({
    type: "APPLY_CONFIG",
    config: { enabled: true, mode: "blocklist", rules: { "light-only.example.com": "force" } },
    prefs: { followSystemTheme: false, showBadge: true }
  });
  assert.equal(env.siteMeta.getAttribute("content"), "light");
  const activeObs = env.observers[env.observers.length - 1];
  assert.equal(activeObs.target, env.headEl);
  assert.equal(activeObs.opts.subtree, false);

  const inspectForce = env.sendMessage({ type: "INSPECT_PAGE" });
  assert.equal(inspectForce.autoDarkFlagDetected, false);

  env.sendMessage({
    type: "APPLY_CONFIG",
    config: { enabled: true, mode: "blocklist", rules: {} },
    prefs: { followSystemTheme: false, showBadge: true }
  });
  assert.equal(env.siteMeta.getAttribute("content"), "only light");
  assert.equal(activeObs.target, null);
});

test("content.js applies element opt-outs, site filters, opt-in Shadow DOM sheets, and safe DOM hints", async () => {
  const env = createMockEnv({
    url: "https://maps.example.com/view",
    syncItems: {
      nds_config_v1: { enabled: true, mode: "blocklist", rules: {} },
      nds_prefs_v1: { pierceShadowDom: true, showBadge: true },
      nds_scoped_v1: {
        scopedRules: {},
        elementOptOuts: { "maps.example.com": ["canvas"] },
        siteFilters: { "maps.example.com": { brightness: 88, contrast: 110, sepia: 0 } }
      }
    },
    withShadowHost: true
  });

  await new Promise((r) => setTimeout(r, 10));

  const elStyle = env.document.getElementById("__nds_element_optout_style__");
  assert.ok(elStyle);
  assert.equal(elStyle.textContent, "canvas { color-scheme: only light !important; }");

  const filterStyle = env.document.getElementById("__nds_filter_style__");
  assert.ok(filterStyle);
  assert.equal(filterStyle.textContent, "html { filter: brightness(0.88) contrast(1.10) !important; }");

  // Shadow DOM received our shared adoptedStyleSheet
  assert.equal(env.shadowRoot.adoptedStyleSheets.length, 1);
  assert.ok(env.shadowRoot.adoptedStyleSheets[0].cssText.includes("canvas"));

  // INSPECT_PAGE with includeDomHints reports safe structural counts & selectors
  const info = env.sendMessage({ type: "INSPECT_PAGE", includeDomHints: true });
  assert.equal(info.domHints.counts.canvas, 1);
  assert.equal(info.domHints.counts.openShadowRoots, 1);
  assert.ok(info.domHints.notableSelectors.includes("#mapCanvas"));

  // Disabling Shadow DOM piercing & clearing filters removes both cleanly
  env.sendMessage({
    type: "APPLY_CONFIG",
    config: { enabled: true, mode: "blocklist", rules: {} },
    prefs: { pierceShadowDom: false, showBadge: true },
    scoped: { scopedRules: {}, elementOptOuts: {}, siteFilters: {} }
  });
  assert.equal(env.document.getElementById("__nds_element_optout_style__"), null);
  assert.equal(env.document.getElementById("__nds_filter_style__"), null);
  assert.equal(env.shadowRoot.adoptedStyleSheets.length, 0);
});

test("content.js Follow OS Theme reacts live to prefers-color-scheme changes and reports to background", async () => {
  const env = createMockEnv({
    url: "https://example.com/",
    syncItems: {
      nds_config_v1: { enabled: true, mode: "blocklist", rules: {} },
      nds_prefs_v1: { followSystemTheme: true, showBadge: true }
    },
    prefersDark: true,
    canvasBg: "rgb(18, 18, 18)"
  });

  await new Promise((r) => setTimeout(r, 10));
  let info = env.sendMessage({ type: "INSPECT_PAGE" });
  assert.equal(info.action, "native-dark");
  assert.equal(info.autoDarkFlagDetected, true);

  env.setSystemDark(false);
  info = env.sendMessage({ type: "INSPECT_PAGE" });
  assert.equal(info.action, "smart-opt-out");
  assert.ok(env.sentMessages.some((m) => m.type === "SYSTEM_THEME_CHANGED" && m.prefersDark === false));

  env.setSystemDark(true);
  info = env.sendMessage({ type: "INSPECT_PAGE" });
  assert.equal(info.action, "native-dark");
  assert.ok(env.sentMessages.some((m) => m.type === "SYSTEM_THEME_CHANGED" && m.prefersDark === true));
});
