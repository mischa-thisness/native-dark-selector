/* Native-bridge state sync in background.js: what the worker reports to the host and how it
 * applies host commands. Run with: node --test tests/*.test.js */
"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { STORAGE_KEY, loadBackground, settle } = require("./helpers/background-harness.js");

/* A worker with the bridge granted, connected and acknowledged by the host. */
async function connectedBackground(config) {
  const bg = loadBackground({ grantedPermissions: ["nativeMessaging"] });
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

  // The user then marks a site Light in the popup, which writes chrome.storage.sync directly.
  await bg.chrome.storage.sync.set({
    [STORAGE_KEY]: { enabled: true, mode: "blocklist", rules: { "figma.com": "light" } }
  });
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
  assert.deepStrictEqual(bg.stored.sync[STORAGE_KEY], {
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
  assert.deepStrictEqual(bg.stored.sync[STORAGE_KEY].rules, { "figma.com": "light", "agent.example": "force" });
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
  assert.deepStrictEqual(bg.stored.sync[STORAGE_KEY], replaced.config);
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
  assert.strictEqual(bg.stored.sync[STORAGE_KEY], undefined);
});
