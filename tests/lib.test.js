const test = require("node:test");
const assert = require("node:assert/strict");
const Core = require("../lib/core.js");
const Settings = require("../lib/settings.js");
const Model = require("../lib/model.js");

test("only six upper-case alphanumerics count as an answer", () => {
  assert.ok(Core.isCaptchaText("6FW3KU"));
  for (const bad of ["ABC12", "ABC1234", "abc123", "ABC 12", "", null, undefined, 123456]) {
    assert.equal(Core.isCaptchaText(bad), false);
  }
});

test("luminance uses the documented weights, truncated", () => {
  const rgba = [255, 255, 255, 255, 0, 0, 0, 255, 255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255];
  assert.deepEqual([...Core.toLuminance(rgba)], [255, 0, 76, 149, 29]);
});

test("pixels survive packing, and are smaller than a JSON array", () => {
  const bytes = Uint8Array.from({ length: Core.PIXELS }, (_, i) => (i * 7) % 256);
  const packed = Core.packPixels(bytes);
  assert.ok(Core.isPackedPixels(packed));
  assert.deepEqual(Core.unpackPixels(packed), bytes);
  assert.ok(JSON.stringify(packed).length * 2 < JSON.stringify([...bytes]).length);
});

test("a buffer of the wrong size is refused", () => {
  for (const bad of [undefined, [], "", "AAAA", "=".repeat(Core.PIXELS * 2)]) {
    assert.throws(() => Core.unpackPixels(bad), /bad pixel buffer/);
  }
});

test("retry pauses grow and are bounded", () => {
  assert.equal(Core.rejectPaceMs(1), 900);
  assert.equal(Math.round(Core.rejectPaceMs(2)), 1620);
  assert.equal(Core.rejectPaceMs(50), 15000);
  assert.deepEqual([1, 2, 3, 4].map(Core.failurePaceMs), [5000, 10000, 20000, Infinity]);
});

test("mayFill protects what the user typed", () => {
  const base = { value: "", lastFilled: null, typedSrc: null, src: "b", focused: false };
  assert.equal(Core.mayFill(base), true);
  assert.equal(Core.mayFill({ ...base, value: "OLD123", lastFilled: "OLD123" }), true);
  assert.equal(Core.mayFill({ ...base, value: "XY", typedSrc: "b" }), false);
  assert.equal(Core.mayFill({ ...base, value: "XY", typedSrc: "a" }), true);
  assert.equal(Core.mayFill({ ...base, value: "XY" }), true);
  assert.equal(Core.mayFill({ ...base, value: "XY", focused: true }), false);
});

test("settings fall back to the defaults", () => {
  assert.deepEqual(Settings.normalise(undefined), { ...Settings.DEFAULTS, sitesOff: [] });
  assert.deepEqual(
    Settings.normalise({ enabled: 0, fillMode: "x", sitesOff: "no", pillVisible: 1 }),
    { pillVisible: false, enabled: true, fillMode: "fill", sitesOff: [] }
  );
  assert.deepEqual(Settings.normalise({ sitesOff: ["a.example.com", 5] }).sitesOff, ["a.example.com"]);
});

test("hosts come from the manifest, without duplicates", () => {
  const manifest = {
    content_scripts: [{ matches: ["https://a.example.com/*", "https://a.example.com/x/*"] },
                      { matches: ["*://*.example.org/*"] }]
  };
  assert.deepEqual(Settings.manifestHosts(manifest), ["a.example.com", "*.example.org"]);
  assert.ok(Settings.hostMatches("*.example.org", "login.example.org"));
  assert.ok(!Settings.hostMatches("*.example.org", "badexample.org"));
});

test("master switch and per-site switch", () => {
  const on = Settings.normalise({ sitesOff: ["a.example.com"] });
  assert.equal(Settings.runsOn(on, "a.example.com"), false);
  assert.equal(Settings.runsOn(on, "b.example.com"), true);
  assert.equal(Settings.runsOn({ ...on, enabled: false }, "b.example.com"), false);
});

test("sender checks", () => {
  const hosts = ["login.example.com"];
  const good = { id: "me", tab: { id: 1 }, url: "https://login.example.com/x" };
  assert.ok(Settings.isPageSender(good, "me", hosts));
  assert.ok(!Settings.isPageSender({ ...good, id: "other" }, "me", hosts));
  assert.ok(!Settings.isPageSender({ ...good, tab: undefined }, "me", hosts));
  assert.ok(!Settings.isPageSender({ ...good, url: "https://evil.example.net/" }, "me", hosts));
  assert.ok(!Settings.isPageSender({ ...good, url: "nonsense" }, "me", hosts));
  assert.ok(Settings.isInternalSender({ id: "me" }, "me"));
  assert.ok(!Settings.isInternalSender(good, "me"));
});

// One row of 37 scores per step, highest at the given index.
function scores(indices) {
  const data = new Float32Array(indices.length * 37);
  indices.forEach((k, t) => (data[t * 37 + k] = 1));
  return [[indices.length, 1, 37], data];
}

test("CTC decoding collapses repeats and drops blanks", () => {
  assert.equal(Model.ctcDecode(...scores([0, 7, 7, 0, 7, 11, 36, 0])), "66AZ");
  assert.equal(Model.ctcDecode(...scores([0, 0, 0])), "");
});

test("pixels are normalised to [-1, 1]", () => {
  const out = Model.normalisePixels(Uint8Array.of(0, 255));
  assert.deepEqual([...out], [-1, 1]);
});

function fakeOrt(create) {
  return {
    env: { wasm: {} },
    Tensor: class {
      constructor(type, data, dims) {
        Object.assign(this, { type, data, dims });
      }
    },
    InferenceSession: { create }
  };
}

test("the model is loaded once, and the wasm bytes are released", async (t) => {
  const { gzipSync } = require("node:zlib");
  t.mock.method(globalThis, "fetch", async () => new Response(gzipSync("bytes")));
  const [dims, data] = scores([11, 12, 13]);
  let created = 0;
  let wasm = null;
  const ort = fakeOrt(async () => {
    created += 1;
    wasm = ort.env.wasm.wasmBinary;
    return { inputNames: ["i"], outputNames: ["o"], run: async () => ({ o: { dims, data } }) };
  });
  const reader = Model.createReader(ort, (p) => "https://example.com/" + p);
  const pixels = new Uint8Array(8000);
  const [a, b] = await Promise.all([reader.read(pixels), reader.read(pixels)]);
  assert.equal(a.text + b.text, "ABCABC");
  assert.equal(created, 1);
  assert.equal(Buffer.from(wasm).toString(), "bytes");
  assert.equal(ort.env.wasm.wasmBinary, undefined);
  assert.equal(globalThis.fetch.mock.callCount(), 2);
  await assert.rejects(reader.read(new Uint8Array(5)), /bad pixel buffer/);
});
