/* Checks that the service worker keeps the registered static stylesheets
 * (NDS.compileStaticStyleScripts) in step with the config. Run with: node --test tests/ */
"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { ROOT, STORAGE_KEY, loadBackground, settle } = require("./helpers/background-harness.js");

const NDS = require(path.join(ROOT, "shared.js"));

function registered(bg) {
  return [...bg.registeredScripts.values()].sort((a, b) => a.id.localeCompare(b.id));
}

test("install registers top-frame document_start CSS for Light and Force rules", async () => {
  const bg = loadBackground();
  bg.stored.sync[STORAGE_KEY] = {
    enabled: true,
    mode: "blocklist",
    rules: { "docs.example.com": "light", "a.docs.example.com": "dark", "force.example": "force" }
  };
  await Promise.all(bg.events.onInstalled.listeners.map((fn) => fn({ reason: "install" })));
  const scripts = registered(bg);
  assert.strictEqual(scripts.length, 2);
  for (const s of scripts) {
    assert.ok(s.id.startsWith(NDS.STATIC_STYLE_ID_PREFIX));
    assert.strictEqual(s.runAt, "document_start");
    assert.strictEqual(s.allFrames, false);
    assert.strictEqual(s.persistAcrossSessions, true);
    assert.ok(fs.existsSync(path.join(ROOT, s.css[0])), `${s.css[0]} exists`);
  }
  const byCss = Object.fromEntries(scripts.map((s) => [s.css[0], s]));
  assert.deepStrictEqual(byCss["styles/force-dark.css"].matches, ["*://*.force.example/*"]);
  assert.strictEqual(byCss["styles/force-dark.css"].excludeMatches, undefined);
  assert.deepStrictEqual(byCss["styles/opt-out.css"].matches, ["*://*.docs.example.com/*"]);
  assert.deepStrictEqual(byCss["styles/opt-out.css"].excludeMatches, ["*://*.a.docs.example.com/*"]);
});

test("config changes re-register, pausing removes everything, and unchanged sets are left alone", async () => {
  const bg = loadBackground();
  const change = async (cfg) => {
    // As another device's change arrives: storage is written and onChanged fires.
    await bg.chrome.storage.sync.set(NDS.configToStorage(cfg));
    await settle();
  };
  const light = { enabled: true, mode: "blocklist", rules: { "example.com": "light" } };
  await change(light);
  assert.deepStrictEqual(registered(bg).map((s) => s.matches), [["*://*.example.com/*"]]);

  bg.registrationCalls.length = 0;
  await change({ ...light, rules: { ...light.rules, "other.example": "dark" } });
  assert.deepStrictEqual(bg.registrationCalls, [], "a Dark rule alone changes no registration");

  await change({ ...light, enabled: false });
  assert.deepStrictEqual(registered(bg), [], "paused: smart-opt-out everywhere, no static sheet");

  await change({ ...light, rules: { "example.com": "force" } });
  assert.deepStrictEqual(registered(bg).map((s) => s.css), [["styles/force-dark.css"]]);
});

test("a fresh worker keeps a persisted registration that already matches the config", async () => {
  const cfg = { enabled: true, mode: "blocklist", rules: { "example.com": "light" } };
  const first = loadBackground();
  first.stored.sync[STORAGE_KEY] = cfg;
  await Promise.all(first.events.onStartup.listeners.map((fn) => fn()));
  const persisted = registered(first);
  assert.strictEqual(persisted.length, 1);

  const second = loadBackground();
  second.stored.sync[STORAGE_KEY] = cfg;
  for (const s of persisted) second.registeredScripts.set(s.id, s);
  await Promise.all(second.events.onStartup.listeners.map((fn) => fn()));
  assert.deepStrictEqual(second.registrationCalls, [], "no unregister/register gap at browser start");
});

test("the release packagers ship the registered stylesheets", () => {
  for (const script of ["scripts/build.sh", "scripts/build.ps1"]) {
    assert.match(fs.readFileSync(path.join(ROOT, script), "utf8"), /\bstyles\b/, script);
  }
});
