// Service worker: owns the offscreen document that hosts ONNX Runtime.
//
// MV3 service workers have no DOM and no canvas, and WebAssembly in a worker
// is awkward. The offscreen document is the supported place to run WASM
// inference, so the flow is:
//
//   content script --pixels--> background --relay--> offscreen (ORT) --text--> back
//
// The offscreen document is created lazily and reused for the tab's lifetime.

const OFFSCREEN_PATH = "offscreen.html";
let creating = null;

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

async function ensureOffscreen() {
  if (await offscreenExists()) return;
  if (creating) return creating;
  creating = chrome.offscreen
    .createDocument({
      url: OFFSCREEN_PATH,
      reasons: ["WORKERS"],
      justification: "Run the local ONNX captcha model (no network access)."
    })
    .catch((err) => {
      // A concurrent call can win the race; an existing document is fine.
      if (!/single offscreen/i.test(String(err))) throw err;
    })
    .finally(() => {
      creating = null;
    });
  return creating;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  // Messages addressed to the offscreen document are handled there.
  if (!msg || msg.target === "offscreen") return false;

  if (msg.type !== "CAPTCHA_SOLVE") return false;

  (async () => {
    try {
      await ensureOffscreen();
      const res = await chrome.runtime.sendMessage({
        target: "offscreen",
        type: "CAPTCHA_SOLVE_OFFSCREEN",
        pixels: msg.pixels
      });
      sendResponse(res);
    } catch (e) {
      sendResponse({ ok: false, error: String((e && e.message) || e) });
    }
  })();

  // Keep the message channel open for the async reply.
  return true;
});

// Status pill toggle: the toolbar icon and the keyboard shortcut both call
// this. chrome.storage.local is the single source of truth — flip it here, then
// tell the active tab so the change lands immediately. Other supported tabs
// pick the new value up from the storage change event.
const PILL_KEY = "pillVisible";

async function togglePillInActiveTab() {
  try {
    const { [PILL_KEY]: shown } = await chrome.storage.local.get({ [PILL_KEY]: false });
    const visible = !shown;
    await chrome.storage.local.set({ [PILL_KEY]: visible });

    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || tab.id == null) return;
    try {
      await chrome.tabs.sendMessage(tab.id, { type: "CAPTCHX_SET_PILL", visible });
    } catch (_) {
      // No content script on this tab (it is not a supported page): the setting
      // is stored, and supported tabs will pick it up when they load.
    }
  } catch (_) {
    // storage or tabs unavailable: nothing sensible to do
  }
}

chrome.action.onClicked.addListener(() => {
  togglePillInActiveTab();
});

chrome.commands.onCommand.addListener((command) => {
  if (command === "toggle-pill") togglePillInActiveTab();
});
