/* Native-bridge connection lifecycle in background.js: "connecting" until hello_ack, growing
 * reconnect backoff, and a stop after repeated startup failures. Run with: node --test tests/ */
"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { loadBackground, settle } = require("./helpers/background-harness.js");

const POPUP_SENDER = {
  id: "abcdefghijklmnopabcdefghijklmnop",
  url: "chrome-extension://abcdefghijklmnopabcdefghijklmnop/popup.html"
};

/* Close a port the way Chrome does when the host process ends. */
function hostExits(bg, port, message) {
  bg.chrome.runtime.lastError = { message };
  for (const fn of port.onDisconnect.listeners) fn();
  bg.chrome.runtime.lastError = undefined;
}

async function status(bg) {
  return bg.send({ type: "GET_BRIDGE_STATUS" }, POPUP_SENDER);
}

test("the bridge is 'connecting' until hello_ack, not optimistically connected", async () => {
  const bg = loadBackground({ grantedPermissions: ["nativeMessaging"], fakeTimers: true });
  await settle();
  assert.strictEqual(bg.ports.length, 1);
  assert.strictEqual((await status(bg)).status, "connecting");
  await bg.ports[0].deliver({ type: "hello_ack", serverUrl: "http://127.0.0.1:18435/mcp", httpListening: true });
  assert.strictEqual((await status(bg)).status, "connected");
});

test("a host that exits at startup is retried with growing delays, then left alone", async () => {
  const bg = loadBackground({ grantedPermissions: ["nativeMessaging"], fakeTimers: true });
  await settle();
  const delays = [];
  for (let i = 0; i < 4; i += 1) {
    hostExits(bg, bg.ports[bg.ports.length - 1], "Native host has exited.");
    assert.strictEqual((await status(bg)).status, "disconnected");
    assert.strictEqual(bg.timers.pending.length, 1, "exactly one retry is scheduled");
    delays.push(await bg.timers.runNext());
    await settle();
  }
  assert.deepStrictEqual(delays, [2000, 5000, 15000, 60000]);
  assert.strictEqual(bg.ports.length, 5);

  hostExits(bg, bg.ports[4], "Native host has exited.");
  const info = await status(bg);
  assert.strictEqual(info.status, "error");
  assert.match(info.lastError, /Native host has exited/);
  assert.deepStrictEqual(bg.timers.pending, [], "a retry is still scheduled after the stop");
  await settle();
  assert.ok(bg.stored.session.nds_bridge_halt, "the stop is not kept for the next worker");
});

test("a new service worker in the same browser session does not relaunch a halted host", async () => {
  const bg = loadBackground({ grantedPermissions: ["nativeMessaging"], fakeTimers: true });
  // Written by the worker that gave up, before this one woke up.
  bg.stored.session.nds_bridge_halt = { error: "Native host has exited.", at: "2026-01-01T00:00:00Z" };
  await settle();
  assert.strictEqual(bg.ports.length, 0);
  const info = await status(bg);
  assert.strictEqual(info.status, "error");
  assert.match(info.lastError, /Native host has exited/);
});

test("an MCP click after the stop retries at once and reports the real outcome", async () => {
  const bg = loadBackground({ grantedPermissions: ["nativeMessaging"], fakeTimers: true });
  bg.stored.session.nds_bridge_halt = { error: "Native host has exited." };
  await settle();
  assert.strictEqual(bg.ports.length, 0);

  const reply = bg.send({ type: "RECONNECT_BRIDGE" }, POPUP_SENDER);
  await settle();
  assert.strictEqual(bg.ports.length, 1, "the click did not relaunch the host");
  assert.strictEqual(bg.stored.session.nds_bridge_halt, undefined);
  await bg.ports[0].deliver({ type: "hello_ack", serverUrl: null, httpListening: false });
  assert.strictEqual((await reply).status, "connected");
});

test("RECONNECT_BRIDGE answers with the disconnect when the host fails, not a guess", async () => {
  const bg = loadBackground({ grantedPermissions: ["nativeMessaging"], fakeTimers: true });
  await settle();
  hostExits(bg, bg.ports[0], "Native host has exited.");
  const reply = bg.send({ type: "RECONNECT_BRIDGE" }, POPUP_SENDER);
  await settle();
  assert.strictEqual(bg.ports.length, 2);
  // The forced retry replaced the scheduled one instead of adding a second launch later; what
  // is left is RECONNECT_BRIDGE's own 5 s reply timeout.
  assert.deepStrictEqual(bg.timers.pending.map((t) => t.delay), [5000]);
  hostExits(bg, bg.ports[1], "Native host has exited.");
  const info = await reply;
  assert.strictEqual(info.status, "disconnected");
  assert.match(info.lastError, /exited/);
});

test("an unstartable launcher stops the retries at once", async () => {
  const bg = loadBackground({ grantedPermissions: ["nativeMessaging"], fakeTimers: true });
  await settle();
  hostExits(bg, bg.ports[0], "Failed to start native messaging host.");
  const info = await status(bg);
  assert.strictEqual(info.status, "error");
  assert.deepStrictEqual(bg.timers.pending, []);
});

test("a missing host registration is reported as not installed without retries", async () => {
  const bg = loadBackground({ grantedPermissions: ["nativeMessaging"], fakeTimers: true });
  await settle();
  hostExits(bg, bg.ports[0], "Specified native messaging host not found.");
  assert.strictEqual((await status(bg)).status, "not_installed");
  assert.deepStrictEqual(bg.timers.pending, []);
});

test("hello announces the protocol version and a host without the field is accepted as protocol 1", async () => {
  const bg = loadBackground({ grantedPermissions: ["nativeMessaging"], fakeTimers: true });
  await settle();
  const hello = bg.ports[0].posted.find((m) => m.type === "hello");
  assert.ok(hello, "no hello was sent");
  assert.strictEqual(hello.protocol, 1);
  await bg.ports[0].deliver({ type: "hello_ack", hostVersion: "1.1.0", serverUrl: null, httpListening: false });
  const info = await status(bg);
  assert.strictEqual(info.status, "connected");
  assert.strictEqual(info.hostProtocol, 1);
  assert.strictEqual(info.hostVersion, "1.1.0");
});

test("a host speaking another protocol is dropped, not retried, and gets no commands run", async () => {
  const bg = loadBackground({ grantedPermissions: ["nativeMessaging"], fakeTimers: true });
  await settle();
  const port = bg.ports[0];
  await port.deliver({ type: "hello_ack", protocol: 2, hostVersion: "9.0.0", serverUrl: null });
  const info = await status(bg);
  assert.strictEqual(info.status, "incompatible");
  assert.match(info.lastError, /9\.0\.0.*protocol 2.*protocol 1/);
  assert.strictEqual(port.disconnected, true, "the incompatible port was left open");
  assert.deepStrictEqual(bg.timers.pending, [], "an incompatible host is relaunched");
  await settle();
  assert.strictEqual(bg.stored.session.nds_bridge_halt.status, "incompatible");

  port.posted.length = 0;
  await port.deliver({ type: "command", reqId: "x", command: "set_paused", payload: { paused: true } });
  assert.deepStrictEqual(port.posted, [], "a command from the dropped port was executed");

  // A host that refused our hello (protocolOk false) is treated the same way after a retry.
  const reply = bg.send({ type: "RECONNECT_BRIDGE" }, POPUP_SENDER);
  await settle();
  assert.strictEqual(bg.ports.length, 2);
  await bg.ports[1].deliver({ type: "hello_ack", protocol: 1, protocolOk: false, hostVersion: "1.1.0" });
  assert.strictEqual((await reply).status, "incompatible");
});
