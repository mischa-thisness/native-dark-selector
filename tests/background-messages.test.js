/* Loads background.js in a vm context with a mocked `chrome` object and checks how the
 * service worker's runtime.onMessage handler treats senders. Run with: node --test tests/ */
"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const EXT_ID = "abcdefghijklmnopabcdefghijklmnop";
const EXT_ORIGIN = `chrome-extension://${EXT_ID}/`;
const STORAGE_KEY = require(path.join(ROOT, "shared.js")).STORAGE_KEY;

function makeEvent() {
  const listeners = [];
  return {
    listeners,
    addListener(fn) {
      listeners.push(fn);
    }
  };
}

function loadBackground(options) {
  const opts = options || {};
  const stored = { sync: {}, local: {} };
  const created = [];
  const connectCalls = [];
  const events = {
    onMessage: makeEvent(),
    onInstalled: makeEvent(),
    onStartup: makeEvent(),
    storageChanged: makeEvent(),
    tabsActivated: makeEvent(),
    tabsUpdated: makeEvent(),
    command: makeEvent(),
    permissionsAdded: makeEvent(),
    permissionsRemoved: makeEvent()
  };
  const granted = new Set(opts.grantedPermissions || []);

  function storageArea(name) {
    return {
      async get(key) {
        return key in stored[name] ? { [key]: stored[name][key] } : {};
      },
      async set(obj) {
        Object.assign(stored[name], obj);
      }
    };
  }

  const runtime = {
    id: EXT_ID,
    lastError: undefined,
    getURL: (p) => EXT_ORIGIN + p,
    getManifest: () => ({ version: "0.0.0-test" }),
    onMessage: events.onMessage,
    onInstalled: events.onInstalled,
    onStartup: events.onStartup
  };
  // Chrome only exposes connectNative while the nativeMessaging permission is granted.
  function syncConnectNative() {
    if (granted.has("nativeMessaging")) {
      runtime.connectNative = (name) => {
        connectCalls.push(name);
        return {
          onMessage: makeEvent(),
          onDisconnect: makeEvent(),
          postMessage() {},
          disconnect() {}
        };
      };
    } else {
      delete runtime.connectNative;
    }
  }
  syncConnectNative();

  const chrome = {
    runtime,
    storage: {
      sync: storageArea("sync"),
      local: storageArea("local"),
      onChanged: events.storageChanged
    },
    tabs: {
      async query() {
        return [];
      },
      async create(props) {
        created.push(props.url);
        return { id: 1, url: props.url };
      },
      onActivated: events.tabsActivated,
      onUpdated: events.tabsUpdated
    },
    commands: { onCommand: events.command },
    action: {
      async setIcon() {},
      async setBadgeText() {},
      async setBadgeBackgroundColor() {},
      async setBadgeTextColor() {},
      async setTitle() {}
    },
    permissions: {
      async contains(req) {
        return (req.permissions || []).every((p) => granted.has(p));
      },
      onAdded: events.permissionsAdded,
      onRemoved: events.permissionsRemoved
    }
  };

  const context = {
    chrome,
    console,
    crypto: { randomUUID: () => "00000000-0000-4000-8000-000000000000" },
    setTimeout,
    clearTimeout,
    URL
  };
  context.globalThis = context;
  context.importScripts = (...files) => {
    for (const f of files) {
      vm.runInContext(fs.readFileSync(path.join(ROOT, f), "utf8"), context, { filename: f });
    }
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(ROOT, "background.js"), "utf8"), context, {
    filename: "background.js"
  });

  /* Dispatch one runtime message; resolves with the response, or undefined when ignored. */
  function send(msg, sender) {
    return new Promise((resolve) => {
      let answered = false;
      let keepOpen = false;
      const reply = (resp) => {
        answered = true;
        // Message passing serializes the reply; this also drops the vm realm's prototypes.
        resolve(resp === undefined ? null : JSON.parse(JSON.stringify(resp)));
      };
      for (const fn of events.onMessage.listeners) {
        if (fn(msg, sender, reply) === true) keepOpen = true;
      }
      // A listener that neither answered nor returned true has ignored the message.
      if (!answered && !keepOpen) resolve(undefined);
    });
  }

  return {
    stored,
    created,
    connectCalls,
    events,
    granted,
    syncConnectNative,
    send
  };
}

const POPUP_SENDER = { id: EXT_ID, url: EXT_ORIGIN + "popup.html", origin: EXT_ORIGIN.slice(0, -1) };
const CONTENT_SENDER = {
  id: EXT_ID,
  url: "https://ads.example.net/frame.html",
  frameId: 7,
  tab: { id: 3, url: "https://docs.example.com/page?q=secret" }
};

test("OPEN_CHROME_URL opens the two allowlisted pages for the popup", async () => {
  const bg = loadBackground();
  const ok = await bg.send({ type: "OPEN_CHROME_URL", url: "chrome://flags/#enable-force-dark" }, POPUP_SENDER);
  assert.deepStrictEqual(ok, { ok: true });
  await bg.send({ type: "OPEN_CHROME_URL", url: "chrome://extensions/shortcuts" }, POPUP_SENDER);
  assert.deepStrictEqual(bg.created, ["chrome://flags/#enable-force-dark", "chrome://extensions/shortcuts"]);
});

test("OPEN_CHROME_URL refuses other chrome:// pages, even from the popup", async () => {
  const bg = loadBackground();
  const resp = await bg.send({ type: "OPEN_CHROME_URL", url: "chrome://settings/passwords" }, POPUP_SENDER);
  assert.strictEqual(resp && resp.ok, false);
  assert.deepStrictEqual(bg.created, []);
});

test("OPEN_CHROME_URL, RECONNECT_BRIDGE and GET_BRIDGE_STATUS ignore content scripts", async () => {
  const bg = loadBackground({ grantedPermissions: ["nativeMessaging"] });
  const before = bg.connectCalls.length;
  assert.strictEqual(
    await bg.send({ type: "OPEN_CHROME_URL", url: "chrome://flags/#enable-force-dark" }, CONTENT_SENDER),
    undefined
  );
  assert.strictEqual(await bg.send({ type: "RECONNECT_BRIDGE" }, CONTENT_SENDER), undefined);
  assert.strictEqual(await bg.send({ type: "GET_BRIDGE_STATUS" }, CONTENT_SENDER), undefined);
  assert.deepStrictEqual(bg.created, []);
  assert.strictEqual(bg.connectCalls.length, before);
});

test("popup-only messages also reject a spoofed popup URL from a tab or another extension", async () => {
  const bg = loadBackground();
  const inTab = { ...POPUP_SENDER, tab: { id: 9, url: EXT_ORIGIN + "popup.html" } };
  const otherExt = { ...POPUP_SENDER, id: "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz" };
  const otherPage = { ...POPUP_SENDER, url: EXT_ORIGIN + "evil.html" };
  for (const sender of [inTab, otherExt, otherPage]) {
    assert.strictEqual(
      await bg.send({ type: "OPEN_CHROME_URL", url: "chrome://extensions/shortcuts" }, sender),
      undefined
    );
  }
  assert.deepStrictEqual(bg.created, []);
});

test("GET_TOP_HOST returns only the top hostname and its resolved action", async () => {
  const bg = loadBackground();
  bg.stored.sync[STORAGE_KEY] = {
    enabled: true,
    mode: "blocklist",
    rules: { "example.com": "light", "other.org": "force" }
  };
  const resp = await bg.send({ type: "GET_TOP_HOST" }, CONTENT_SENDER);
  assert.deepStrictEqual(resp, { hostname: "docs.example.com", action: "opt-out" });
  assert.ok(!("config" in resp));
});

test("GET_TOP_HOST needs a tab sender", async () => {
  const bg = loadBackground();
  assert.strictEqual(await bg.send({ type: "GET_TOP_HOST" }, POPUP_SENDER), undefined);
});
