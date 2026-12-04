/* Unit tests for the pure helpers in shared.js (domain normalisation, protected URLs, rule
 * inheritance, toggling, import unwrapping). Run with: node --test tests/*.test.js */
"use strict";

const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");

const NDS = require(path.join(__dirname, "..", "shared.js"));

test("normalizeHost lowercases hosts and maps non-web schemes", () => {
  assert.strictEqual(NDS.normalizeHost("https://Docs.Google.com/doc/1"), "docs.google.com");
  assert.strictEqual(NDS.normalizeHost("chrome://flags"), null);
  assert.strictEqual(NDS.normalizeHost("file:///tmp/index.html"), "local-file");
});

test("isProtectedUrl covers chrome:// pages and the Web Store", () => {
  assert.strictEqual(NDS.isProtectedUrl("chrome://extensions"), true);
  assert.strictEqual(NDS.isProtectedUrl("https://chromewebstore.google.com/detail/x"), true);
  assert.strictEqual(NDS.isProtectedUrl("https://example.com"), false);
});

test("resolveEffectiveAction applies exact, www and parent rules, the global mode and pause", () => {
  const cfg = { enabled: true, mode: "blocklist", rules: { "docs.google.com": "light", "example.com": "force" } };
  assert.strictEqual(NDS.resolveEffectiveAction(cfg, "sub.docs.google.com").action, "opt-out");
  assert.strictEqual(NDS.resolveEffectiveAction(cfg, "www.example.com").action, "force-dark");
  assert.strictEqual(NDS.resolveEffectiveAction(cfg, "other.org").action, "native-dark");
  assert.strictEqual(NDS.resolveEffectiveAction({ ...cfg, enabled: false }, "other.org").action, "smart-opt-out");
});

test("extractImportConfig accepts both export shapes and nothing else", () => {
  const cfg = { enabled: true, mode: "blocklist", rules: { "docs.google.com": "light", "example.com": "force" } };
  const wrapped = { ok: true, schema_version: 1, config: cfg };
  assert.strictEqual(NDS.extractImportConfig(cfg), cfg);
  assert.strictEqual(NDS.extractImportConfig(wrapped), cfg);
  assert.strictEqual(Object.keys(NDS.sanitizeConfig(NDS.extractImportConfig(wrapped)).rules).length, 2);
  const bad = [null, [], {}, "x", 1, { rules: [] }, { rules: null }, { config: {} }, { config: { rules: "x" } }, { ok: true, schema_version: 1 }];
  for (const value of bad) {
    assert.strictEqual(NDS.extractImportConfig(value), null, JSON.stringify(value));
  }
});

// computeToggledRule is the Alt+Shift+N shortcut.
// Each row: [name, config, host, expected rules after the toggle].
const TOGGLE_CASES = [
  // Blocklist (Dark Everywhere): dark sites get a "light" exception, light ones go back to auto.
  ["blocklist, no rule", "blocklist", {}, "a.example", { "a.example": "light" }],
  ["blocklist, exact light", "blocklist", { "a.example": "light" }, "a.example", {}],
  ["blocklist, exact dark", "blocklist", { "a.example": "dark" }, "a.example", { "a.example": "light" }],
  ["blocklist, exact force", "blocklist", { "a.example": "force" }, "a.example", { "a.example": "light" }],
  [
    "blocklist, light inherited through the www alias",
    "blocklist",
    { "example.com": "light" },
    "www.example.com",
    { "example.com": "light", "www.example.com": "dark" }
  ],
  [
    "blocklist, light inherited from a parent",
    "blocklist",
    { "example.com": "light" },
    "docs.example.com",
    { "example.com": "light", "docs.example.com": "dark" }
  ],
  [
    "blocklist, force inherited from a parent",
    "blocklist",
    { "example.com": "force" },
    "docs.example.com",
    { "example.com": "force", "docs.example.com": "light" }
  ],
  // Allowlist (Selected Sites Only): light sites get "dark", dark ones go back to auto.
  ["allowlist, no rule", "allowlist", {}, "a.example", { "a.example": "dark" }],
  ["allowlist, exact dark", "allowlist", { "a.example": "dark" }, "a.example", {}],
  ["allowlist, exact force", "allowlist", { "a.example": "force" }, "a.example", {}],
  ["allowlist, exact light", "allowlist", { "a.example": "light" }, "a.example", { "a.example": "dark" }],
  [
    "allowlist, force inherited through the www alias",
    "allowlist",
    { "www.example.com": "force" },
    "example.com",
    { "www.example.com": "force", "example.com": "light" }
  ],
  [
    "allowlist, dark inherited from a parent",
    "allowlist",
    { "example.com": "dark" },
    "docs.example.com",
    { "example.com": "dark", "docs.example.com": "light" }
  ]
];

for (const [name, mode, rules, host, expected] of TOGGLE_CASES) {
  test(`computeToggledRule: ${name}`, () => {
    const before = { enabled: true, mode, rules: { ...rules } };
    const next = NDS.computeToggledRule(before, host);
    assert.deepStrictEqual(next, { enabled: true, mode, rules: expected });
    assert.deepStrictEqual(before.rules, rules, "the input config must not be mutated");
    // Toggling twice returns to a config with the same effect on this host.
    const again = NDS.computeToggledRule(next, host);
    assert.strictEqual(
      NDS.resolveEffectiveAction(again, host).effectiveDark,
      NDS.resolveEffectiveAction(before, host).effectiveDark
    );
  });
}

// While paused, the shortcut toggles the site's rule exactly as it would when active and
// leaves the global switch off (it does not resume every tab).
for (const [name, mode, rules, host, expected] of TOGGLE_CASES) {
  test(`computeToggledRule while paused: ${name}`, () => {
    const next = NDS.computeToggledRule({ enabled: false, mode, rules: { ...rules } }, host);
    assert.deepStrictEqual(next, { enabled: false, mode, rules: expected });
    assert.strictEqual(NDS.resolveEffectiveAction(next, host).action, "smart-opt-out", "still paused");
  });
}

// Parity fixture shared with tests/test_parity.py (mcp/native_dark_mcp.py must agree).
const CASES = require(path.join(__dirname, "fixtures", "rule_engine_cases.json"));

test("fixture: normalizeHost", () => {
  for (const [input, expected] of CASES.normalize) {
    assert.strictEqual(NDS.normalizeHost(input), expected, JSON.stringify(input));
    if (expected && expected !== "local-file") {
      // A normalized host is a fixed point: a stored rule key survives every round trip.
      assert.strictEqual(NDS.normalizeHost(expected), expected, `round trip of ${JSON.stringify(expected)}`);
    }
  }
});

test("fixture: isProtectedUrl", () => {
  for (const [input, expected] of CASES.is_protected) {
    assert.strictEqual(NDS.isProtectedUrl(input), expected, JSON.stringify(input));
  }
});

test("fixture: sanitizeConfig", () => {
  for (const { name, input, expected } of CASES.sanitize) {
    assert.deepStrictEqual(NDS.sanitizeConfig(input), expected, name);
  }
});

test("fixture: resolveEffectiveAction", () => {
  for (const c of CASES.resolve) {
    const r = NDS.resolveEffectiveAction(c.config, c.host);
    assert.deepStrictEqual(
      { action: r.action, rule: r.rule, matched_host: r.matchedHost, effective_dark: r.effectiveDark },
      { action: c.action, rule: c.rule, matched_host: c.matched_host, effective_dark: c.effective_dark },
      c.name
    );
  }
});

/* Chrome match-pattern semantics for the patterns compileStaticStyleScripts emits:
 * "*://*.h/*" matches h and its subdomains, "*://h/*" matches h only. */
function patternMatchesHost(pattern, host) {
  const m = /^\*:\/\/(\*\.)?([^/]+)\/\*$/.exec(pattern);
  assert.ok(m, `unexpected pattern ${pattern}`);
  return m[2] === host || (Boolean(m[1]) && host.endsWith("." + m[2]));
}

function staticActionFor(entries, host) {
  const hits = entries.filter(
    (e) => e.matches.some((p) => patternMatchesHost(p, host)) && !e.excludeMatches.some((p) => patternMatchesHost(p, host))
  );
  assert.ok(new Set(hits.map((e) => e.action)).size <= 1, `${host} matches conflicting static sheets`);
  return hits.length ? hits[0].action : null;
}

test("compileStaticStyleScripts matches exactly the pages resolveEffectiveAction gives Light or Force", () => {
  const ruleSets = [
    { "example.com": "light" },
    { "example.com": "light", "docs.example.com": "dark", "a.docs.example.com": "light" },
    { "example.com": "force", "www.example.com": "light" },
    { "www.example.com": "light", "test.org": "force", "example.com": "dark" },
    { "www.example.com": "light" },
    { "example.com": "light", "www.a.example.com": "dark" },
    { "www.www.example.com": "force", "example.com": "light" },
    { localhost: "light", "www.localhost": "force", "app.localhost": "dark" },
    { "a.example.com": "light", "b.a.example.com": "force", "www.b.a.example.com": "dark" },
    { "[::1]": "light", "local-file": "light", "example.com": "dark" }
  ];
  const hosts = [];
  for (const base of ["example.com", "test.org", "localhost"]) {
    for (const prefix of ["", "www.", "www.www.", "a.", "docs.", "a.docs.", "x.a.docs.", "b.a.", "www.b.a.", "c.b.a.", "www.a.", "app.", "www.app."]) {
      hosts.push(prefix + base);
    }
  }
  hosts.push("com", "org", "other.net", "notexample.com");
  for (const rules of ruleSets) {
    for (const mode of ["blocklist", "allowlist"]) {
      const cfg = { enabled: true, mode, rules };
      const entries = NDS.compileStaticStyleScripts(cfg);
      for (const entry of entries) {
        assert.strictEqual(entry.css, NDS.STATIC_STYLE_FILES[entry.action]);
      }
      for (const host of hosts) {
        const { action } = NDS.resolveEffectiveAction(cfg, host);
        const expected = action === "opt-out" || action === "force-dark" ? action : null;
        assert.strictEqual(staticActionFor(entries, host), expected, `${JSON.stringify(rules)} ${mode} ${host}`);
      }
    }
  }
});

test("compileStaticStyleScripts registers nothing while paused and skips non-pattern hosts", () => {
  const rules = { "example.com": "light", "test.org": "force" };
  assert.deepStrictEqual(NDS.compileStaticStyleScripts({ enabled: false, mode: "blocklist", rules }), []);
  assert.deepStrictEqual(NDS.compileStaticStyleScripts({ enabled: true, mode: "blocklist", rules: {} }), []);
  assert.deepStrictEqual(
    NDS.compileStaticStyleScripts({ enabled: true, mode: "blocklist", rules: { "[::1]": "light", "local-file": "force" } }),
    []
  );
  // Rules with no more specific rule below them share one entry per action.
  const entries = NDS.compileStaticStyleScripts({ enabled: true, mode: "blocklist", rules: { "a.com": "light", "b.com": "light", "c.com": "force" } });
  assert.deepStrictEqual(
    entries.map((e) => [e.action, e.matches, e.excludeMatches]).sort(),
    [
      ["force-dark", ["*://*.c.com/*"], []],
      ["opt-out", ["*://*.a.com/*", "*://*.b.com/*"], []]
    ]
  );
});

test("ruleLimitError enforces MAX_RULES and MAX_RULES_BYTES", () => {
  const rules = {};
  for (let i = 0; i < NDS.MAX_RULES; i++) rules[`site${i}.example`] = "dark";
  assert.strictEqual(NDS.ruleLimitError({ rules }), null);
  rules["extra.example"] = "light";
  assert.match(NDS.ruleLimitError({ rules }), /Too many site rules \(2001\)/);
  const big = {};
  const label = "a".repeat(60);
  for (let i = 0; i < 800; i++) big[`${label}.${i}.${label}.example`] = "force";
  assert.ok(NDS.rulesStorageBytes(big) > NDS.MAX_RULES_BYTES);
  assert.match(NDS.ruleLimitError({ rules: big }), /^Storage quota exceeded \(800 rules\)/);
  assert.strictEqual(NDS.rulesStorageBytes({ "a.com": "dark" }), JSON.stringify({ "a.com": "dark" }).length - 1);
});

test("describeStorageError names quota and write-rate failures", () => {
  assert.strictEqual(
    NDS.describeStorageError(new Error("QUOTA_BYTES_PER_ITEM quota exceeded"), 3),
    "Storage quota exceeded (3 rules): QUOTA_BYTES_PER_ITEM quota exceeded"
  );
  assert.match(NDS.describeStorageError(new Error("MAX_WRITE_OPERATIONS_PER_MINUTE quota exceeded")), /write limit reached/);
  assert.strictEqual(NDS.describeStorageError("boom"), "boom");
});

test("the v2 storage layout round-trips and puts each rule in its hash shard", () => {
  const cfg = { enabled: false, mode: "allowlist", rules: { "a.example": "dark", "b.example": "light", "c.example": "force" } };
  const items = NDS.configToStorage(cfg);
  assert.strictEqual(Object.keys(items).length, 1 + NDS.RULE_SHARD_COUNT);
  assert.deepStrictEqual(items[NDS.META_STORAGE_KEY], { v: 2, enabled: false, mode: "allowlist" });
  for (const host of Object.keys(cfg.rules)) {
    const key = NDS.RULE_SHARD_PREFIX + NDS.ruleShardIndex(host).toString(16).padStart(2, "0");
    assert.strictEqual(items[key][host], cfg.rules[host]);
  }
  assert.deepStrictEqual(NDS.configFromStorage(items), cfg);
  assert.ok(Object.keys(items).every(NDS.isConfigStorageKey));
});

test("configFromStorage reads the legacy item only while no meta item exists", () => {
  const legacy = { enabled: true, mode: "blocklist", rules: { "old.example": "light" } };
  assert.deepStrictEqual(NDS.configFromStorage({ [NDS.LEGACY_STORAGE_KEY]: legacy }), legacy);
  const both = { ...NDS.configToStorage({ enabled: true, mode: "blocklist", rules: {} }), [NDS.LEGACY_STORAGE_KEY]: legacy };
  assert.deepStrictEqual(NDS.configFromStorage(both).rules, {});
  assert.deepStrictEqual(NDS.configFromStorage({}), { enabled: true, mode: "blocklist", rules: {} });
  assert.deepStrictEqual(NDS.configFromStorage(null), { enabled: true, mode: "blocklist", rules: {} });
});

test("planConfigWrite sets only changed items and drops the legacy item after migrating", () => {
  const legacy = { enabled: true, mode: "blocklist", rules: { "old.example": "light" } };
  const migrate = NDS.planConfigWrite({ [NDS.LEGACY_STORAGE_KEY]: legacy }, legacy);
  assert.deepStrictEqual(Object.keys(migrate.set).length, 2, "meta and the one non-empty shard");
  assert.deepStrictEqual(migrate.remove, [NDS.LEGACY_STORAGE_KEY]);

  const items = NDS.configToStorage({ enabled: true, mode: "blocklist", rules: { "a.example": "dark", "b.example": "light" } });
  assert.deepStrictEqual(NDS.planConfigWrite(items, NDS.configFromStorage(items)), { set: {}, remove: [] });
  const edit = NDS.planConfigWrite(items, { enabled: true, mode: "blocklist", rules: { "a.example": "force", "b.example": "light" } });
  assert.deepStrictEqual(Object.keys(edit.set), [NDS.RULE_SHARD_PREFIX + NDS.ruleShardIndex("a.example").toString(16).padStart(2, "0")]);
  const pause = NDS.planConfigWrite(items, { enabled: false, mode: "blocklist", rules: NDS.configFromStorage(items).rules });
  assert.deepStrictEqual(Object.keys(pause.set), [NDS.META_STORAGE_KEY]);
});

function assertFitsSyncQuota(rules) {
  assert.strictEqual(NDS.ruleLimitError({ rules }), null);
  const items = NDS.configToStorage({ rules });
  let total = 0;
  for (const [key, value] of Object.entries(items)) {
    const size = key.length + JSON.stringify(value).length;
    assert.ok(size < 8192, `${key} is ${size} bytes`);
    total += size;
  }
  assert.ok(total < 102400, `total ${total} bytes`);
}

test("rule sets within MAX_RULES and MAX_RULES_BYTES fit Chrome's per-item and total sync quotas", () => {
  const typical = {};
  for (let i = 0; i < NDS.MAX_RULES; i++) typical[`site-${i}.example.com`] = ["light", "dark", "force"][i % 3];
  assertFitsSyncQuota(typical);
  // Long hostnames up to the byte budget.
  const long = {};
  for (let i = 0; NDS.rulesStorageBytes(long) < NDS.MAX_RULES_BYTES - 200; i++) {
    long[`${i}-${"a".repeat(50)}.${"b".repeat(50)}.example`] = "light";
  }
  assertFitsSyncQuota(long);
});

test("rebaseConfigChange applies only the staged edit on top of newer storage", () => {
  const base = { enabled: true, mode: "blocklist", rules: { "a.example": "dark", "gone.example": "light" } };
  const target = { enabled: false, mode: "blocklist", rules: { "a.example": "force", "new.example": "light" } };
  const current = { enabled: true, mode: "allowlist", rules: { "a.example": "dark", "gone.example": "light", "remote.example": "dark" } };
  assert.deepStrictEqual(NDS.rebaseConfigChange(current, base, target), {
    enabled: false,
    mode: "allowlist",
    rules: { "a.example": "force", "remote.example": "dark", "new.example": "light" }
  });
});

test("createConfigMirror rebuilds the config from partial onChanged events, early ones included", () => {
  const mirror = NDS.createConfigMirror();
  const items = NDS.configToStorage({ enabled: true, mode: "blocklist", rules: { "a.example": "dark" } });
  const shardA = NDS.RULE_SHARD_PREFIX + NDS.ruleShardIndex("a.example").toString(16).padStart(2, "0");
  // Arrives before the initial read: kept and applied on top of it.
  assert.strictEqual(mirror.update({ [NDS.META_STORAGE_KEY]: { newValue: { v: 2, enabled: false, mode: "blocklist" } } }), null);
  assert.deepStrictEqual(mirror.load(items), { enabled: false, mode: "blocklist", rules: { "a.example": "dark" } });
  assert.strictEqual(mirror.update({ nds_debug: { newValue: true } }), null, "unrelated keys are ignored");
  assert.deepStrictEqual(mirror.update({ [shardA]: { oldValue: items[shardA], newValue: {} } }).rules, {});
  // Migration from the legacy item: meta and shards appear, then the legacy item goes away.
  const legacyMirror = NDS.createConfigMirror();
  const legacy = { enabled: true, mode: "blocklist", rules: { "old.example": "light" } };
  assert.deepStrictEqual(legacyMirror.load({ [NDS.LEGACY_STORAGE_KEY]: legacy }), legacy);
  const v2 = NDS.configToStorage(legacy);
  assert.deepStrictEqual(legacyMirror.update(Object.fromEntries(Object.entries(v2).map(([k, v]) => [k, { newValue: v }]))), legacy);
  assert.deepStrictEqual(legacyMirror.update({ [NDS.LEGACY_STORAGE_KEY]: { oldValue: legacy } }), legacy);
});
