/* Native-bridge state sync in background.js: what the worker reports to the host and how it
 * applies host commands. Run with: node --test tests/*.test.js */
"use strict";

const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const { ROOT, STORAGE_KEY, loadBackground, settle, storedConfig } = require("./helpers/background-harness.js");

const NDS = require(path.join(ROOT, "shared.js"));

/* A worker with the bridge granted, connected and acknowledged by the host. */
async function connectedBackground(config, options) {
  const bg = loadBackground({ grantedPermissions: ["nativeMessaging"], ...(options || {}) });
  if (config) bg.stored.sync[STORAGE_KEY] = config;
  await settle();
  assert.strictEqual(bg.ports.length, 1);
  const port = bg.ports[0];
  await port.deliver({ type: "hello_ack", serverUrl: null, httpListening: false });
  port.posted.length = 0;
  let reqSeq = 0;
  /* Send one command as the host does and resolve with its command_result. */
  async function command(name, payload) {
    reqSeq += 1;
    const reqId = `req-${reqSeq}`;
    await port.deliver({ type: "command", reqId, command: name, payload: payload || {} });
    return port.posted.find((m) => m.type === "command_result" && m.reqId === reqId);
  }
  return { bg, port, command };
}

function stateSyncs(port) {
  return port.posted.filter((m) => m.type === "state_sync");
}

test("a no-op native command does not stop the next user change from reaching the host", async () => {
  const { bg, port, command } = await connectedBackground({ enabled: true, mode: "blocklist", rules: {} });
  // Already enabled: Chrome fires no storage.onChanged for this write.
  const res = await command("set_paused", { paused: false });
  assert.strictEqual(res.ok, true);
  await settle();

  // Then a change synced from another device lands in chrome.storage.sync.
  await bg.chrome.storage.sync.set(
    NDS.configToStorage({ enabled: true, mode: "blocklist", rules: { "figma.com": "light" } })
  );
  await settle();

  const syncs = stateSyncs(port);
  assert.ok(syncs.length >= 1, "the user's change was never sent to the host");
  assert.deepStrictEqual(syncs[syncs.length - 1].config.rules, { "figma.com": "light" });
});

test("a native command that changes storage is also reported with state_sync", async () => {
  const { port, command } = await connectedBackground({ enabled: true, mode: "blocklist", rules: {} });
  const res = await command("set_site_mode", { host: "example.com", rule: "light" });
  assert.strictEqual(res.ok, true);
  await settle();
  const syncs = stateSyncs(port);
  assert.strictEqual(syncs.length, 1);
  assert.deepStrictEqual(syncs[0].config.rules, { "example.com": "light" });
});

test("a rejected storage write does not swallow the next change either", async () => {
  const { bg, port, command } = await connectedBackground({ enabled: true, mode: "blocklist", rules: {} });
  bg.control.failSyncSet = true;
  const failed = await command("set_site_mode", { host: "a.example", rule: "dark" });
  assert.strictEqual(failed.ok, false);
  bg.control.failSyncSet = false;

  await command("set_site_mode", { host: "b.example", rule: "force" });
  await settle();
  const syncs = stateSyncs(port);
  assert.strictEqual(syncs.length, 1);
  assert.deepStrictEqual(syncs[0].config.rules, { "b.example": "force" });
});

const POPUP_SENDER = {
  id: "abcdefghijklmnopabcdefghijklmnop",
  url: "chrome-extension://abcdefghijklmnopabcdefghijklmnop/popup.html"
};

test("concurrent native commands are applied one at a time and keep every change", async () => {
  const { bg, port } = await connectedBackground({ enabled: true, mode: "blocklist", rules: {} });
  // Delivered without waiting, as parallel agent tool calls arrive on the port.
  await Promise.all([
    port.deliver({ type: "command", reqId: "a", command: "set_site_mode", payload: { host: "a.com", rule: "light" } }),
    port.deliver({ type: "command", reqId: "b", command: "set_site_mode", payload: { host: "b.com", rule: "dark" } }),
    port.deliver({ type: "command", reqId: "c", command: "set_paused", payload: { paused: true } })
  ]);
  const results = port.posted.filter((m) => m.type === "command_result");
  assert.deepStrictEqual(results.map((r) => r.ok), [true, true, true]);
  assert.deepStrictEqual(storedConfig(bg), {
    enabled: false,
    mode: "blocklist",
    rules: { "a.com": "light", "b.com": "dark" }
  });
});

test("a popup edit and a native command at the same time both survive", async () => {
  const { bg, port } = await connectedBackground({ enabled: true, mode: "blocklist", rules: {} });
  const [popupResp] = await Promise.all([
    bg.send({ type: "UPDATE_CONFIG", patch: { rules: { "figma.com": "light" } } }, POPUP_SENDER),
    port.deliver({ type: "command", reqId: "x", command: "set_site_mode", payload: { host: "agent.example", rule: "force" } })
  ]);
  assert.strictEqual(popupResp.ok, true);
  assert.deepStrictEqual(storedConfig(bg).rules, { "figma.com": "light", "agent.example": "force" });
});

test("UPDATE_CONFIG applies enabled, mode, rule and replace patches to the current config", async () => {
  const bg = loadBackground();
  bg.stored.sync[STORAGE_KEY] = { enabled: true, mode: "blocklist", rules: { "keep.example": "dark", "drop.example": "light" } };
  await bg.send({ type: "UPDATE_CONFIG", patch: { enabled: false } }, POPUP_SENDER);
  await bg.send({ type: "UPDATE_CONFIG", patch: { mode: "allowlist" } }, POPUP_SENDER);
  const resp = await bg.send(
    { type: "UPDATE_CONFIG", patch: { rules: { "drop.example": "auto", "https://New.Example/x": "force", "bad.example": "nope" } } },
    POPUP_SENDER
  );
  assert.deepStrictEqual(resp.config, {
    enabled: false,
    mode: "allowlist",
    rules: { "keep.example": "dark", "new.example": "force" }
  });
  const replaced = await bg.send(
    { type: "UPDATE_CONFIG", patch: { replace: { enabled: true, mode: "blocklist", rules: { "only.example": "light" } } } },
    POPUP_SENDER
  );
  assert.deepStrictEqual(replaced.config.rules, { "only.example": "light" });
  assert.deepStrictEqual(storedConfig(bg), replaced.config);
});

test("UPDATE_CONFIG reports a rejected write and is refused for content scripts", async () => {
  const bg = loadBackground();
  bg.control.failSyncSet = true;
  const failed = await bg.send({ type: "UPDATE_CONFIG", patch: { enabled: false } }, POPUP_SENDER);
  assert.strictEqual(failed.ok, false);
  assert.match(failed.error, /quota/i);
  bg.control.failSyncSet = false;
  const contentSender = { id: POPUP_SENDER.id, url: "https://example.com/", tab: { id: 4, url: "https://example.com/" } };
  assert.strictEqual(await bg.send({ type: "UPDATE_CONFIG", patch: { enabled: false } }, contentSender), undefined);
  assert.deepStrictEqual(Object.keys(bg.stored.sync), [], "nothing was written");
});

const THREE_TABS = [
  { id: 1, url: "https://active.example/page", active: true },
  { id: 2, url: "https://other.example/", active: false },
  { id: 3, url: "https://third.example/", active: false }
];

function badgedTabIds(bg) {
  return [...new Set(bg.actionCalls.map((c) => c.details.tabId))].sort();
}

test("a native command answers after the write, without messaging every tab", async () => {
  const { bg, port, command } = await connectedBackground(
    { enabled: true, mode: "blocklist", rules: {} },
    { tabs: THREE_TABS }
  );
  bg.actionCalls.length = 0;
  const res = await command("set_site_mode", { host: "other.example", rule: "light" });
  assert.strictEqual(res.ok, true);
  assert.deepStrictEqual(res.result.config.rules, { "other.example": "light" });
  await settle();
  // Content scripts apply the change from their own storage.onChanged listener.
  assert.deepStrictEqual(bg.tabMessages, []);
  // Only the active tab is re-badged; the others are re-badged when they are activated.
  assert.deepStrictEqual(badgedTabIds(bg), [1]);
  assert.strictEqual(stateSyncs(port).length, 1);
});

test("a popup change re-badges only active tabs and sends no APPLY_CONFIG", async () => {
  const bg = loadBackground({ tabs: THREE_TABS });
  bg.stored.sync[STORAGE_KEY] = { enabled: true, mode: "blocklist", rules: {} };
  await settle();
  bg.actionCalls.length = 0;
  const resp = await bg.send({ type: "UPDATE_CONFIG", patch: { enabled: false } }, POPUP_SENDER);
  assert.strictEqual(resp.ok, true);
  await settle();
  assert.deepStrictEqual(bg.tabMessages, []);
  assert.deepStrictEqual(badgedTabIds(bg), [1]);
});

test("install or update still pushes the resolved action to every open tab", async () => {
  const bg = loadBackground({ tabs: THREE_TABS });
  bg.stored.sync[STORAGE_KEY] = { enabled: true, mode: "blocklist", rules: { "other.example": "light" } };
  await Promise.all(bg.events.onInstalled.listeners.map((fn) => fn({ reason: "update" })));
  const byTab = Object.fromEntries(bg.tabMessages.map((m) => [m.tabId, m.msg.action]));
  assert.deepStrictEqual(byTab, { 1: "native-dark", 2: "opt-out", 3: "native-dark" });
});

test("install injects the content script only into tabs where none is listening", async () => {
  const bg = loadBackground({
    tabs: [
      { id: 1, url: "https://a.example/", active: true },
      // Open before install: no content script answers.
      { id: 2, url: "https://b.example/", sendMessageError: "Could not establish connection. Receiving end does not exist." },
      // Mid-navigation: a content script exists but the port closed; injecting would duplicate it.
      { id: 3, url: "https://c.example/", sendMessageError: "The message port closed before a response was received." },
      // Not a web page: never injected.
      { id: 4, url: "file:///tmp/x.html", sendMessageError: "Could not establish connection. Receiving end does not exist." }
    ]
  });
  await Promise.all(bg.events.onInstalled.listeners.map((fn) => fn({ reason: "install" })));
  assert.deepStrictEqual(bg.injections, [
    { target: { tabId: 2, allFrames: true }, files: ["shared.js", "content.js"] }
  ]);
});

test("badges are skipped when unchanged, re-applied on a new page load, and use 16/32 px icons", async () => {
  const bg = loadBackground({ tabs: THREE_TABS });
  bg.stored.sync[STORAGE_KEY] = { enabled: true, mode: "blocklist", rules: {} };
  const activate = () => Promise.all(bg.events.tabsActivated.listeners.map((fn) => fn({ tabId: 2 })));
  const update = (changeInfo) =>
    Promise.all(bg.events.tabsUpdated.listeners.map((fn) => fn(2, changeInfo, THREE_TABS[1])));

  await activate();
  const first = bg.actionCalls.filter((c) => c.details.tabId === 2);
  assert.strictEqual(first.length, 5);
  const icon = first.find((c) => c.method === "setIcon").details;
  assert.deepStrictEqual(Object.keys(icon.path || icon.imageData).sort(), ["16", "32"]);

  bg.actionCalls.length = 0;
  await activate();
  await update({ url: "https://other.example/next" }); // same host: same badge
  assert.deepStrictEqual(bg.actionCalls, [], "an unchanged badge was set again");

  await update({ status: "loading" }); // a new document resets per-tab action state
  assert.strictEqual(bg.actionCalls.length, 5);

  bg.actionCalls.length = 0;
  for (const fn of bg.events.tabsRemoved.listeners) fn(2);
  await activate();
  assert.strictEqual(bg.actionCalls.length, 5, "a closed tab's badge key was kept");
});

test("a native command over the rule limit is refused with rule_limit and writes nothing", async () => {
  const rules = {};
  for (let i = 0; i < 2000; i++) rules[`site${i}.example`] = "dark";
  const { bg, command } = await connectedBackground({ enabled: true, mode: "blocklist", rules });
  const res = await command("set_site_mode", { host: "one-more.example", rule: "light" });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.result.error, "rule_limit");
  assert.match(res.result.message, /Too many site rules \(2001\)/);
  assert.strictEqual(Object.keys(storedConfig(bg).rules).length, 2000);
});

test("a write Chrome refuses is reported as storage_write_failed with a readable message", async () => {
  const { bg, command } = await connectedBackground({ enabled: true, mode: "blocklist", rules: {} });
  bg.control.failSyncSet = true;
  const res = await command("set_site_mode", { host: "a.example", rule: "dark" });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.result.error, "storage_write_failed");
  assert.match(res.result.message, /^Storage quota exceeded \(1 rule\): /);
});

test("a keyboard shortcut whose write fails marks the active tab instead of rejecting unhandled", async () => {
  const bg = loadBackground({ tabs: [{ id: 7, url: "https://site.example/", active: true }] });
  bg.stored.sync[STORAGE_KEY] = { enabled: true, mode: "blocklist", rules: {} };
  await settle();
  bg.control.failSyncSet = true;
  bg.actionCalls.length = 0;
  for (const command of ["toggle-site", "toggle-global"]) {
    const results = bg.events.command.listeners.map((fn) => fn(command));
    await Promise.all(results); // must resolve, not reject
  }
  const texts = bg.actionCalls.filter((c) => c.method === "setBadgeText").map((c) => c.details.text);
  assert.deepStrictEqual(texts, ["!", "!"]);
  const title = bg.actionCalls.find((c) => c.method === "setTitle").details.title;
  assert.match(title, /Could not save: Storage quota exceeded/);
  assert.deepStrictEqual(storedConfig(bg), { enabled: true, mode: "blocklist", rules: {} });
});

/* Records every chrome.storage.sync.set call the worker makes. */
function countSyncSets(bg) {
  const calls = [];
  const original = bg.chrome.storage.sync.set;
  bg.chrome.storage.sync.set = (items) => {
    calls.push(Object.keys(items).sort());
    return original(items);
  };
  return calls;
}

test("install migrates the legacy single item to the sharded layout and keeps every rule", async () => {
  const legacy = { enabled: false, mode: "allowlist", rules: { "a.example": "dark", "b.example": "light" } };
  const bg = loadBackground();
  bg.stored.sync[STORAGE_KEY] = legacy;
  await Promise.all(bg.events.onInstalled.listeners.map((fn) => fn({ reason: "update" })));
  assert.strictEqual(bg.stored.sync[STORAGE_KEY], undefined, "the legacy item is removed");
  assert.deepStrictEqual(bg.stored.sync[NDS.META_STORAGE_KEY], { v: 2, enabled: false, mode: "allowlist" });
  assert.deepStrictEqual(storedConfig(bg), legacy);
});

test("a burst of native commands is written once, and an edit rewrites only its shard", async () => {
  const { bg, port, command } = await connectedBackground({ enabled: true, mode: "blocklist", rules: { "keep.example": "dark" } });
  await command("set_paused", { paused: false }); // migrate first
  const sets = countSyncSets(bg);
  const hosts = Array.from({ length: 20 }, (_, i) => `burst${i}.example`);
  await Promise.all(
    hosts.map((host, i) =>
      port.deliver({ type: "command", reqId: `b${i}`, command: "set_site_mode", payload: { host, rule: "light" } })
    )
  );
  const results = port.posted.filter((m) => m.type === "command_result" && m.reqId.startsWith("b"));
  assert.strictEqual(results.length, 20);
  assert.ok(results.every((r) => r.ok));
  assert.strictEqual(sets.length, 1, `expected one write, got ${sets.length}`);
  assert.ok(!sets[0].includes(NDS.META_STORAGE_KEY), "settings did not change, so meta is not rewritten");
  assert.strictEqual(Object.keys(storedConfig(bg).rules).length, 21);

  sets.length = 0;
  await command("set_site_mode", { host: "keep.example", rule: "force" });
  const shard = NDS.RULE_SHARD_PREFIX + NDS.ruleShardIndex("keep.example").toString(16).padStart(2, "0");
  assert.deepStrictEqual(sets, [[shard]]);
});

test("a rule synced from another device while a write is pending is kept", async () => {
  const { bg, command } = await connectedBackground({ enabled: true, mode: "blocklist", rules: {} });
  await command("set_paused", { paused: false }); // migrate first
  const pending = command("set_site_mode", { host: "local.example", rule: "light" });
  await settle(); // staged, not yet written
  const remote = NDS.configToStorage({ enabled: true, mode: "blocklist", rules: { "remote.example": "dark" } });
  const shard = NDS.RULE_SHARD_PREFIX + NDS.ruleShardIndex("remote.example").toString(16).padStart(2, "0");
  await bg.chrome.storage.sync.set({ [shard]: remote[shard] });
  const res = await pending;
  assert.strictEqual(res.ok, true);
  assert.deepStrictEqual(storedConfig(bg).rules, { "local.example": "light", "remote.example": "dark" });
});

test("a legacy-item write from an older extension on another device is adopted as an edit", async () => {
  const bg = loadBackground();
  bg.stored.sync[STORAGE_KEY] = { enabled: true, mode: "blocklist", rules: { "a.example": "dark", "b.example": "light" } };
  await Promise.all(bg.events.onInstalled.listeners.map((fn) => fn({ reason: "update" })));
  assert.strictEqual(bg.stored.sync[STORAGE_KEY], undefined);
  // The old version saw no legacy item any more and saved its own edit from the defaults.
  await bg.chrome.storage.sync.set({ [STORAGE_KEY]: { enabled: true, mode: "blocklist", rules: { "old-device.example": "force" } } });
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.deepStrictEqual(storedConfig(bg).rules, { "a.example": "dark", "b.example": "light", "old-device.example": "force" });
  assert.strictEqual(bg.stored.sync[STORAGE_KEY], undefined, "the legacy item is removed again");
});

test("onInstalled applies a fresh pending popup patch after stale-worker reload and clears it", async () => {
  const bg = loadBackground({ tabs: [{ id: 1, url: "https://news.ycombinator.com/", active: true }] });
  bg.stored.sync[STORAGE_KEY] = { enabled: true, mode: "blocklist", rules: { "keep.example": "light" } };
  bg.stored.local.nds_pending_popup_patch = { patch: { enabled: false }, ts: Date.now() };
  await Promise.all(bg.events.onInstalled.listeners.map((fn) => fn({ reason: "update" })));
  assert.strictEqual(bg.stored.local.nds_pending_popup_patch, undefined, "pending patch was consumed");
  assert.deepStrictEqual(storedConfig(bg), {
    enabled: false,
    mode: "blocklist",
    rules: { "keep.example": "light" }
  });
  const sent = bg.tabMessages.find((m) => m.tabId === 1);
  assert.strictEqual(sent && sent.msg.action, "smart-opt-out");
});

test("onInstalled discards an expired pending popup patch", async () => {
  const bg = loadBackground();
  bg.stored.sync[STORAGE_KEY] = { enabled: true, mode: "blocklist", rules: {} };
  bg.stored.local.nds_pending_popup_patch = { patch: { enabled: false }, ts: Date.now() - 60000 };
  await Promise.all(bg.events.onInstalled.listeners.map((fn) => fn({ reason: "update" })));
  assert.strictEqual(bg.stored.local.nds_pending_popup_patch, undefined, "expired patch was removed");
  assert.strictEqual(storedConfig(bg).enabled, true, "expired patch was not applied");
});
