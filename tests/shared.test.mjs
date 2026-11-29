import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const NDS = require("../shared.js");

test("normalizeHost handles URLs, bare domains, wildcards, IPs, file://, and rejects internal schemes", () => {
  assert.equal(NDS.normalizeHost("https://Docs.Google.COM/document/d/123"), "docs.google.com");
  assert.equal(NDS.normalizeHost("example.com."), "example.com");
  assert.equal(NDS.normalizeHost("*.example.com"), "example.com");
  assert.equal(NDS.normalizeHost("  www.Reddit.com  "), "www.reddit.com");
  assert.equal(NDS.normalizeHost("http://localhost:3000/app"), "localhost");
  assert.equal(NDS.normalizeHost("http://192.168.1.50:8080/status"), "192.168.1.50");
  assert.equal(NDS.normalizeHost("http://[::1]:5173/"), "[::1]");
  assert.equal(NDS.normalizeHost("file:///Users/mischa/notes.html"), "local-file");
  assert.equal(NDS.normalizeHost("file:///C:/Users/Mischa/notes.html"), "local-file");
  assert.equal(NDS.normalizeHost("local-file"), "local-file");

  assert.equal(NDS.normalizeHost("chrome://flags/#enable-force-dark"), null);
  assert.equal(NDS.normalizeHost("chrome-extension://gahpeifhefgehkjjbnjhflncnoonkhkl/popup.html"), null);
  assert.equal(NDS.normalizeHost("chrome-untrusted://media-app"), null);
  assert.equal(NDS.normalizeHost("edge://settings"), null);
  assert.equal(NDS.normalizeHost("about:blank"), null);
  assert.equal(NDS.normalizeHost("javascript:void(0)"), null);
  assert.equal(NDS.normalizeHost(""), null);
  assert.equal(NDS.normalizeHost(null), null);
});

test("isProtectedUrl protects browser internals and extension stores while allowing http/https/file", () => {
  assert.equal(NDS.isProtectedUrl("https://example.com"), false);
  assert.equal(NDS.isProtectedUrl("http://localhost:3000"), false);
  assert.equal(NDS.isProtectedUrl("file:///tmp/test.html"), false);

  assert.equal(NDS.isProtectedUrl("chrome://flags/#enable-force-dark"), true);
  assert.equal(NDS.isProtectedUrl("chrome-untrusted://print"), true);
  assert.equal(NDS.isProtectedUrl("https://chromewebstore.google.com/detail/abc"), true);
  assert.equal(NDS.isProtectedUrl("https://chrome.google.com/webstore/category/extensions"), true);
  assert.equal(NDS.isProtectedUrl("https://chrome.google.com/"), false);
  assert.equal(NDS.isProtectedUrl("https://microsoftedge.microsoft.com/addons/detail/xyz"), true);
  assert.equal(NDS.isProtectedUrl(""), true);
});

test("getParentDomain handles subdomains, multi-part public suffixes, apexes, and IPs", () => {
  assert.equal(NDS.getParentDomain("docs.google.com"), "google.com");
  assert.equal(NDS.getParentDomain("a.b.c.example.com"), "example.com");
  assert.equal(NDS.getParentDomain("www.reddit.com"), "reddit.com");
  assert.equal(NDS.getParentDomain("news.bbc.co.uk"), "bbc.co.uk");
  assert.equal(NDS.getParentDomain("shop.example.com.au"), "example.com.au");

  assert.equal(NDS.getParentDomain("google.com"), null);
  assert.equal(NDS.getParentDomain("bbc.co.uk"), null);
  assert.equal(NDS.getParentDomain("example.com.au"), null);
  assert.equal(NDS.getParentDomain("localhost"), null);
  assert.equal(NDS.getParentDomain("local-file"), null);
  assert.equal(NDS.getParentDomain("192.168.1.10"), null);
  assert.equal(NDS.getParentDomain("[::1]"), null);
});

test("findMatchingRule respects exact, www alias, parent domain cascade, and skips IP/public-suffix walks", () => {
  const rules = {
    "google.com": "light",
    "docs.google.com": "force",
    "www.example.com": "dark",
    "co.uk": "light",
    "168.1.10": "light"
  };

  assert.deepEqual(NDS.findMatchingRule("docs.google.com", rules), {
    rule: "force",
    matchedHost: "docs.google.com"
  });
  assert.deepEqual(NDS.findMatchingRule("mail.google.com", rules), {
    rule: "light",
    matchedHost: "google.com"
  });
  assert.deepEqual(NDS.findMatchingRule("example.com", rules), {
    rule: "dark",
    matchedHost: "www.example.com"
  });
  assert.deepEqual(NDS.findMatchingRule("bbc.co.uk", rules), {
    rule: null,
    matchedHost: null
  });
  assert.deepEqual(NDS.findMatchingRule("192.168.1.10", rules), {
    rule: null,
    matchedHost: null
  });
});

test("path & port scoped rules match with exact specificity and segment-boundary safety", () => {
  assert.deepEqual(NDS.normalizeScopeKey("localhost:3000"), {
    key: "localhost:3000",
    isScoped: true,
    host: "localhost",
    port: "3000",
    path: ""
  });
  assert.deepEqual(NDS.normalizeScopeKey("docs.google.com/spreadsheets/"), {
    key: "docs.google.com/spreadsheets",
    isScoped: true,
    host: "docs.google.com",
    port: "",
    path: "/spreadsheets"
  });

  const cfg = { enabled: true, mode: "blocklist", rules: { "docs.google.com": "dark" } };
  const scoped = {
    scopedRules: {
      "docs.google.com/spreadsheets": "light",
      "docs.google.com/spreadsheets/admin": "force",
      "localhost:3000": "light",
      "localhost:3000/preview": "force",
      "example.com/app": "light"
    }
  };

  // Longest path prefix wins
  const rSheet = NDS.resolveEffectiveAction(cfg, "https://docs.google.com/spreadsheets/d/123", { scoped });
  assert.equal(rSheet.action, "opt-out");
  assert.equal(rSheet.matchedHost, "docs.google.com/spreadsheets");

  const rAdmin = NDS.resolveEffectiveAction(cfg, "https://docs.google.com/spreadsheets/admin/panel", { scoped });
  assert.equal(rAdmin.action, "force-dark");
  assert.equal(rAdmin.matchedHost, "docs.google.com/spreadsheets/admin");

  // Sibling path falls back to host rule
  const rDoc = NDS.resolveEffectiveAction(cfg, "https://docs.google.com/document/d/456", { scoped });
  assert.equal(rDoc.action, "native-dark");
  assert.equal(rDoc.matchedHost, "docs.google.com");

  // Distinct localhost ports are isolated
  assert.equal(NDS.resolveEffectiveAction(cfg, "http://localhost:3000/home", { scoped }).action, "opt-out");
  assert.equal(NDS.resolveEffectiveAction(cfg, "http://localhost:3000/preview/1", { scoped }).action, "force-dark");
  assert.equal(NDS.resolveEffectiveAction(cfg, "http://localhost:8080/home", { scoped }).action, "native-dark");

  // Segment boundary: /app must NOT match /apple
  assert.equal(NDS.resolveEffectiveAction(cfg, "https://example.com/app/settings", { scoped }).action, "opt-out");
  assert.equal(NDS.resolveEffectiveAction(cfg, "https://example.com/apple", { scoped }).action, "native-dark");
});

test("schedule logic handles overnight & daytime spans and computes next alarm boundary", () => {
  const overnight = { enabled: true, start: "19:00", end: "07:00" };
  assert.equal(NDS.isWithinSchedule(overnight, new Date(2026, 10, 28, 22, 30)), true);
  assert.equal(NDS.isWithinSchedule(overnight, new Date(2026, 10, 28, 6, 59)), true);
  assert.equal(NDS.isWithinSchedule(overnight, new Date(2026, 10, 28, 7, 0)), false);
  assert.equal(NDS.isWithinSchedule(overnight, new Date(2026, 10, 28, 13, 0)), false);

  const daytime = { enabled: true, start: "08:00", end: "17:00" };
  assert.equal(NDS.isWithinSchedule(daytime, new Date(2026, 10, 28, 12, 0)), true);
  assert.equal(NDS.isWithinSchedule(daytime, new Date(2026, 10, 28, 18, 0)), false);

  const cfg = { enabled: true, mode: "blocklist", rules: {} };
  const outside = NDS.resolveEffectiveAction(cfg, "https://example.com", {
    prefs: { schedule: overnight },
    now: new Date(2026, 10, 28, 14, 0)
  });
  assert.equal(outside.action, "smart-opt-out");
  assert.equal(outside.pausedReason, "schedule");

  const nextMs = NDS.getNextScheduleBoundaryMs(overnight, new Date(2026, 10, 28, 14, 0));
  const nextDate = new Date(nextMs);
  assert.equal(nextDate.getHours(), 19);
  assert.equal(nextDate.getMinutes(), 0);
});

test("element opt-outs & site filters sanitize CSS safely and zero out at defaults", () => {
  assert.equal(NDS.sanitizeCssSelector("canvas"), "canvas");
  assert.equal(NDS.sanitizeCssSelector(".map-box > canvas"), ".map-box > canvas");
  assert.equal(NDS.sanitizeCssSelector("body { background: red }"), null);
  assert.equal(NDS.sanitizeCssSelector("a; @import url(x)"), null);
  assert.equal(NDS.sanitizeCssSelector("div</style><script>"), null);

  let s = NDS.addElementOptOut(null, "maps.google.com", ["canvas", "canvas", "bad { css }"]);
  assert.deepEqual(s.elementOptOuts["maps.google.com"], ["canvas"]);

  s = NDS.setSiteFilter(s, "example.com", { brightness: 85, contrast: 112, sepia: 10 });
  assert.equal(NDS.buildFilterCssValue(s.siteFilters["example.com"]), "brightness(0.85) contrast(1.12) sepia(0.10)");

  // Clamping & default cleanup
  s = NDS.setSiteFilter(s, "example.com", { brightness: 100, contrast: 100, sepia: 0 });
  assert.equal(s.siteFilters["example.com"], undefined);
});

test("buildPrepaintScriptSpecs generates safe match & excludeMatches patterns and respects pauses", () => {
  const cfg = {
    enabled: true,
    mode: "blocklist",
    rules: {
      "google.com": "light",
      "docs.google.com": "dark",
      "strict.dev": "force",
      "local-file": "light",
      "[::1]": "light"
    }
  };
  const scoped = { scopedRules: { "example.com/charts": "light", "localhost:3000": "light" } };
  const specs = NDS.buildPrepaintScriptSpecs(cfg, { prepaintCss: true }, scoped);

  const lightSpec = specs.find((s) => s.id === "nds-prepaint-light");
  const forceSpec = specs.find((s) => s.id === "nds-prepaint-force");

  assert.ok(lightSpec);
  assert.ok(lightSpec.matches.includes("*://google.com/*"));
  assert.ok(lightSpec.matches.includes("*://*.google.com/*"));
  assert.ok(lightSpec.matches.includes("*://example.com/charts/*"));
  assert.ok(lightSpec.excludeMatches.includes("*://docs.google.com/*"));
  // Must skip invalid IPv6 & file & port patterns
  assert.equal(lightSpec.matches.some((m) => m.includes("[::1]") || m.includes(":3000") || m.includes("local-file")), false);

  assert.ok(forceSpec);
  assert.deepEqual(forceSpec.css, ["prepaint-force.css"]);

  // Paused globally -> no pre-paint specs registered
  assert.deepEqual(NDS.buildPrepaintScriptSpecs({ ...cfg, enabled: false }, { prepaintCss: true }, scoped), []);
});

test("resolveEffectiveAction handles global pause, Follow OS Theme, blocklist, allowlist, and per-site rules", () => {
  const cfg = {
    enabled: true,
    mode: "blocklist",
    rules: { "docs.google.com": "light", "force.me": "force", "ok.dev": "dark" }
  };

  assert.equal(NDS.resolveEffectiveAction(cfg, "news.ycombinator.com").action, "native-dark");
  assert.equal(NDS.resolveEffectiveAction(cfg, "docs.google.com").action, "opt-out");
  assert.equal(NDS.resolveEffectiveAction(cfg, "force.me").action, "force-dark");

  const sysLight = NDS.resolveEffectiveAction(cfg, "news.ycombinator.com", {
    prefs: { followSystemTheme: true },
    systemPrefersDark: false
  });
  assert.equal(sysLight.action, "smart-opt-out");
  assert.equal(sysLight.effectiveDark, false);
  assert.equal(sysLight.pausedReason, "system-light");

  const sysDark = NDS.resolveEffectiveAction(cfg, "force.me", {
    prefs: { followSystemTheme: true },
    systemPrefersDark: true
  });
  assert.equal(sysDark.action, "force-dark");
  assert.equal(sysDark.effectiveDark, true);
  assert.equal(sysDark.pausedReason, null);

  const paused = NDS.resolveEffectiveAction({ ...cfg, enabled: false }, "force.me");
  assert.equal(paused.action, "smart-opt-out");
  assert.equal(paused.pausedReason, "global");

  const allowCfg = { enabled: true, mode: "allowlist", rules: { "ok.dev": "dark" } };
  assert.equal(NDS.resolveEffectiveAction(allowCfg, "other.com").action, "smart-opt-out");
  assert.equal(NDS.resolveEffectiveAction(allowCfg, "ok.dev").action, "native-dark");
});

test("computeToggledRule & setSiteRule handle www aliases, parent overrides, and paused-state unpausing cleanly", () => {
  const c1 = { enabled: true, mode: "blocklist", rules: { "www.example.com": "light" } };
  assert.deepEqual(NDS.computeToggledRule(c1, "example.com").rules, {});

  const c2 = { enabled: true, mode: "blocklist", rules: { "google.com": "light" } };
  assert.deepEqual(NDS.computeToggledRule(c2, "docs.google.com").rules, {
    "google.com": "light",
    "docs.google.com": "dark"
  });

  const c3 = { enabled: false, mode: "allowlist", rules: {} };
  const t3 = NDS.computeToggledRule(c3, "example.com");
  assert.equal(t3.enabled, true);
  assert.equal(t3.rules["example.com"], "dark");

  const c4 = { enabled: true, mode: "blocklist", rules: { "www.example.com": "light" } };
  assert.deepEqual(NDS.setSiteRule(c4, "example.com", "auto").rules, {});
  assert.deepEqual(NDS.setSiteRule(c4, "example.com", "force").rules, { "example.com": "force" });

  const f1 = NDS.computeForcedRule({ enabled: true, mode: "blocklist", rules: {} }, "app.example.com");
  assert.equal(f1.rules["app.example.com"], "force");
  assert.deepEqual(NDS.computeForcedRule(f1, "app.example.com").rules, {});
});

test("packSyncItems & unpackSyncItems shard large rule sets and round-trip v1.2 scoped data cleanly", () => {
  const smallCfg = {
    enabled: true,
    mode: "blocklist",
    rules: { "docs.google.com": "light", "figma.com": "light" }
  };
  const smallPrefs = NDS.sanitizePrefs({
    followSystemTheme: true,
    showBadge: false,
    pierceShadowDom: true,
    schedule: { enabled: true, start: "20:00", end: "06:30" }
  });
  const smallScoped = NDS.sanitizeScoped({
    scopedRules: { "localhost:3000": "light" },
    elementOptOuts: { "maps.google.com": ["canvas"] },
    siteFilters: { "news.ycombinator.com": { brightness: 90, contrast: 105, sepia: 0 } }
  });

  const packed = NDS.packSyncItems(smallCfg, smallPrefs, 2, smallScoped);
  assert.equal(packed.shardCount, 0);
  assert.equal(packed.exceedsTotalQuota, false);
  assert.deepEqual(packed.toRemove, ["nds_rules_s0", "nds_rules_s1"]);
  assert.deepEqual(packed.toSet[NDS.STORAGE_KEY], smallCfg);

  const unpacked = NDS.unpackSyncItems(packed.toSet);
  assert.deepEqual(unpacked.config, smallCfg);
  assert.deepEqual(unpacked.prefs, smallPrefs);
  assert.deepEqual(unpacked.scoped, smallScoped);

  // Large config: 600 domain rules (> 16 KB) must shard under Chrome's 8192-byte per-item cap
  const bigRules = {};
  for (let i = 0; i < 600; i++) {
    bigRules[`sub-${String(i).padStart(4, "0")}.example-domain.com`] =
      i % 3 === 0 ? "light" : i % 3 === 1 ? "dark" : "force";
  }
  const bigCfg = { enabled: true, mode: "allowlist", rules: bigRules };
  const bigPacked = NDS.packSyncItems(bigCfg, smallPrefs, 0, smallScoped);
  assert.ok(bigPacked.shardCount >= 2);
  for (const [key, value] of Object.entries(bigPacked.toSet)) {
    const itemBytes = NDS.utf8ByteLength(key) + NDS.utf8ByteLength(JSON.stringify(value));
    assert.ok(itemBytes <= 8192, `Sync item ${key} exceeded 8192 B (${itemBytes} B)`);
  }
  const bigUnpacked = NDS.unpackSyncItems(bigPacked.toSet);
  assert.equal(Object.keys(bigUnpacked.config.rules).length, 600);
});

test("validateImportPayload supports v1/v2/v3 exports, prevents data loss, and merges scoped rules", () => {
  assert.equal(NDS.validateImportPayload(null).ok, false);
  assert.equal(NDS.validateImportPayload({ hello: "world" }).ok, false);

  const exported = NDS.buildExportPayload(
    { enabled: true, mode: "allowlist", rules: { "github.com": "force" } },
    { followSystemTheme: true, showBadge: false, pierceShadowDom: true },
    { scopedRules: { "localhost:3000": "light" }, elementOptOuts: { "maps.google.com": ["canvas"] } }
  );
  assert.equal(exported.schemaVersion, 3);

  const validated = NDS.validateImportPayload(exported);
  assert.equal(validated.ok, true);
  assert.equal(validated.ruleCount, 2);
  assert.deepEqual(validated.scoped.scopedRules, { "localhost:3000": "light" });

  const mergedScoped = NDS.mergeScoped(
    { scopedRules: { "a.com/x": "light" }, elementOptOuts: { "maps.google.com": ["svg"] } },
    validated.scoped
  );
  assert.deepEqual(mergedScoped.scopedRules, { "a.com/x": "light", "localhost:3000": "light" });
  assert.deepEqual(mergedScoped.elementOptOuts["maps.google.com"], ["svg", "canvas"]);
});
