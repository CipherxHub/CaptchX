// Content script: finds the captcha image, rasterises it to the model's input
// format, asks the background/offscreen pipeline for the text, and fills the
// login form. Runs on the hosts listed in the manifest.
//
// The captcha is served inline in #captchaBlock as a base64 data: URL. Re-solving
// is driven by a watchdog that compares the image `src`: the site's refresh
// option can swap the src asynchronously (or replace the <img>), so waiting for
// a MutationObserver to see an already-decoded image misses it. Comparing src is
// robust to both.

(() => {
  "use strict";
  if (window.__captchaSolverLoaded) return;
  window.__captchaSolverLoaded = true;

  const W = 200;
  const H = 40;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // A login captcha is always exactly six upper-case alphanumerics. Anything
  // else means the model misread or dropped a glyph, so the answer is discarded
  // and a fresh captcha is requested instead of filling in a wrong answer.
  const CAPTCHA_LEN = 6;
  const CAPTCHA_RE = /^[0-9A-Z]{6}$/;
  const REJECT_PACE_MS = 900; // between retries while the readings are short
  const REJECT_PACE_MAX_MS = 15000; // backoff cap if a page keeps failing

  let inFlight = false;
  let lastSolvedSrc = null;
  let lastSolvedText = null;
  let cooldownUntil = 0;
  let rejects = 0;

  // ---- DOM helpers -------------------------------------------------------

  function isCaptchaImg(img) {
    if (!img || !img.src || !img.src.startsWith("data:image/")) return false;
    if (!img.complete || img.naturalWidth < 100 || img.naturalHeight < 20) return false;
    const ratio = img.naturalWidth / img.naturalHeight;
    return ratio > 3 && ratio < 7; // 200x40 = 5:1
  }

  function findCaptchaImg() {
    const block = document.querySelector("#captchaBlock");
    if (block) {
      const img = block.querySelector("img");
      if (img) return img;
    }
    return (
      Array.from(document.images).find(
        (i) => i.src && i.src.startsWith("data:image/") &&
               i.naturalWidth > 0 && i.naturalWidth / i.naturalHeight > 3
      ) || null
    );
  }

  function findFields() {
    const text =
      document.querySelector(
        'input[name="captchaStr"], #captchaStr, input[id*="captcha" i]'
      ) || null;
    const hidden = document.querySelector('input[name="gResponse"]') || null;
    return { text, hidden };
  }

  function isLoginForm() {
    const user = document.querySelector('input[name="username"], #username');
    const pass = document.querySelector('input[name="password"]');
    if (!user || !pass) return false;
    // A dashboard's "change password" form also has username + password, so
    // require a login-page marker: the form posts to /login, or the captcha
    // controls are present. This keeps the extension off every other page.
    const form = user.closest("form");
    const action = (form && form.getAttribute("action")) || "";
    if (/login/i.test(action)) return true;
    return !!document.querySelector(
      '#captchaBlock, #captchaStr, input[name="captchaStr"], #button-addon2'
    );
  }

  function toGrayscale(img) {
    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, 0, 0, W, H);
    const data = ctx.getImageData(0, 0, W, H).data;
    const out = new Array(W * H);
    for (let i = 0, p = 0; p < out.length; i += 4, p++) {
      out[p] = (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) | 0;
    }
    return out;
  }

  function setNativeValue(el, value) {
    const proto =
      el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  // ---- Status pill -------------------------------------------------------

  // The pill is hidden by default: solving needs no UI. The toolbar icon (or
  // Alt+Shift+X) toggles it, and the choice is remembered across pages.
  //
  // chrome.storage.local is the single source of truth. Only the background
  // writes it; every tab renders whatever is stored. Flipping locally instead
  // would let two tabs disagree and race each other.
  const PILL_KEY = "pillVisible";
  let pillVisible = false;

  let pill = null;
  let statusEl = null;

  function applyPillVisibility() {
    if (pill) pill.style.display = pillVisible ? "flex" : "none";
  }

  function applyPill(next) {
    pillVisible = !!next;
    if (!active) return; // dormant pages show no UI at all
    ensurePill();
    applyPillVisibility();
  }

  function loadPillPref() {
    try {
      chrome.storage.local.get({ [PILL_KEY]: false }, (v) => {
        applyPill(v[PILL_KEY]);
      });
    } catch (_) {}
    // Follow the setting whenever any tab (or the toolbar icon) changes it.
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== "local" || !changes[PILL_KEY]) return;
        applyPill(changes[PILL_KEY].newValue);
      });
    } catch (_) {}
  }

  // Sent by the background for the active tab, so the toggle is immediate even
  // before the storage change event arrives.
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.type === "CAPTCHX_SET_PILL") {
      applyPill(msg.visible);
      sendResponse({ ok: true, visible: pillVisible });
    }
    return false;
  });

  function ensurePill() {
    if (pill && document.body.contains(pill)) return;
    pill = document.createElement("div");
    pill.id = "__captcha_solver";
    Object.assign(pill.style, {
      position: "fixed",
      right: "12px",
      bottom: "12px",
      zIndex: "2147483647",
      display: "none",
      gap: "8px",
      alignItems: "center",
      padding: "6px 10px",
      borderRadius: "8px",
      font: "12px/1.4 system-ui, sans-serif",
      color: "#fff",
      background: "rgba(20,20,24,.85)",
      boxShadow: "0 2px 8px rgba(0,0,0,.35)",
      userSelect: "none"
    });

    statusEl = document.createElement("span");
    statusEl.textContent = "captcha: idle";

    const btn = document.createElement("button");
    btn.textContent = "Solve";
    Object.assign(btn.style, {
      cursor: "pointer",
      border: "0",
      borderRadius: "6px",
      padding: "3px 8px",
      font: "inherit",
      color: "#08121a",
      background: "#6cd6ff"
    });
    btn.addEventListener("click", () => ensureAndSolve(true));

    pill.appendChild(statusEl);
    pill.appendChild(btn);
    document.body.appendChild(pill);
    applyPillVisibility();
  }

  function showStatus(text) {
    if (!active) return; // dormant pages show no UI at all
    ensurePill();
    statusEl.textContent = "captcha: " + text;
  }

  // ---- Recovery when the captcha image is missing -----------------------

  // The site's own control is: <button id="button-addon2" onclick="loadCaptcha()">.
  // Match that first (it is the one that actually works), then fall back to
  // any control whose id/class/onclick hints at a refresh.
  function findRefreshControl() {
    const block = document.querySelector("#captchaBlock");
    const blockScope = block || document;
    const explicit =
      blockScope.querySelector('#button-addon2, [onclick*="loadCaptcha" i]') ||
      document.querySelector('#button-addon2, [onclick*="loadCaptcha" i]');
    if (explicit) return explicit;

    const scope = block ? block.closest("form") || block.parentElement : null;
    if (!scope) return null;
    const cands = Array.from(scope.querySelectorAll("button, a, i, span, img"));
    return (
      cands.find((el) =>
        /refresh|reload|new ?captcha|regen/i.test(
          `${el.id} ${el.className} ${el.title || ""} ${el.getAttribute("onclick") || ""}`
        )
      ) || null
    );
  }

  function triggerRefresh() {
    const ctl = findRefreshControl();
    if (!ctl) return false;
    try {
      ctl.click();
      return true;
    } catch (_) {
      return false;
    }
  }

  // The site sometimes renders the login form with no captcha block at all,
  // which needs a page reload (the site's own refresh control is inside the
  // block). The budget is per tab (sessionStorage) and only resets when a
  // captcha is actually solved, so a permanently broken page cannot reload
  // forever.
  function maybeReload() {
    if (!isLoginForm()) return;
    const key = "__captcha_reloads";
    let n = 0;
    try {
      n = parseInt(sessionStorage.getItem(key) || "0", 10) || 0;
    } catch (_) {}
    if (n >= 3) {
      showStatus("captcha missing — reload the page");
      return;
    }
    n += 1;
    try {
      sessionStorage.setItem(key, String(n));
    } catch (_) {}
    const wait = 600 * Math.pow(2, n - 1); // 0.6 s, 1.2 s, 2.4 s
    showStatus("captcha missing — reloading");
    setTimeout(() => location.reload(), wait);
  }

  function clearReloadCount() {
    try {
      sessionStorage.removeItem("__captcha_reloads");
    } catch (_) {}
  }

  // ---- Solve flow --------------------------------------------------------

  // Returns true if a solve was dispatched for the current image.
  function solveNow(manual) {
    const img = findCaptchaImg();
    if (!isCaptchaImg(img)) {
      if (manual) showStatus("captcha not loaded yet");
      return false;
    }
    const { text, hidden } = findFields();
    if (!text) {
      if (manual) showStatus("captcha field not found");
      return false;
    }
    if (inFlight) return false;

    let pixels;
    try {
      pixels = toGrayscale(img);
    } catch (e) {
      showStatus("rasterise failed");
      return false;
    }

    const srcAtSolve = img.src;
    inFlight = true;
    showStatus("reading…");

    chrome.runtime.sendMessage({ type: "CAPTCHA_SOLVE", pixels }, (res) => {
      inFlight = false;
      // The login screen may have gone away while the model was running (a
      // submit landed, or the page navigated). Never touch a page we are no
      // longer active on.
      if (!active) return;
      if (chrome.runtime.lastError) {
        showStatus("error: " + chrome.runtime.lastError.message);
        cooldownUntil = Date.now() + 4000;
        return;
      }
      if (!res || !res.ok) {
        showStatus("failed: " + ((res && res.error) || "unknown"));
        cooldownUntil = Date.now() + 5000;
        return;
      }

      // Only a full six-character reading is an answer. A short or malformed
      // reading means a glyph was dropped, so the field stays empty and the
      // captcha is replaced until something readable comes back.
      if (!CAPTCHA_RE.test(res.text)) {
        lastSolvedSrc = null; // do not treat this image as solved
        lastSolvedText = null;
        rejects += 1;
        // Retry forever, but slow down if a page keeps producing short
        // readings, so a broken captcha cannot spin the refresh control.
        const over = Math.min(rejects - 1, 5);
        const pace = Math.min(REJECT_PACE_MS * Math.pow(1.8, over), REJECT_PACE_MAX_MS);
        cooldownUntil = Date.now() + pace;
        showStatus(`"${res.text}" is not ${CAPTCHA_LEN} chars — refreshing (${rejects})`);
        if (!triggerRefresh()) maybeReload();
        return;
      }

      rejects = 0;
      lastSolvedSrc = srcAtSolve;
      lastSolvedText = res.text;
      clearReloadCount();
      setNativeValue(text, res.text);
      if (hidden) hidden.value = res.text;
      showStatus(res.text + " (" + res.ms + "ms)");
    });
    return true;
  }

  // Manual / boot path: wait for the image, poke refresh, then reload once.
  async function ensureAndSolve(manual) {
    if (!manual && !isLoginForm()) return;
    for (let attempt = 0; attempt < 6; attempt++) {
      if (isCaptchaImg(findCaptchaImg())) {
        if (solveNow(manual)) return;
      }
      if (attempt > 0 && attempt % 2 === 0 && triggerRefresh()) {
        showStatus("refreshing captcha…");
      }
      await sleep(1200);
    }
    if (manual) {
      showStatus("captcha not available");
      return;
    }
    showStatus("captcha not loading…");
    maybeReload();
  }

  // ---- Watchdog: re-solve whenever the captcha image changes -------------

  let watchdog = null;

  function tick() {
    if (!active) return;
    if (inFlight) return;
    if (Date.now() < cooldownUntil) return;

    // The login form disappearing means the login screen is behind us. Give it
    // a few ticks so a transient DOM swap does not kill the extension, then go
    // dormant: no pill, no interval, no solving.
    if (!isLoginScreen()) {
      missingTicks += 1;
      if (missingTicks >= 3) deactivate();
      return;
    }
    missingTicks = 0;

    const img = findCaptchaImg();
    if (!isCaptchaImg(img)) return;
    if (img.src === lastSolvedSrc) {
      // Same captcha: make sure the value is still in the field. The site clears
      // it on a failed submit without always issuing a new image.
      if (lastSolvedText) {
        const { text } = findFields();
        // Never fight the user: if they are typing in the field, leave it alone.
        if (text && !text.value && document.activeElement !== text) {
          setNativeValue(text, lastSolvedText);
          showStatus(lastSolvedText + " (refilled)");
        }
      }
      return;
    }
    solveNow(false);
  }

  function startWatchdog() {
    if (watchdog) return;
    // 400 ms is cheap (one querySelector) and catches src swaps, element
    // replacement, and late-decoding images alike.
    watchdog = setInterval(tick, 400);
  }

  function stopWatchdog() {
    if (!watchdog) return;
    clearInterval(watchdog);
    watchdog = null;
  }

  // ---- Activation: login screen only --------------------------------------

  // The content script is injected on every supported page, but the extension
  // only works on the login screen. Everywhere else it stays dormant:
  // no pill in the DOM, no timer running, no messages sent.

  let active = false;
  let dormantTimer = null;
  let missingTicks = 0;

  function isLoginScreen() {
    return isLoginForm() || !!document.querySelector("#captchaBlock");
  }

  function activate() {
    if (active) return;
    active = true;
    missingTicks = 0;
    ensurePill();
    startWatchdog();
    if (isLoginForm()) {
      ensureAndSolve(false); // recover if the captcha is missing at load
    } else {
      showStatus("waiting for login form");
    }
  }

  function deactivate() {
    if (!active) return;
    active = false;
    stopWatchdog();
    if (dormantTimer) {
      clearInterval(dormantTimer);
      dormantTimer = null;
    }
    if (pill) {
      pill.remove();
      pill = null;
      statusEl = null;
    }
    lastSolvedSrc = null;
    lastSolvedText = null;
    rejects = 0;
    cooldownUntil = 0;
    // If this page ever shows the login form again without a reload (logout),
    // come back to life for it. The watcher is bounded, so a dashboard that
    // stays put costs one 700 ms timer that stops after a minute.
    waitForLogin();
  }

  // On a page that is not the login screen yet (the role picker, a dashboard),
  // watch for the form to appear in-page for a bounded time. A real navigation
  // re-injects the script anyway, so this only covers in-page transitions.
  function waitForLogin() {
    if (dormantTimer) return;
    let ticks = 0;
    dormantTimer = setInterval(() => {
      ticks += 1;
      if (isLoginScreen()) {
        clearInterval(dormantTimer);
        dormantTimer = null;
        activate();
        return;
      }
      if (ticks >= 85) {
        // ~60 s: this page is not going to become a login form.
        clearInterval(dormantTimer);
        dormantTimer = null;
      }
    }, 700);
  }

  function boot() {
    loadPillPref(); // registers the visibility listener while there is no pill
    if (isLoginScreen()) activate();
    else waitForLogin();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
