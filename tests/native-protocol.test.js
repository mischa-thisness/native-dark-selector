/* Contract checks between mcp/PROTOCOL.md, background.js and the Python host: the protocol
 * version and the command names must agree everywhere. Run with: node --test tests/ */
"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { ROOT } = require("./helpers/background-harness.js");

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const doc = read("mcp/PROTOCOL.md");
const background = read("background.js");
const host = read("mcp/native_host.py");
const server = read("mcp/native_dark_mcp.py");

function documentedCommands() {
  const section = doc.split(/^## Commands$/m)[1].split(/^## /m)[0];
  return new Set([...section.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]));
}

test("both peers and the document state the same protocol version", () => {
  const js = /const NATIVE_PROTOCOL_VERSION = (\d+);/.exec(background);
  const py = /^NATIVE_PROTOCOL_VERSION = (\d+)$/m.exec(host);
  const md = /\*\*protocol version (\d+)\*\*/.exec(doc);
  assert.ok(js && py && md, "a protocol version constant is missing");
  assert.strictEqual(js[1], py[1]);
  assert.strictEqual(js[1], md[1]);
});

test("every command the extension handles is documented, and nothing else", () => {
  const handled = new Set([...background.matchAll(/if \(command === "([a-z_]+)"\)/g)].map((m) => m[1]));
  assert.deepStrictEqual([...handled].sort(), [...documentedCommands()].sort());
});

test("the Python server only sends documented commands", () => {
  const sent = [...server.matchAll(/_(?:chrome_write|dispatch_chrome)\(\s*"([a-z_]+)"/g)].map((m) => m[1]);
  assert.ok(sent.length > 0, "no command call sites found; update this test's pattern");
  const documented = documentedCommands();
  for (const name of sent) assert.ok(documented.has(name), `${name} is sent but not documented`);
});

test("manifest.json and Python SERVER_VERSION stay aligned", () => {
  const manifest = JSON.parse(read("manifest.json"));
  const pyVer = /^SERVER_VERSION = "([^"]+)"$/m.exec(server);
  assert.ok(pyVer, "SERVER_VERSION constant missing in mcp/native_dark_mcp.py");
  assert.strictEqual(manifest.version, pyVer[1]);
});
