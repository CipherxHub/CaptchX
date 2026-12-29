// Offscreen document: hosts ONNX Runtime and answers the service worker.
//
// The listener is registered synchronously at load so it is ready before the
// WASM runtime finishes initialising. The document is only created once a login
// page is open, so loading starts right away.

const Core = globalThis.CaptchXCore;
const Settings = globalThis.CaptchXSettings;

// The loaded model is worth keeping between a few login attempts, but not for
// the rest of the day. Closing costs one start-up the next time.
const IDLE_CLOSE_MS = 10 * 60 * 1000;

const reader = globalThis.CaptchXModel.createReader(globalThis.ort, (path) =>
  chrome.runtime.getURL(path)
);

let busy = 0;
let idleTimer = null;

function restartIdleTimer() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    // The service worker closes this document, because only it knows whether
    // another request is already on its way here.
    if (!busy) chrome.runtime.sendMessage({ type: "CAPTCHX_OFFSCREEN_IDLE" }).catch(() => {});
    restartIdleTimer();
  }, IDLE_CLOSE_MS);
}

async function solve(packed) {
  const t0 = performance.now();
  const bytes = Core.unpackPixels(packed);
  try {
    await reader.load();
  } catch (e) {
    // ONNX Runtime refuses to start twice in one page, so a retry needs a new
    // document. `restart` tells the service worker to close this one.
    return { ok: false, restart: true, error: "model did not load: " + ((e && e.message) || e) };
  }
  const { text } = await reader.read(bytes);
  return { ok: true, text, ms: Math.round(performance.now() - t0) };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== "offscreen") return false;
  if (!Settings.isInternalSender(sender, chrome.runtime.id)) return false;
  if (msg.type === "CAPTCHX_KEEP_WARM") restartIdleTimer();
  if (msg.type !== "CAPTCHA_SOLVE_OFFSCREEN") return false;

  busy += 1;
  solve(msg.pixels)
    .catch((e) => ({ ok: false, error: String((e && e.message) || e) }))
    .then((res) => {
      busy -= 1;
      restartIdleTimer();
      sendResponse(res);
    });

  // Keep the message channel open for the async reply.
  return true;
});

restartIdleTimer();
reader.load().catch(() => {}); // errors surface on the first solve
