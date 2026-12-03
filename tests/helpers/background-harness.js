/* Loads background.js in a vm context with a mocked `chrome` object. Shared by the
 * background-*.test.js files; not a test file itself. */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..", "..");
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

/* options.grantedPermissions: permissions granted at load (e.g. ["nativeMessaging"]).
 * options.failSyncSet: chrome.storage.sync.set rejects (quota) while this is true.
 * options.tabs: open tabs ({ id, url, active }) returned by chrome.tabs.query. */
function loadBackground(options) {
  const opts = options || {};
  const stored = { sync: {}, local: {} };
  const created = [];
  const connectCalls = [];
  const ports = [];
  const events = {
    onMessage: makeEvent(),
    onInstalled: makeEvent(),
    onStartup: makeEvent(),
    storageChanged: makeEvent(),
    tabsActivated: makeEvent(),
    tabsUpdated: makeEvent(),
    tabsRemoved: makeEvent(),
    command: makeEvent(),
    permissionsAdded: makeEvent(),
    permissionsRemoved: makeEvent()
  };
  const granted = new Set(opts.grantedPermissions || []);
  const tabs = (opts.tabs || []).map((t) => ({ ...t }));
  const tabMessages = []; // { tabId, msg } for every chrome.tabs.sendMessage
  const actionCalls = []; // { method, details } for every chrome.action call
  const control = { failSyncSet: Boolean(opts.failSyncSet) };

  function storageArea(name) {
    return {
      async get(key) {
        return key in stored[name] ? { [key]: JSON.parse(JSON.stringify(stored[name][key])) } : {};
      },
      async set(obj) {
        if (name === "sync" && control.failSyncSet) {
          throw new Error("QUOTA_BYTES_PER_ITEM quota exceeded");
        }
        // Like Chrome: onChanged fires after the write, and only for values that changed.
        const changes = {};
        for (const [k, v] of Object.entries(obj)) {
          const before = stored[name][k];
          const after = JSON.parse(JSON.stringify(v));
          if (JSON.stringify(before) !== JSON.stringify(after)) {
            changes[k] = { oldValue: before, newValue: after };
          }
          stored[name][k] = after;
        }
        if (Object.keys(changes).length) {
          setTimeout(() => {
            for (const fn of events.storageChanged.listeners) fn(changes, name);
          }, 0);
        }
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
        const port = {
          onMessage: makeEvent(),
          onDisconnect: makeEvent(),
          posted: [],
          postMessage(msg) {
            port.posted.push(JSON.parse(JSON.stringify(msg)));
          },
          disconnect() {},
          /* Deliver a host -> extension message; resolves when every listener has finished. */
          deliver(msg) {
            return Promise.all(port.onMessage.listeners.map((fn) => fn(msg)));
          }
        };
        ports.push(port);
        return port;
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
      async query(q) {
        const query = q || {};
        return tabs.filter((t) => query.active === undefined || Boolean(t.active) === query.active);
      },
      async get(tabId) {
        const tab = tabs.find((t) => t.id === tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}`);
        return tab;
      },
      async sendMessage(tabId, msg) {
        tabMessages.push({ tabId, msg: JSON.parse(JSON.stringify(msg)) });
        return { ok: true };
      },
      async reload() {},
      async create(props) {
        created.push(props.url);
        return { id: 1, url: props.url };
      },
      onActivated: events.tabsActivated,
      onUpdated: events.tabsUpdated,
      onRemoved: events.tabsRemoved
    },
    commands: { onCommand: events.command },
    action: Object.fromEntries(
      ["setIcon", "setBadgeText", "setBadgeBackgroundColor", "setBadgeTextColor", "setTitle"].map((method) => [
        method,
        async (details) => {
          actionCalls.push({ method, details });
        }
      ])
    ),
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
    chrome,
    stored,
    created,
    connectCalls,
    ports,
    events,
    tabs,
    tabMessages,
    actionCalls,
    granted,
    control,
    syncConnectNative,
    send
  };
}

/* Let pending promise chains (permission checks, storage reads, onChanged) settle. */
function settle() {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

module.exports = { ROOT, EXT_ID, EXT_ORIGIN, STORAGE_KEY, loadBackground, settle };
