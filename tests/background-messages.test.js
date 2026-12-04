/* Loads background.js in a vm context with a mocked `chrome` object and checks how the
 * service worker's runtime.onMessage handler treats senders. Run with: node --test tests/ */
"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { ROOT, EXT_ID, EXT_ORIGIN, STORAGE_KEY, loadBackground, settle } = require("./helpers/background-harness.js");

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
  await settle(); // let the wake-up connect finish first
  const before = bg.connectCalls.length;
  assert.strictEqual(before, 1);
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

test("manifest keeps nativeMessaging optional and does not request tabs", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
  assert.ok(!manifest.permissions.includes("nativeMessaging"));
  assert.ok(!manifest.permissions.includes("tabs"));
  assert.deepStrictEqual(manifest.optional_permissions, ["nativeMessaging"]);
  assert.strictEqual(manifest.incognito, "not_allowed");
});

test("without nativeMessaging the worker never launches the host and reports disabled", async () => {
  const bg = loadBackground();
  await settle();
  assert.deepStrictEqual(bg.connectCalls, []);
  const status = await bg.send({ type: "RECONNECT_BRIDGE" }, POPUP_SENDER);
  assert.strictEqual(status.status, "disabled");
  assert.deepStrictEqual(bg.connectCalls, []);
});

test("with nativeMessaging granted the worker connects on wake", async () => {
  const bg = loadBackground({ grantedPermissions: ["nativeMessaging"] });
  await settle();
  assert.deepStrictEqual(bg.connectCalls, ["com.native_dark_selector.host"]);
  const status = await bg.send({ type: "GET_BRIDGE_STATUS" }, POPUP_SENDER);
  assert.strictEqual(status.status, "connecting");
});

test("granting nativeMessaging connects; revoking it stops the bridge", async () => {
  const bg = loadBackground();
  await settle();
  bg.granted.add("nativeMessaging");
  bg.syncConnectNative();
  for (const fn of bg.events.permissionsAdded.listeners) fn({ permissions: ["nativeMessaging"] });
  await settle();
  assert.deepStrictEqual(bg.connectCalls, ["com.native_dark_selector.host"]);

  bg.granted.delete("nativeMessaging");
  bg.syncConnectNative();
  for (const fn of bg.events.permissionsRemoved.listeners) fn({ permissions: ["nativeMessaging"] });
  const status = await bg.send({ type: "GET_BRIDGE_STATUS" }, POPUP_SENDER);
  assert.strictEqual(status.status, "disabled");
});
