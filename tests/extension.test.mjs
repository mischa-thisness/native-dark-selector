import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("manifest.json preserves deterministic Extension ID (gahpeifhefgehkjjbnjhflncnoonkhkl) and declares v1.2 assets", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
  assert.equal(manifest.manifest_version, 3);
  assert.ok(manifest.key, "manifest.json must include deterministic public key");

  const der = Buffer.from(manifest.key, "base64");
  const digest = crypto.createHash("sha256").update(der).digest();
  let extId = "";
  for (let i = 0; i < 16; i++) {
    const b = digest[i];
    extId += String.fromCharCode(97 + ((b >> 4) & 0xf));
    extId += String.fromCharCode(97 + (b & 0xf));
  }
  assert.equal(extId, "gahpeifhefgehkjjbnjhflncnoonkhkl");

  assert.ok(manifest.permissions.includes("alarms"));
  assert.ok(manifest.permissions.includes("sidePanel"));
  assert.ok(manifest.permissions.includes("contextMenus"));
  assert.equal(manifest.side_panel.default_path, "assistant.html");
  assert.ok(fs.existsSync(path.join(ROOT, manifest.side_panel.default_path)));

  for (const iconPath of Object.values(manifest.icons)) {
    assert.ok(fs.existsSync(path.join(ROOT, iconPath)), `Missing icon: ${iconPath}`);
  }
  assert.ok(fs.existsSync(path.join(ROOT, manifest.background.service_worker)));
  assert.ok(fs.existsSync(path.join(ROOT, manifest.action.default_popup)));
  for (const cs of manifest.content_scripts) {
    for (const jsFile of cs.js) {
      assert.ok(fs.existsSync(path.join(ROOT, jsFile)), `Missing content script: ${jsFile}`);
    }
    assert.equal(cs.match_about_blank, true);
    assert.equal(cs.match_origin_as_fallback, true);
  }
});

test("all extension JavaScript files pass Node syntax verification", () => {
  const jsFiles = [
    "shared.js",
    "background.js",
    "content.js",
    "popup.js",
    "assistant-nlu.js",
    "assistant.js"
  ];
  for (const file of jsFiles) {
    execFileSync(process.execPath, ["--check", path.join(ROOT, file)], { stdio: "pipe" });
  }
});

test("popup.html and assistant.html contain every DOM element ID referenced by their controllers", () => {
  for (const [htmlFile, jsFile] of [
    ["popup.html", "popup.js"],
    ["assistant.html", "assistant.js"]
  ]) {
    const html = fs.readFileSync(path.join(ROOT, htmlFile), "utf8");
    const js = fs.readFileSync(path.join(ROOT, jsFile), "utf8");
    const idMatches = [...js.matchAll(/getElementById\(["']([^"']+)["']\)/g)].map((m) => m[1]);
    assert.ok(idMatches.length > 5, `Expected ${jsFile} to bind ${htmlFile} controls`);
    for (const id of idMatches) {
      assert.ok(html.includes(`id="${id}"`), `${jsFile} references #${id} which is missing from ${htmlFile}`);
    }
  }
});

test("packaging script produces a valid POSIX-path ZIP containing all v1.2 files and matching SHA256SUMS.txt", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
  if (process.platform === "win32") {
    execFileSync("pwsh", ["-NoProfile", "-File", path.join(ROOT, "scripts/build.ps1"), "-SkipTests"], {
      cwd: ROOT,
      stdio: "pipe"
    });
  } else {
    execFileSync("bash", [path.join(ROOT, "scripts/build.sh"), "--skip-tests"], {
      cwd: ROOT,
      stdio: "pipe"
    });
  }

  const zipName = `native-dark-selector-v${manifest.version}-chrome.zip`;
  const zipPath = path.join(ROOT, "dist", zipName);
  const sumsPath = path.join(ROOT, "dist", "SHA256SUMS.txt");

  assert.ok(fs.existsSync(zipPath), "Expected dist zip to be created");
  assert.ok(fs.existsSync(sumsPath), "Expected SHA256SUMS.txt to be created");

  const actualHash = crypto.createHash("sha256").update(fs.readFileSync(zipPath)).digest("hex");
  const sumsText = fs.readFileSync(sumsPath, "utf8").trim();
  assert.equal(sumsText, `${actualHash}  ${zipName}`);

  let entries;
  if (process.platform === "win32") {
    const out = execFileSync(
      "pwsh",
      [
        "-NoProfile",
        "-Command",
        `Add-Type -AssemblyName System.IO.Compression.FileSystem; $z=[System.IO.Compression.ZipFile]::OpenRead('${zipPath.replace(/'/g, "''")}'); try { $z.Entries | ForEach-Object { $_.FullName } | ConvertTo-Json -Compress } finally { $z.Dispose() }`
      ],
      { encoding: "utf8" }
    );
    entries = JSON.parse(out);
  } else {
    const entriesJson = execFileSync(
      "python3",
      ["-c", "import json, sys, zipfile; print(json.dumps(zipfile.ZipFile(sys.argv[1]).namelist()))", zipPath],
      { encoding: "utf8" }
    );
    entries = JSON.parse(entriesJson);
  }

  for (const req of [
    "manifest.json",
    "background.js",
    "content.js",
    "shared.js",
    "popup.html",
    "popup.js",
    "popup.css",
    "prepaint-light.css",
    "prepaint-force.css",
    "assistant.html",
    "assistant.css",
    "assistant.js",
    "assistant-nlu.js",
    "icons/icon-16.png",
    "icons/icon-off-128.png"
  ]) {
    assert.ok(entries.includes(req), `Missing ZIP entry: ${req}`);
  }

  for (const entry of entries) {
    assert.equal(entry.includes("\\"), false, `Backslash path found in ZIP: ${entry}`);
    assert.equal(entry.includes(".DS_Store"), false, `macOS junk file found in ZIP: ${entry}`);
    assert.equal(entry.includes("Thumbs.db"), false, `Windows junk file found in ZIP: ${entry}`);
  }
});
