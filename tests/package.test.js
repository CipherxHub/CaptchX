// Checks that pack.ps1 lists every file the extension loads, and nothing that
// is only for development.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { ROOT } = require("./helpers.js");

const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");

function packedFiles() {
  const list = /\$runtime = @\(([\s\S]*?)\n\)/.exec(read("pack.ps1"))[1];
  return [...list.matchAll(/'([^']+)'/g)].map((m) => m[1]);
}

function loadedFiles() {
  const m = JSON.parse(read("manifest.json"));
  const files = new Set(["manifest.json", m.background.service_worker, m.options_ui.page]);
  for (const icon of Object.values({ ...m.icons, ...m.action.default_icon })) files.add(icon);
  for (const cs of m.content_scripts) cs.js.forEach((f) => files.add(f));
  files.add("offscreen.html").add("test.html");
  for (const f of files) {
    if (f.endsWith(".html")) {
      for (const [, ref] of read(f).matchAll(/(?:src|href)="([^"]+)"/g)) files.add(ref);
    } else if (f.endsWith(".js") && !f.startsWith("vendor/")) {
      for (const [, ref] of read(f).matchAll(/"((?:lib|vendor|model)\/[\w./-]+\.\w+)"/g)) files.add(ref);
    }
  }
  // ONNX Runtime imports this one by itself, from its own folder.
  files.add("vendor/ort/ort-wasm-simd-threaded.mjs");
  return files;
}

test("the package holds exactly the files the extension loads", () => {
  const packed = packedFiles();
  assert.deepEqual([...packed].sort(), [...loadedFiles()].sort());
  for (const f of packed) assert.ok(fs.existsSync(path.join(ROOT, f)), f);
  assert.ok(!packed.some((f) => f.startsWith("tests/")));
});

test("the manifest asks for no more than it did", () => {
  const m = JSON.parse(read("manifest.json"));
  assert.deepEqual(m.permissions, ["offscreen", "storage"]);
  assert.deepEqual([...m.host_permissions].sort(), [...m.content_scripts[0].matches].sort());
});
