/* Runs content.js against a tiny fake DOM and checks that the elements it adds or rewrites
 * carry no identifying id or data-* attribute a page could look for, that a replaced or
 * orphaned copy stops acting, and when smart-opt-out re-checks for native dark.
 * Run: node --test tests/ */
"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const EXT_ID = "abcdefghijklmnopabcdefghijklmnop";
const STORAGE_KEY = require(path.join(ROOT, "shared.js")).LEGACY_STORAGE_KEY;
const SHARED_SRC = fs.readFileSync(path.join(ROOT, "shared.js"), "utf8");
const CONTENT_SRC = fs.readFileSync(path.join(ROOT, "content.js"), "utf8");

class FakeElement {
  constructor(tagName) {
    this.tagName = tagName.toUpperCase();
    this.attrs = new Map();
    this.children = [];
    this.parentNode = null;
    this.textContent = "";
    this.disabled = false;
  }
  get isConnected() {
    let node = this;
    while (node.parentNode) node = node.parentNode;
    return node.isDocumentRoot === true;
  }
  get lastElementChild() {
    return this.children[this.children.length - 1] || null;
  }
  get name() {
    return this.getAttribute("name") || "";
  }
  set name(v) {
    this.setAttribute("name", v);
  }
  get content() {
    return this.getAttribute("content") || "";
  }
  set content(v) {
    this.setAttribute("content", v);
  }
  set id(v) {
    this.setAttribute("id", v);
  }
  get id() {
    return this.getAttribute("id") || "";
  }
  setAttribute(k, v) {
    this.attrs.set(k, String(v));
  }
  getAttribute(k) {
    return this.attrs.has(k) ? this.attrs.get(k) : null;
  }
  hasAttribute(k) {
    return this.attrs.has(k);
  }
  removeAttribute(k) {
    this.attrs.delete(k);
  }
  appendChild(child) {
    if (child.parentNode) child.remove();
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  remove() {
    if (!this.parentNode) return;
    const siblings = this.parentNode.children;
    siblings.splice(siblings.indexOf(this), 1);
    this.parentNode = null;
  }
  *descendants() {
    for (const c of this.children) {
      yield c;
      yield* c.descendants();
    }
  }
}

/* Minimal EventTarget: listeners keyed by type and capture flag, like the DOM. */
function makeEventTarget(target) {
  const listeners = new Map();
  const key = (type, opts) => `${type}|${Boolean(opts === true || (opts && opts.capture))}`;
  target.addEventListener = (type, fn, opts) => {
    const k = key(type, opts);
    if (!listeners.has(k)) listeners.set(k, new Set());
    listeners.get(k).add(fn);
  };
  target.removeEventListener = (type, fn, opts) => {
    const set = listeners.get(key(type, opts));
    if (set) set.delete(fn);
  };
  /* Calls the listeners registered for type (capture or not); returns how many ran. */
  target.fire = (type, event, capture) => {
    const fns = [...(listeners.get(key(type, capture)) || [])];
    for (const fn of fns) fn(event || {});
    return fns.length;
  };
  target.listenerCount = (type, capture) => (listeners.get(key(type, capture)) || new Set()).size;
  return target;
}

function makeDom() {
  const html = new FakeElement("html");
  html.isDocumentRoot = true;
  const head = html.appendChild(new FakeElement("head"));
  html.appendChild(new FakeElement("body"));
  const document = makeEventTarget({
    readyState: "complete",
    documentElement: html,
    head,
    createElement: (tag) => new FakeElement(tag),
    getElementById(id) {
      for (const el of html.descendants()) if (el.id === id) return el;
      return null;
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
    querySelectorAll(sel) {
      const all = [...html.descendants()];
      if (sel === "style") return all.filter((e) => e.tagName === "STYLE");
      if (sel === "meta") return all.filter((e) => e.tagName === "META");
      if (sel === 'meta[name="color-scheme" i]') {
        return all.filter((e) => e.tagName === "META" && e.name.toLowerCase() === "color-scheme");
      }
      throw new Error(`fake DOM does not support selector ${sel}`);
    }
  });
  return { document, html, head };
}

function makeContext(dom, initialCfg, href) {
  let cfg = initialCfg;
  const messageListeners = [];
  const storageListeners = [];
  const observers = [];
  const timers = [];
  const style = { colorScheme: "" };
  const context = makeEventTarget({
    console,
    URL,
    document: dom.document,
    location: { href },
    setTimeout: (fn) => timers.push(fn),
    getComputedStyle: () => ({ colorScheme: style.colorScheme }),
    MutationObserver: class {
      constructor(callback) {
        this.callback = callback;
        this.disconnected = false;
        observers.push(this);
      }
      observe() {}
      disconnect() {
        this.disconnected = true;
      }
    },
    chrome: {
      runtime: {
        id: EXT_ID,
        lastError: undefined,
        onMessage: { addListener: (fn) => messageListeners.push(fn) },
        sendMessage() {}
      },
      storage: {
        sync: { get: (_keys, cb) => cb({ [STORAGE_KEY]: cfg }) },
        onChanged: { addListener: (fn) => storageListeners.push(fn) }
      }
    }
  });
  context.window = context;
  context.top = context;
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(SHARED_SRC, context, { filename: "shared.js" });
  const inject = () => vm.runInContext(CONTENT_SRC, context, { filename: "content.js" });
  const apply = (action) => {
    for (const fn of messageListeners) {
      fn({ type: "APPLY_CONFIG", action, topHostname: "example.com" }, { id: EXT_ID }, () => {});
    }
  };
  const storageChange = (newCfg) => {
    for (const fn of storageListeners) fn({ [STORAGE_KEY]: { newValue: newCfg } }, "sync");
  };
  const setStoredConfig = (next) => {
    cfg = next;
  };
  const runTimers = () => {
    while (timers.length) timers.shift()();
  };
  return {
    context,
    inject,
    apply,
    storageChange,
    setStoredConfig,
    observers,
    messageListeners,
    style,
    runTimers
  };
}

function attrNames(el) {
  return [...el.attrs.keys()].sort();
}

function assertNoMarkers(html) {
  for (const el of html.descendants()) {
    for (const name of el.attrs.keys()) {
      assert.ok(name !== "id" && name !== "class" && !name.startsWith("data-"), `${el.tagName} has ${name}`);
    }
  }
}

const LIGHT_CFG = { enabled: true, mode: "blocklist", rules: { "example.com": "light" } };

test("opt-out adds a style and meta without id or data-* markers", () => {
  const dom = makeDom();
  const ctx = makeContext(dom, LIGHT_CFG, "https://example.com/");
  ctx.inject();
  const styles = dom.document.querySelectorAll("style");
  assert.strictEqual(styles.length, 1);
  assert.match(styles[0].textContent, /only light/);
  assert.deepStrictEqual(attrNames(styles[0]), []);
  const metas = dom.document.querySelectorAll("meta");
  assert.strictEqual(metas.length, 1);
  assert.deepStrictEqual(attrNames(metas[0]), ["content", "name"]);
  assertNoMarkers(dom.html);
});

test("force-dark rewrites site metas without stamping the original, and native-dark restores it", () => {
  const dom = makeDom();
  const site = new FakeElement("meta");
  site.setAttribute("name", "color-scheme");
  site.setAttribute("content", "only light");
  dom.head.appendChild(site);
  const ctx = makeContext(dom, LIGHT_CFG, "https://example.com/");
  ctx.inject();

  ctx.apply("force-dark");
  assert.strictEqual(site.getAttribute("content"), "light");
  assert.deepStrictEqual(attrNames(site), ["content", "name"]);
  assert.strictEqual(dom.document.querySelectorAll("meta").length, 1, "injected opt-out meta removed");
  assertNoMarkers(dom.html);

  ctx.apply("native-dark");
  assert.strictEqual(site.getAttribute("content"), "only light");
  // The page loaded under a Light rule, so the registered opt-out sheet may be applied: the
  // override stays as a revert-layer neutralizer instead of being removed.
  const styles = dom.document.querySelectorAll("style");
  assert.strictEqual(styles.length, 1);
  assert.match(styles[0].textContent, /@layer nds \{.*color-scheme: revert-layer !important/);
  assert.deepStrictEqual(dom.document.querySelectorAll("meta"), [site]);
});

test("overrides share the registered sheets' layer and outrank them", () => {
  const sheet = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");
  const shared = require(path.join(ROOT, "shared.js"));
  assert.match(sheet(shared.STATIC_STYLE_FILES["opt-out"]), /@layer nds \{[^}]*color-scheme: only light !important/);
  assert.match(sheet(shared.STATIC_STYLE_FILES["force-dark"]), /@layer nds \{[^}]*color-scheme: normal !important/);
  const dom = makeDom();
  const ctx = makeContext(dom, LIGHT_CFG, "https://example.com/");
  ctx.inject();
  const css = dom.document.querySelectorAll("style")[0].textContent;
  assert.match(css, /^@layer nds \{ :is\(\*, #nds-boost\)/, "id-level specificity inside the same layer");
});

test("a page that loaded without a Light or Force rule removes its override entirely", () => {
  const dom = makeDom();
  const ctx = makeContext(dom, AUTO_CFG, "https://example.com/");
  ctx.inject();
  ctx.storageChange(LIGHT_CFG);
  assert.strictEqual(dom.document.querySelectorAll("style").length, 1);
  ctx.storageChange(AUTO_CFG);
  assert.strictEqual(dom.document.querySelectorAll("style").length, 0);
});

test("a cross-origin frame never assumes a registered sheet (top-level pages only)", () => {
  const dom = makeDom();
  const ctx = makeContext(dom, LIGHT_CFG, "https://example.com/");
  ctx.context.top = {};
  ctx.inject();
  assert.strictEqual(dom.document.querySelectorAll("style").length, 1);
  ctx.storageChange(AUTO_CFG);
  assert.strictEqual(dom.document.querySelectorAll("style").length, 0);
});

test("smart-opt-out probes through the neutralizer when a registered sheet may apply", () => {
  const dom = makeDom();
  dom.document.readyState = "interactive";
  const ctx = makeContext(dom, LIGHT_CFG, "https://example.com/");
  ctx.inject();
  const style = dom.document.querySelectorAll("style")[0];
  const seen = [];
  ctx.context.getComputedStyle = () => {
    seen.push(style.textContent);
    return { colorScheme: "light dark" };
  };
  // Paused while open: smart-opt-out finds the page's own dark support behind the layer.
  ctx.storageChange({ ...LIGHT_CFG, enabled: false });
  assert.ok(seen.length > 0 && seen.every((t) => /revert-layer/.test(t)), "probe ran with NEUTRAL_CSS");
  assert.match(dom.document.querySelectorAll("style")[0].textContent, /revert-layer/);
  assert.strictEqual(dom.document.querySelectorAll("meta").length, 0);
});

test("a re-injected copy reuses the earlier copy's elements", () => {
  const dom = makeDom();
  const ctx = makeContext(dom, LIGHT_CFG, "https://example.com/");
  ctx.inject();
  ctx.inject();
  assert.strictEqual(dom.document.querySelectorAll("style").length, 1);
  assert.strictEqual(dom.document.querySelectorAll("meta").length, 1);
});

test("APPLY_CONFIG ignores unknown actions", () => {
  const dom = makeDom();
  const ctx = makeContext(dom, { enabled: true, mode: "blocklist", rules: {} }, "https://example.com/");
  ctx.inject();
  assert.strictEqual(dom.document.querySelectorAll("style").length, 0);
  ctx.apply("bogus");
  assert.strictEqual(dom.document.querySelectorAll("style").length, 0);
});

test("a config change that leaves this frame's action unchanged is not re-applied", () => {
  const dom = makeDom();
  const forceCfg = { enabled: true, mode: "blocklist", rules: { "example.com": "force" } };
  const ctx = makeContext(dom, forceCfg, "https://example.com/");
  ctx.inject();
  assert.strictEqual(ctx.observers.length, 1, "force-dark starts one observer");
  // Another site's rule changes, and the same action arrives again by message.
  ctx.storageChange({ ...forceCfg, rules: { ...forceCfg.rules, "other.example": "light" } });
  ctx.apply("force-dark");
  assert.strictEqual(ctx.observers.length, 1, "the observer was restarted for an unchanged action");
  // A change that does affect this frame is still applied.
  ctx.storageChange({ ...forceCfg, rules: { "example.com": "light" } });
  assert.match(dom.document.querySelectorAll("style")[0].textContent, /only light/);
});

function siteMeta(dom, content) {
  const meta = new FakeElement("meta");
  meta.setAttribute("name", "color-scheme");
  meta.setAttribute("content", content);
  dom.head.appendChild(meta);
  return meta;
}

const FORCE_CFG = { enabled: true, mode: "blocklist", rules: { "example.com": "force" } };
const AUTO_CFG = { enabled: true, mode: "blocklist", rules: {} };

test("a re-injected copy retires the earlier one: its force observer stops rewriting metas", () => {
  const dom = makeDom();
  const site = siteMeta(dom, "only light");
  const ctx = makeContext(dom, FORCE_CFG, "https://example.com/");
  ctx.inject();
  assert.strictEqual(site.getAttribute("content"), "light");
  const oldObserver = ctx.observers[0];

  // The user switched the site to Auto; a new copy is injected (install/update fallback).
  ctx.setStoredConfig(AUTO_CFG);
  ctx.inject();
  assert.strictEqual(oldObserver.disconnected, true, "the earlier copy's observer was disconnected");
  assert.strictEqual(site.getAttribute("content"), "only light", "the new copy restored the site meta");

  // A late mutation callback from the old observer must not suppress the meta again.
  oldObserver.callback([]);
  assert.strictEqual(site.getAttribute("content"), "only light");

  // Only the live copy answers messages.
  const answers = [];
  for (const fn of ctx.messageListeners) {
    fn({ type: "APPLY_CONFIG", action: "native-dark" }, { id: EXT_ID }, (r) => answers.push(r));
  }
  assert.strictEqual(answers.length, 1);
  assert.strictEqual(ctx.observers.length, 1, "native-dark starts no observer");
});

test("an orphaned copy (extension reloaded) tears down instead of rewriting site metas", () => {
  const dom = makeDom();
  const site = siteMeta(dom, "dark");
  const ctx = makeContext(dom, FORCE_CFG, "https://example.com/");
  ctx.inject();
  assert.strictEqual(site.getAttribute("content"), "light");
  assert.strictEqual(dom.document.querySelectorAll("style").length, 1);

  // Chrome clears chrome.runtime.id in a copy whose extension context was invalidated.
  ctx.context.chrome.runtime.id = undefined;
  site.setAttribute("content", "dark");
  ctx.observers[0].callback([]);
  assert.strictEqual(ctx.observers[0].disconnected, true);
  assert.strictEqual(site.getAttribute("content"), "dark", "the orphan no longer suppresses the meta");
  assert.strictEqual(dom.document.querySelectorAll("style").length, 0, "the orphan removed its override");
  ctx.storageChange(FORCE_CFG);
  assert.strictEqual(site.getAttribute("content"), "dark", "storage changes are ignored after teardown");
});

const ALLOW_CFG = { enabled: true, mode: "allowlist", rules: {} };

function stylesheetLink() {
  const link = new FakeElement("link");
  link.setAttribute("rel", "stylesheet");
  return link;
}

test("smart-opt-out drops its override when a late stylesheet declares native dark", () => {
  const dom = makeDom();
  dom.document.readyState = "loading";
  const ctx = makeContext(dom, ALLOW_CFG, "https://example.com/");
  ctx.inject();
  assert.match(dom.document.querySelectorAll("style")[0].textContent, /only light/);

  // Parsing ends before the external stylesheet arrives: still light.
  dom.document.readyState = "interactive";
  dom.document.fire("DOMContentLoaded");
  assert.strictEqual(dom.document.querySelectorAll("style").length, 1);

  // A non-stylesheet resource load does not trigger a check.
  ctx.style.colorScheme = "light dark";
  dom.document.fire("load", { target: new FakeElement("img") }, true);
  ctx.runTimers();
  assert.strictEqual(dom.document.querySelectorAll("style").length, 1);

  // Two stylesheets finish loading: one coalesced check finds dark and removes the override.
  dom.document.fire("load", { target: stylesheetLink() }, true);
  dom.document.fire("load", { target: stylesheetLink() }, true);
  ctx.runTimers();
  assert.strictEqual(dom.document.querySelectorAll("style").length, 0);
  assert.strictEqual(dom.document.querySelectorAll("meta").length, 0);
  assert.strictEqual(dom.document.listenerCount("load", true), 0, "listening stops once dark is found");
  assert.strictEqual(ctx.context.listenerCount("load"), 0);
});

test("smart-opt-out re-checks on window load and stops when the action changes", () => {
  const dom = makeDom();
  dom.document.readyState = "interactive";
  const ctx = makeContext(dom, ALLOW_CFG, "https://example.com/");
  ctx.inject();
  assert.strictEqual(dom.document.querySelectorAll("style").length, 1);

  ctx.style.colorScheme = "dark";
  ctx.context.fire("load");
  ctx.runTimers();
  assert.strictEqual(dom.document.querySelectorAll("style").length, 0);

  // A light page that switches to opt-out no longer listens at all.
  const dom2 = makeDom();
  dom2.document.readyState = "interactive";
  const ctx2 = makeContext(dom2, ALLOW_CFG, "https://example.com/");
  ctx2.inject();
  assert.strictEqual(dom2.document.listenerCount("load", true), 1);
  ctx2.apply("opt-out");
  assert.strictEqual(dom2.document.listenerCount("load", true), 0);
  assert.strictEqual(ctx2.context.listenerCount("load"), 0);
});

test("cleans up legacy pre-1.2 style and meta attributes left on already-open tabs", () => {
  const dom = makeDom();
  const legacyStyle = new FakeElement("style");
  legacyStyle.id = "__nds_color_scheme_style__";
  legacyStyle.setAttribute("data-nds", "1");
  legacyStyle.textContent = ":root { color-scheme: only light !important; }";
  dom.html.appendChild(legacyStyle);

  const legacyMeta = new FakeElement("meta");
  legacyMeta.setAttribute("name", "color-scheme");
  legacyMeta.setAttribute("content", "only light");
  legacyMeta.setAttribute("data-nds-injected", "1");
  dom.head.appendChild(legacyMeta);

  const site = new FakeElement("meta");
  site.setAttribute("name", "color-scheme");
  site.setAttribute("content", "light");
  site.setAttribute("data-nds-orig-content", "only light");
  dom.head.appendChild(site);

  const ctx = makeContext(dom, AUTO_CFG, "https://example.com/");
  ctx.inject();
  assert.strictEqual(dom.document.querySelectorAll("style").length, 0, "legacy style removed");
  assert.deepStrictEqual(dom.document.querySelectorAll("meta"), [site], "legacy injected meta removed");
  assert.strictEqual(site.getAttribute("content"), "only light", "site meta restored");
  assert.strictEqual(site.hasAttribute("data-nds-orig-content"), false, "legacy attr stripped");
  assertNoMarkers(dom.html);
});
