// Loads and runs the CRNN+CTC model. Shared by the offscreen document and the
// self-test page, so both really do run the same code.
//
//   input : float32 [1, 1, 40, 200]  grayscale normalised to [-1, 1]
//   output: float32 [50, 1, 37]      0 = CTC blank, 1..36 = "0".."z"

(() => {
  "use strict";

  const W = 200;
  const H = 40;
  const VOCAB = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";

  // (v/255 - 0.5) / 0.5 -> [-1, 1], matching the training preprocessing.
  function normalisePixels(bytes) {
    const out = new Float32Array(bytes.length);
    for (let i = 0; i < out.length; i++) out[i] = (bytes[i] / 255 - 0.5) / 0.5;
    return out;
  }

  function ctcDecode(dims, data) {
    const [T, B, C] = dims;
    let out = "";
    let prev = -1;
    for (let t = 0; t < T; t++) {
      const base = t * B * C;
      let best = 0;
      for (let k = 1; k < C; k++) {
        if (data[base + k] > data[base + best]) best = k;
      }
      if (best !== prev && best !== 0) out += VOCAB[best - 1] || "";
      prev = best;
    }
    return out;
  }

  // Both big assets ship gzip-compressed, because on-disk size is what the user
  // pays for. They are inflated as they are read, without an extra copy of the
  // compressed file in memory.
  async function fetchGz(url) {
    const resp = await fetch(url);
    if (!resp.ok) throw new Error("gz " + resp.status + " " + url);
    const inflated = resp.body.pipeThrough(new DecompressionStream("gzip"));
    return new Uint8Array(await new Response(inflated).arrayBuffer());
  }

  // Returns { load, read }. The model is loaded at most once; a failed load can
  // be tried again, although ONNX Runtime itself only starts once per page.
  function createReader(ort, assetUrl) {
    let loading = null;

    async function open() {
      if (!ort) throw new Error("onnxruntime-web failed to load");
      // Threads need SharedArrayBuffer, which requires a cross-origin-isolated
      // page. The manifest opts the extension pages in; use 1 otherwise.
      ort.env.wasm.numThreads = globalThis.crossOriginIsolated
        ? Math.max(1, Math.min(4, navigator.hardwareConcurrency || 1))
        : 1;

      const [wasm, model] = await Promise.all([
        fetchGz(assetUrl("vendor/ort/ort-wasm-simd-threaded.wasm.gz")),
        fetchGz(assetUrl("model/captcha.onnx.gz"))
      ]);
      ort.env.wasm.wasmBinary = wasm;
      try {
        const session = await ort.InferenceSession.create(model, {
          executionProviders: ["wasm"],
          graphOptimizationLevel: "all"
        });
        // Warm up so the first real solve does not pay kernel-compile cost.
        await run(session, new Float32Array(W * H));
        return session;
      } finally {
        // Compiled by now; do not keep 10 MB of source bytes alive.
        ort.env.wasm.wasmBinary = undefined;
      }
    }

    async function run(session, input) {
      const tensor = new ort.Tensor("float32", input, [1, 1, H, W]);
      const result = await session.run({ [session.inputNames[0]]: tensor });
      return result[session.outputNames[0]];
    }

    function load() {
      if (!loading) {
        loading = open().catch((e) => {
          loading = null;
          throw e;
        });
      }
      return loading;
    }

    async function read(bytes) {
      if (bytes.length !== W * H) throw new Error("bad pixel buffer: expected " + W * H);
      const session = await load();
      const out = await run(session, normalisePixels(bytes));
      return { text: ctcDecode(out.dims, out.data), dims: out.dims };
    }

    return { load, read };
  }

  const api = { normalisePixels, ctcDecode, fetchGz, createReader };

  globalThis.CaptchXModel = api;
  if (typeof module === "object" && module.exports) module.exports = api;
})();
