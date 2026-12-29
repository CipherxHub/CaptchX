/* Self test: run the model on a captcha image, entirely locally. */
const { W, H, toLuminance } = globalThis.CaptchXCore;

// The same loader, preprocessing and decoder the extension uses.
const reader = globalThis.CaptchXModel.createReader(globalThis.ort, (path) =>
  chrome.runtime.getURL(path)
);

const out = document.getElementById("out");
const preview = document.getElementById("preview");
const scaled = document.getElementById("scaled");
const fileInput = document.getElementById("file");
const dataUrlBox = document.getElementById("dataUrl");
const runButton = document.getElementById("run");

fileInput.addEventListener("change", () => {
  const f = fileInput.files && fileInput.files[0];
  if (!f) return;
  const file = new FileReader();
  file.onload = () => {
    dataUrlBox.value = file.result;
    loadPreview();
  };
  file.onerror = () => {
    out.textContent = "error: could not read that file";
  };
  file.readAsDataURL(f);
});

function loadPreview() {
  const v = dataUrlBox.value.trim();
  // Only inline images: this page must not fetch anything from the network.
  preview.hidden = !v.startsWith("data:image/");
  if (!preview.hidden) preview.src = v;
}
dataUrlBox.addEventListener("input", loadPreview);

async function run() {
  const src = dataUrlBox.value.trim();
  if (!src) {
    out.textContent = "no image";
    return;
  }
  if (!src.startsWith("data:image/")) {
    out.textContent = "error: expected a data:image/... URL";
    return;
  }
  out.textContent = "loading model…";

  const img = new Image();
  img.src = src;
  await img.decode();

  const ctx = scaled.getContext("2d", { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.clearRect(0, 0, W, H);
  ctx.drawImage(img, 0, 0, W, H);
  const pixels = toLuminance(ctx.getImageData(0, 0, W, H).data);

  const t0 = performance.now();
  await reader.load();
  const t1 = performance.now();
  const { text, dims } = await reader.read(pixels);
  const t2 = performance.now();
  out.textContent =
    "text: " + text +
    "\ndims: " + dims.join("x") +
    "\nload: " + Math.round(t1 - t0) + "ms" +
    "\ninfer: " + Math.round(t2 - t1) + "ms";
}

runButton.addEventListener("click", async () => {
  runButton.disabled = true;
  try {
    await run();
  } catch (e) {
    out.textContent = "error: " + ((e && e.message) || e);
  } finally {
    runButton.disabled = false;
  }
});
