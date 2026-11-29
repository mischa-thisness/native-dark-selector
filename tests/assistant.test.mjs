import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const NDS = require("../shared.js");
const NLU = require("../assistant-nlu.js");

const BASE_STATE = {
  config: NDS.sanitizeConfig(null),
  prefs: NDS.sanitizePrefs(null),
  scoped: NDS.sanitizeScoped(null)
};

const SAMPLE_CTX = {
  host: "docs.google.com",
  url: "https://docs.google.com/spreadsheets/d/123",
  port: "",
  path: "/spreadsheets/d/123",
  firstPathSegment: "/spreadsheets",
  parentDomain: "google.com",
  pageInfo: {
    action: "native-dark",
    nativeDarkDeclared: false,
    siteOptedOutMeta: true,
    autoDarkFlagDetected: true,
    systemPrefersDark: true,
    domHints: { counts: { canvas: 2, openShadowRoots: 1 }, notableSelectors: ["#grid"] }
  }
};

test("parseSpokenTime converts 12h and 24h spoken times accurately", () => {
  assert.equal(NLU.parseSpokenTime("7pm"), "19:00");
  assert.equal(NLU.parseSpokenTime("7:30 am"), "07:30");
  assert.equal(NLU.parseSpokenTime("12am"), "00:00");
  assert.equal(NLU.parseSpokenTime("12pm"), "12:00");
  assert.equal(NLU.parseSpokenTime("20:15"), "20:15");
  assert.equal(NLU.parseSpokenTime("25:00"), null);
});

test("parseNaturalCommand handles compound voice commands (force + darkness + canvas fix)", () => {
  const parsed = NLU.parseNaturalCommand(
    "force dark, make it slightly darker, and keep maps light",
    SAMPLE_CTX
  );
  assert.equal(parsed.matched, true);
  assert.equal(parsed.actions.length, 3);

  const res = NLU.applyAssistantActions(BASE_STATE, parsed.actions, SAMPLE_CTX);
  assert.equal(res.changed, true);
  assert.equal(res.config.rules["docs.google.com"], "force");
  assert.deepEqual(res.scoped.siteFilters["docs.google.com"], { brightness: 94, contrast: 100, sepia: 0 });
  assert.deepEqual(res.scoped.elementOptOuts["docs.google.com"], ["canvas"]);
});

test("parseNaturalCommand handles scoped path/port/root targets and explicit domains", () => {
  const p1 = NLU.parseNaturalCommand("keep only this path light", SAMPLE_CTX);
  const r1 = NLU.applyAssistantActions(BASE_STATE, p1.actions, SAMPLE_CTX);
  assert.equal(r1.scoped.scopedRules["docs.google.com/spreadsheets"], "light");

  const p2 = NLU.parseNaturalCommand("exclude entire domain", SAMPLE_CTX);
  const r2 = NLU.applyAssistantActions(BASE_STATE, p2.actions, SAMPLE_CTX);
  assert.equal(r2.config.rules["google.com"], "light");

  const p3 = NLU.parseNaturalCommand("make localhost:3000 light", SAMPLE_CTX);
  const r3 = NLU.applyAssistantActions(BASE_STATE, p3.actions, SAMPLE_CTX);
  assert.equal(r3.scoped.scopedRules["localhost:3000"], "light");

  const p4 = NLU.parseNaturalCommand("keep .map-overlay light", SAMPLE_CTX);
  const r4 = NLU.applyAssistantActions(BASE_STATE, p4.actions, SAMPLE_CTX);
  assert.deepEqual(r4.scoped.elementOptOuts["docs.google.com"], [".map-overlay"]);
});

test("parseNaturalCommand handles schedule, OS theme, Shadow DOM, filter precision, and reset", () => {
  const pSched = NLU.parseNaturalCommand("schedule dark hours from 7pm to 7am", SAMPLE_CTX);
  const rSched = NLU.applyAssistantActions(BASE_STATE, pSched.actions, SAMPLE_CTX);
  assert.deepEqual(rSched.prefs.schedule, { enabled: true, start: "19:00", end: "07:00" });

  const pPrefs = NLU.parseNaturalCommand("follow system theme and enable shadow dom", SAMPLE_CTX);
  const rPrefs = NLU.applyAssistantActions(BASE_STATE, pPrefs.actions, SAMPLE_CTX);
  assert.equal(rPrefs.prefs.followSystemTheme, true);
  assert.equal(rPrefs.prefs.pierceShadowDom, true);

  const pFilter = NLU.parseNaturalCommand("set brightness to 82% and boost contrast", SAMPLE_CTX);
  const rFilter = NLU.applyAssistantActions(BASE_STATE, pFilter.actions, SAMPLE_CTX);
  assert.deepEqual(rFilter.scoped.siteFilters["docs.google.com"], {
    brightness: 82,
    contrast: 110,
    sepia: 0
  });

  const pReset = NLU.parseNaturalCommand("reset visual filters", SAMPLE_CTX);
  const rReset = NLU.applyAssistantActions(rFilter, pReset.actions, SAMPLE_CTX);
  assert.equal(rReset.scoped.siteFilters["docs.google.com"], undefined);
});

test("validateExternalActions blocks unsafe CSS selectors and unknown actions from external LLMs", () => {
  const validated = NLU.validateExternalActions(
    [
      { type: "execScript", code: "alert(1)" },
      { type: "addElementOptOut", host: "example.com", selectors: ["canvas", "body { color: red }", ".ok"] },
      { type: "setRule", target: "example.com", rule: "invalid-rule" },
      { type: "setRule", target: "example.com", rule: "force" }
    ],
    "example.com"
  );
  assert.equal(validated.length, 2);
  assert.deepEqual(validated[0], { type: "addElementOptOut", host: "example.com", selectors: ["canvas", ".ok"] });
  assert.deepEqual(validated[1], { type: "setRule", target: "example.com", rule: "force" });
});

test("buildDiagnosisReport surfaces opt-out meta, canvas hints, and shadow DOM hints", () => {
  const report = NLU.buildDiagnosisReport(BASE_STATE, SAMPLE_CTX);
  assert.ok(report.includes("only light"));
  assert.ok(report.includes("<canvas>"));
  assert.ok(report.includes("Shadow DOM"));
});
