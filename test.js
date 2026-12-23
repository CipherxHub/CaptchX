/* Self test: run the model on a captcha image, entirely locally. */
const W = 200, H = 40;
const VOCAB = "0123456789abcdefghijklmnopqrstuvwxyz";
let sessionPromise = null;

async function getSession() {
  if (!sessionPromise) {
    const hw = navigator.hardwareConcurrency || 1;
    ort.env.wasm.numThreads =
      typeof crossOriginIsolated !== "undefined" && crossOriginIsolated
        ? Math.max(1, Math.min(4, hw))
        : 1;
    // Same gzip + wasmBinary path the offscreen host uses.
    const gunzip = async (url) => {
      const gz = await (await fetch(url)).arrayBuffer();
      const stream = new Blob([gz]).stream().pipeThrough(new DecompressionStream("gzip"));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    };
    ort.env.wasm.wasmBinary = await gunzip(
      chrome.runtime.getURL("vendor/ort/ort-wasm-simd-threaded.wasm.gz")
    );
    ort.env.wasm.wasmPaths = chrome.runtime.getURL("vendor/ort/");
    const buf = await gunzip(chrome.runtime.getURL("model/captcha.onnx.gz"));
    sessionPromise = ort.InferenceSession.create(buf, {
      executionProviders: ["wasm"],
      graphOptimizationLevel: "all"
    });
  }
  return sessionPromise;
}

function ctcDecode(dims, data) {
  const T = dims[0], B = dims[1], C = dims[2];
  let out = "", prev = -1;
  for (let t = 0; t < T; t++) {
    const base = t * B * C;
    let best = 0;
    for (let k = 1; k < C; k++) if (data[base + k] > data[base + best]) best = k;
    if (best !== prev && best !== 0) {
      const vi = best - 1;
      if (vi >= 0 && vi < VOCAB.length) out += VOCAB[vi].toUpperCase();
    }
    prev = best;
  }
  return out;
}

const out = document.getElementById("out");
const preview = document.getElementById("preview");
const scaled = document.getElementById("scaled");
const fileInput = document.getElementById("file");
const dataUrlBox = document.getElementById("dataUrl");

fileInput.addEventListener("change", () => {
  const f = fileInput.files && fileInput.files[0];
  if (!f) return;
  const reader = new FileReader();
  reader.onload = () => { dataUrlBox.value = reader.result; loadPreview(); };
  reader.readAsDataURL(f);
});

function loadPreview() {
  const v = dataUrlBox.value.trim();
  if (!v) return;
  preview.src = v;
  preview.hidden = false;
}
dataUrlBox.addEventListener("input", loadPreview);

document.getElementById("run").addEventListener("click", async () => {
  const src = dataUrlBox.value.trim() || preview.src;
  if (!src) { out.textContent = "no image"; return; }
  out.textContent = "loading model…";
  try {
    const img = new Image();
    img.src = src;
    await img.decode();

    const ctx = scaled.getContext("2d", { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, 0, 0, W, H);
    const d = ctx.getImageData(0, 0, W, H).data;

    const input = new Float32Array(W * H);
    for (let i = 0, p = 0; p < input.length; i += 4, p++) {
      const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      input[p] = (lum / 255 - 0.5) / 0.5;
    }

    const t0 = performance.now();
    const session = await getSession();
    const tensor = new ort.Tensor("float32", input, [1, 1, H, W]);
    const res = await session.run({ [session.inputNames[0]]: tensor });
    const o = res[session.outputNames[0]];
    const text = ctcDecode(o.dims, o.data);
    const ms = Math.round(performance.now() - t0);
    out.textContent = "text: " + text + "\ndims: " + o.dims.join("x") + "\ninfer: " + ms + "ms";
  } catch (e) {
    out.textContent = "error: " + ((e && e.message) || e);
  }
});
