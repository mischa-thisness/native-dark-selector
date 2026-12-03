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

// computeToggledRule is the Quick Toggle button and the Alt+Shift+N shortcut.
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

for (const mode of ["blocklist", "allowlist"]) {
  test(`computeToggledRule while paused (${mode}) resumes and keeps every rule`, () => {
    const rules = { "example.com": "light", "docs.example.com": "dark" };
    const next = NDS.computeToggledRule({ enabled: false, mode, rules }, "docs.example.com");
    assert.deepStrictEqual(next, { enabled: true, mode, rules });
  });
}
