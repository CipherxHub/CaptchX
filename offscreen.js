// Runs the CRNN+CTC model. Mirrors CaptchaOcrPlugin.java so browser output
// matches the Android app for the same image.
//
//   input : float32 [1, 1, 40, 200]  grayscale normalised to [-1, 1]
//   output: float32 [50, 1, 37]      0 = CTC blank, 1..36 = "0".."z"
//
// The listener is registered synchronously at load so it is ready before the
// WASM runtime finishes initialising. Init runs eagerly so the user's first
// solve is already warm.

const W = 200;
const H = 40;
const VOCAB = "0123456789abcdefghijklmnopqrstuvwxyz";

let initPromise = null;

// Both big assets are shipped gzip-compressed and inflated in memory, because
// on-disk size is what the user pays for and nothing is served over the network:
// runtime 10.5 MB -> 2.8 MB, model 5.1 MB -> 4.0 MB.
async function fetchGz(url) {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error("gz " + resp.status + " " + url);
  const gz = await resp.arrayBuffer();
  const stream = new Blob([gz]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function loadWasm() {
  if (typeof ort === "undefined") throw new Error("onnxruntime-web failed to load");
  // Threads need SharedArrayBuffer, which requires a cross-origin-isolated
  // page. The manifest opts the extension pages in; fall back to 1 otherwise.
  const hw = navigator.hardwareConcurrency || 1;
  ort.env.wasm.numThreads =
    typeof crossOriginIsolated !== "undefined" && crossOriginIsolated
      ? Math.max(1, Math.min(4, hw))
      : 1;
  try {
    const gzUrl = chrome.runtime.getURL("vendor/ort/ort-wasm-simd-threaded.wasm.gz");
    ort.env.wasm.wasmBinary = await fetchGz(gzUrl);
  } catch (_) {
    ort.env.wasm.wasmPaths = chrome.runtime.getURL("vendor/ort/");
  }
}

function init() {
  if (!initPromise) {
    initPromise = (async () => {
      await loadWasm();
      const buf = await fetchGz(chrome.runtime.getURL("model/captcha.onnx.gz"));
      const opts = { executionProviders: ["wasm"], graphOptimizationLevel: "all" };
      let session;
      try {
        session = await ort.InferenceSession.create(new Uint8Array(buf), opts);
      } catch (e) {
        // Threads/SharedArrayBuffer unavailable despite the manifest opt-in.
        ort.env.wasm.numThreads = 1;
        session = await ort.InferenceSession.create(new Uint8Array(buf), opts);
      }
      // Warm up so the first real solve does not pay kernel-compile cost.
      const zeros = new Float32Array(W * H);
      const t = new ort.Tensor("float32", zeros, [1, 1, H, W]);
      const feeds = {};
      feeds[session.inputNames[0]] = t;
      await session.run(feeds);
      return session;
    })().catch((e) => {
      initPromise = null; // allow a retry on the next solve
      throw e;
    });
  }
  return initPromise;
}

function ctcDecode(dims, data) {
  const T = dims[0];
  const B = dims[1];
  const C = dims[2];
  let out = "";
  let prev = -1;
  for (let t = 0; t < T; t++) {
    const base = t * B * C;
    let best = 0;
    for (let k = 1; k < C; k++) {
      if (data[base + k] > data[base + best]) best = k;
    }
    if (best !== prev && best !== 0) {
      const vi = best - 1; // vocab 1..36 -> 0..35
      if (vi >= 0 && vi < VOCAB.length) out += VOCAB[vi].toUpperCase();
    }
    prev = best;
  }
  return out;
}

async function solve(pixels) {
  const t0 = performance.now();
  const session = await init();

  if (!Array.isArray(pixels) || pixels.length !== W * H) {
    throw new Error("bad pixel buffer: expected " + W * H);
  }

  const input = new Float32Array(W * H);
  for (let i = 0; i < input.length; i++) {
    // (v/255 - 0.5) / 0.5 -> [-1, 1], matching the training preprocessing.
    input[i] = (pixels[i] / 255 - 0.5) / 0.5;
  }

  const tensor = new ort.Tensor("float32", input, [1, 1, H, W]);
  const feeds = {};
  feeds[session.inputNames[0]] = tensor;
  const result = await session.run(feeds);
  const out = result[session.outputNames[0]];

  return { ok: true, text: ctcDecode(out.dims, out.data), ms: Math.round(performance.now() - t0) };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== "offscreen") return false;
  if (msg.type !== "CAPTCHA_SOLVE_OFFSCREEN") return false;

  solve(msg.pixels)
    .then(sendResponse)
    .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));

  return true;
});

// Start warming immediately; errors surface on the first solve.
init().catch(() => {});
