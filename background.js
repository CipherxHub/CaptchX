// Service worker: owns the offscreen document that hosts ONNX Runtime.
//
// MV3 service workers have no DOM and no canvas, and WebAssembly in a worker
// is awkward. The offscreen document is the supported place to run WASM
// inference, so the flow is:
//
//   content script --pixels--> background --relay--> offscreen (ORT) --text--> back
//
// The offscreen document is created when a login page opens, reused, and closed
// again when it has been idle for a while. This worker can be stopped and
// restarted at any time, so nothing here assumes its variables survived.

importScripts("lib/core.js", "lib/settings.js");

const Core = globalThis.CaptchXCore;
const Settings = globalThis.CaptchXSettings;

const OFFSCREEN_PATH = "offscreen.html";
const HOSTS = Settings.manifestHosts(chrome.runtime.getManifest());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- Offscreen document lifecycle ----------------------------------------

let creating = null;
let closing = null;
let pending = 0; // requests that need the document
let restartWanted = false;

async function offscreenExists() {
  try {
    if (chrome.runtime.getContexts) {
      const contexts = await chrome.runtime.getContexts({
        contextTypes: ["OFFSCREEN_DOCUMENT"]
      });
      return contexts.length > 0;
    }
  } catch (_) {
    // getContexts is unavailable on older Chrome; fall through to create.
  }
  return false;
}

async function openOffscreen() {
  if (await offscreenExists()) return;
  try {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_PATH,
      reasons: ["WORKERS"],
      justification: "Run the local ONNX captcha model (no network access)."
    });
  } catch (err) {
    // An existing document is fine: it may be left from before a restart.
    if (!/single offscreen/i.test(String(err))) throw err;
  }
}

// `creating` is checked before anything else. The document already counts as
// existing while its scripts are still loading, so asking offscreenExists()
// first would let a second caller send a message nobody receives.
async function ensureOffscreen() {
  while (closing) await closing;
  if (!creating) {
    creating = openOffscreen().finally(() => {
      creating = null;
    });
  }
  return creating;
}

function closeOffscreenIfUnused() {
  if (pending || creating || closing) return;
  restartWanted = false;
  closing = chrome.offscreen
    .closeDocument()
    .catch(() => {}) // already gone
    .finally(() => {
      closing = null;
    });
}

// Delivers one request. If this worker was restarted while the document was
// loading, the document exists but does not listen yet, so an undelivered
// message is sent again a few times. A delivered one never is.
async function askOffscreen(pixels) {
  for (let attempt = 0; attempt < 10; attempt++) {
    if (attempt) await sleep(100);
    await ensureOffscreen();
    try {
      const res = await chrome.runtime.sendMessage({
        target: "offscreen",
        type: "CAPTCHA_SOLVE_OFFSCREEN",
        pixels
      });
      if (res) return res;
    } catch (e) {
      if (!/receiving end does not exist/i.test(String(e))) throw e;
    }
  }
  restartWanted = true;
  throw new Error("the model page did not answer");
}

// A login page is open: have the model ready before its captcha arrives, and
// tell a document that is already there not to close yet.
async function warmUp() {
  await ensureOffscreen();
  await chrome.runtime.sendMessage({ target: "offscreen", type: "CAPTCHX_KEEP_WARM" });
}

async function solve(pixels) {
  if (!Core.isPackedPixels(pixels)) return { ok: false, error: "bad pixel buffer" };
  pending += 1;
  try {
    const res = await askOffscreen(pixels);
    if (res.restart) restartWanted = true;
    return res;
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  } finally {
    pending -= 1;
    if (restartWanted) closeOffscreenIfUnused();
  }
}

// ---- Error badge ----------------------------------------------------------

// The status pill is hidden by default, so a failure is also shown on the
// toolbar icon. The browser clears a tab's badge when it navigates.
async function setErrorBadge(tabId, failed) {
  try {
    await Promise.all([
      chrome.action.setBadgeBackgroundColor({ tabId, color: "#b3261e" }),
      chrome.action.setBadgeText({ tabId, text: failed ? "!" : "" }),
      chrome.action.setTitle({
        tabId,
        title: failed
          ? "CaptchX — could not read the captcha. Click to show or hide the status pill"
          : chrome.runtime.getManifest().action.default_title
      })
    ]);
  } catch (_) {
    // The tab was closed in the meantime.
  }
}

// ---- Messages -------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Messages addressed to the offscreen document are handled there.
  if (!msg || msg.target === "offscreen") return false;

  if (msg.type === "CAPTCHX_OFFSCREEN_IDLE") {
    if (Settings.isInternalSender(sender, chrome.runtime.id)) closeOffscreenIfUnused();
    return false;
  }

  if (!Settings.isPageSender(sender, chrome.runtime.id, HOSTS)) return false;

  if (msg.type === "CAPTCHX_ERROR_STATE") {
    setErrorBadge(sender.tab.id, msg.failed === true);
    return false;
  }

  if (msg.type === "CAPTCHX_WARM_UP") {
    warmUp().catch(() => {}); // a real problem shows up on the first captcha
    return false;
  }

  if (msg.type !== "CAPTCHA_SOLVE") return false;

  solve(msg.pixels).then(sendResponse);

  // Keep the message channel open for the async reply.
  return true;
});

// ---- Status pill toggle ---------------------------------------------------

// The toolbar icon and the keyboard shortcut both call this.
// chrome.storage.local is the single source of truth: flip it here, and every
// supported tab follows the storage change event. Toggles run one after the
// other, so two quick presses cannot both read the same old value.
let toggling = Promise.resolve();

function togglePill() {
  toggling = toggling.then(async () => {
    try {
      const settings = Settings.normalise(await chrome.storage.local.get(Settings.DEFAULTS));
      if (!settings.enabled) {
        // Nothing can appear while CaptchX is off, so show the switch instead.
        await chrome.runtime.openOptionsPage();
        return;
      }
      await chrome.storage.local.set({ pillVisible: !settings.pillVisible });
    } catch (_) {
      // storage unavailable: nothing sensible to do
    }
  });
  return toggling;
}

chrome.action.onClicked.addListener(() => {
  togglePill();
});

chrome.commands.onCommand.addListener((command) => {
  if (command === "toggle-pill") togglePill();
});
