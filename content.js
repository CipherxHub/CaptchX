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

  const Core = globalThis.CaptchXCore;
  const Settings = globalThis.CaptchXSettings;
  const { W, H, CAPTCHA_LEN } = Core;

  const POLL_MS = 400; // while waiting for a captcha or an answer
  const SETTLED_MS = 1200; // once the current image has been dealt with
  const DORMANT_MS = 700; // on a page that is not the login screen (yet)
  const DORMANT_TICKS = 85; // ~60 s, then stop looking
  const RECOVER_MS = 1200; // between attempts to get a missing captcha
  const REPLY_TIMEOUT_MS = 30000;
  const WARM_EVERY_MS = 60000; // keeps the model loaded while a login page is open

  const FIELD_SELECTOR = 'input[name="captchaStr"], #captchaStr, input[id*="captcha" i]';

  let settings = Settings.normalise(null);
  let running = false; // switched on for this site
  let active = false; // on the login screen
  let gone = false; // the extension was reloaded or removed; this copy is dead

  let inFlight = null; // { src, manual } while the model works on an image
  let triedSrc = null; // the image last given to the model
  let lastSolvedSrc = null; // the image that needs no further reading
  let lastSolvedText = null; // its text, if the reading was good
  let cooldownUntil = 0;
  let rejects = 0;
  let failures = 0;

  let lastFilled = null; // what we last wrote into the field
  let filledSrc = null; // the image that text belongs to
  let typedSrc = null; // the image showing when the user last typed
  let hiddenByUs = null; // what we last wrote into the hidden field

  const now = () => Date.now();
  const suggesting = () => settings.fillMode === "suggest";

  // After the extension is reloaded, old content scripts keep running but every
  // chrome.* call throws. The runtime id disappears at that moment.
  function extensionAlive() {
    try {
      return !!chrome.runtime.id;
    } catch (_) {
      return false;
    }
  }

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
    const text = document.querySelector(FIELD_SELECTOR) || null;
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

  function isLoginScreen() {
    return isLoginForm() || !!document.querySelector("#captchaBlock");
  }

  let raster = null; // one canvas, reused for every captcha

  function rasterise(img) {
    if (!raster) {
      const canvas = document.createElement("canvas");
      canvas.width = W;
      canvas.height = H;
      raster = canvas.getContext("2d", { willReadFrequently: true });
      raster.imageSmoothingEnabled = true;
      raster.imageSmoothingQuality = "high";
    }
    raster.clearRect(0, 0, W, H);
    raster.drawImage(img, 0, 0, W, H);
    return Core.packPixels(Core.toLuminance(raster.getImageData(0, 0, W, H).data));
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
  // Alt+Shift+X) toggles it, and the choice is remembered across pages. It also
  // shows itself while a suggestion waits for a confirmation.
  let pill = null;
  let statusEl = null;
  let useBtn = null;
  let suggestion = null; // { text, src } waiting for the user
  let errorShown = false;

  function pillButton(label, title, onClick) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = label;
    btn.title = title;
    Object.assign(btn.style, {
      cursor: "pointer",
      border: "0",
      borderRadius: "6px",
      padding: "3px 8px",
      font: "inherit",
      color: "#08121a",
      background: "#6cd6ff",
      outlineOffset: "2px"
    });
    // The site's stylesheet may remove focus outlines; keep ours visible.
    btn.addEventListener("focus", () => {
      btn.style.outline = "2px solid #fff";
    });
    btn.addEventListener("blur", () => {
      btn.style.outline = "";
    });
    btn.addEventListener("click", onClick);
    return btn;
  }

  function ensurePill() {
    if (pill && document.body.contains(pill)) return;
    pill = document.createElement("div");
    pill.id = "__captcha_solver";
    pill.setAttribute("role", "region");
    pill.setAttribute("aria-label", "CaptchX");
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
      border: "1px solid #fff",
      font: "13px/1.4 system-ui, sans-serif",
      color: "#fff",
      background: "#141418",
      boxShadow: "0 2px 8px rgba(0,0,0,.35)"
    });

    // Screen readers announce changes here without moving the focus.
    statusEl = document.createElement("span");
    statusEl.setAttribute("role", "status");
    statusEl.setAttribute("aria-live", "polite");
    statusEl.setAttribute("aria-atomic", "true");
    statusEl.textContent = "captcha: idle";

    useBtn = pillButton("Use", "Fill in this reading", useSuggestion);
    const solveBtn = pillButton("Solve", "Read the captcha again", () => recover(true));

    pill.appendChild(statusEl);
    pill.appendChild(useBtn);
    pill.appendChild(solveBtn);
    document.body.appendChild(pill);
    renderPill();
  }

  function renderPill() {
    if (!pill) return;
    pill.style.display = settings.pillVisible || suggestion ? "flex" : "none";
    pill.style.background = errorShown ? "#7a1410" : "#141418";
    useBtn.style.display = suggestion ? "" : "none";
  }

  function showStatus(text, isError) {
    if (!active) return; // dormant pages show no UI at all
    ensurePill();
    // Colour alone does not carry the error, so it is also spelled out.
    const line = (isError ? "captcha error: " : "captcha: ") + text;
    if (statusEl.textContent !== line) statusEl.textContent = line;
    setErrorState(!!isError);
    renderPill();
  }

  // Mirrored on the toolbar icon, because the pill is normally hidden.
  function setErrorState(failed) {
    if (failed === errorShown) return;
    errorShown = failed;
    try {
      chrome.runtime.sendMessage({ type: "CAPTCHX_ERROR_STATE", failed }).catch(() => {});
    } catch (_) {
      // extension reloaded: there is no icon to update
    }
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
  const RELOADS_KEY = "__captcha_reloads";
  let reloadTimer = null;

  function maybeReload(stillNeeded) {
    if (reloadTimer || !isLoginForm()) return;
    let n;
    try {
      n = parseInt(sessionStorage.getItem(RELOADS_KEY) || "0", 10) || 0;
      if (n < 3) sessionStorage.setItem(RELOADS_KEY, String(n + 1));
    } catch (_) {
      n = 3; // reloads cannot be counted here, so they cannot be bounded
    }
    if (n >= 3) {
      showStatus("captcha missing — reload the page", true);
      return;
    }
    showStatus("captcha missing — reloading");
    reloadTimer = setTimeout(() => {
      reloadTimer = null;
      // The captcha may have turned up in the meantime, and a reload would then
      // throw away whatever the user has typed into the form.
      if (active && extensionAlive() && isLoginForm() && stillNeeded()) location.reload();
    }, 600 * Math.pow(2, n)); // 0.6 s, 1.2 s, 2.4 s
  }

  function clearReloadCount() {
    try {
      sessionStorage.removeItem(RELOADS_KEY);
    } catch (_) {}
  }

  // ---- Solve flow --------------------------------------------------------

  // Resolves with the reply; never rejects and never hangs.
  async function askModel(pixels) {
    let timer = null;
    try {
      const reply = chrome.runtime.sendMessage({ type: "CAPTCHA_SOLVE", pixels });
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, error: "no answer" }), REPLY_TIMEOUT_MS);
      });
      return (await Promise.race([reply, timeout])) || { ok: false, error: "no answer" };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    } finally {
      clearTimeout(timer);
    }
  }

  // Loading the model takes far longer than reading a captcha, so it starts as
  // soon as the login screen shows, usually before the captcha has arrived.
  let warmedAt = -Infinity;

  function warmUp() {
    if (now() - warmedAt < WARM_EVERY_MS || cooldownUntil === Infinity) return;
    warmedAt = now();
    try {
      chrome.runtime.sendMessage({ type: "CAPTCHX_WARM_UP" }).catch(() => {});
    } catch (_) {
      // extension reloaded: onTimer() notices
    }
  }

  // Reads the current image, if there is one and no other reading is running.
  async function solveNow(manual) {
    if (inFlight) return;
    const img = findCaptchaImg();
    if (!isCaptchaImg(img)) {
      if (manual) showStatus("captcha not loaded yet");
      return;
    }
    const src = img.src;
    if (!findFields().text) {
      showStatus("captcha field not found", true);
      return;
    }

    const job = { src, manual };
    inFlight = job;
    triedSrc = src;
    suggestion = null;
    showStatus("reading…");

    let res;
    try {
      res = await askModel(rasterise(img));
    } catch (e) {
      res = { ok: false, error: "could not read the image" };
    }

    // The login screen may have gone away while the model was running (a submit
    // landed, or the page navigated). Never touch a page we are no longer
    // active on.
    if (inFlight !== job) return;
    inFlight = null;
    if (!extensionAlive()) {
      retire();
      return;
    }

    // The answer belongs to `src`. If another captcha is showing by now, drop
    // it; the watchdog reads the new one.
    const current = findCaptchaImg();
    if (!current || current.src !== src) {
      showStatus("captcha changed");
      lookNow();
      return;
    }

    if (!res.ok) onFailure(res.error || "unknown error");
    else if (!Core.isCaptchaText(res.text)) onReject(src, res.text);
    else onAnswer(src, res.text, res.ms, job.manual);
  }

  function onFailure(error) {
    failures += 1;
    const pace = Core.failurePaceMs(failures);
    cooldownUntil = now() + pace;
    showStatus(pace === Infinity ? error + " — press Solve to try again" : error, true);
  }

  // Only a full six-character reading is an answer. A short or malformed
  // reading means a glyph was dropped, so the field stays empty and the captcha
  // is replaced until something readable comes back.
  function onReject(src, text) {
    failures = 0;
    const what = `"${text}" is not ${CAPTCHA_LEN} chars`;

    // Do not replace an image the user has already typed an answer for, and do
    // not press the site's buttons when only suggestions were asked for.
    if (typedSrc === src || suggesting()) {
      lastSolvedSrc = src;
      lastSolvedText = null;
      showStatus(what + " — type it in, or refresh the image", true);
      return;
    }

    lastSolvedSrc = null; // do not treat this image as solved
    lastSolvedText = null;
    rejects += 1;
    // Retry forever, but slow down if a page keeps producing short readings,
    // so a broken captcha cannot spin the refresh control.
    cooldownUntil = now() + Core.rejectPaceMs(rejects);
    showStatus(`${what} — refreshing (${rejects})`);
    if (!triggerRefresh()) {
      maybeReload(() => {
        const img = findCaptchaImg();
        return !img || img.src === src;
      });
    }
  }

  function onAnswer(src, text, ms, manual) {
    rejects = 0;
    failures = 0;
    cooldownUntil = 0;
    lastSolvedSrc = src;
    lastSolvedText = text;
    clearReloadCount();

    if (suggesting()) {
      suggestion = { text, src };
      showStatus(`${text} — press Use to fill it in`);
      return;
    }

    const { text: field } = findFields();
    if (field && !manual) {
      const focused = document.activeElement === field;
      if (!Core.mayFill({ value: field.value, lastFilled, typedSrc, src, focused })) {
        showStatus(`${text} — kept what you typed`);
        return;
      }
    }
    if (fill(text, src)) showStatus(`${text} (${ms}ms)`);
  }

  function fill(text, src) {
    const { text: field, hidden } = findFields();
    if (!field) {
      showStatus("captcha field not found", true);
      return false;
    }
    lastFilled = text;
    filledSrc = src;
    typedSrc = null;
    setNativeValue(field, text);
    if (hidden) {
      hidden.value = text;
      hiddenByUs = text;
    }
    return true;
  }

  function useSuggestion() {
    if (!suggestion) return;
    const { text, src } = suggestion;
    suggestion = null;
    const img = findCaptchaImg();
    if (!img || img.src !== src) {
      showStatus("captcha changed");
      wakeWatchdog();
      return;
    }
    if (!fill(text, src)) return;
    showStatus(`${text} (filled)`);
    const { text: field } = findFields();
    if (field) field.focus(); // the Use button has just disappeared
  }

  // Remember which image the user was typing for, and keep the hidden copy in
  // step when they correct a reading. Our own events are not trusted ones.
  function onUserInput(event) {
    if (!active || !event.isTrusted) return;
    const { text, hidden } = findFields();
    if (!text || event.target !== text) return;
    const img = findCaptchaImg();
    typedSrc = img ? img.src : null;
    if (hidden && hiddenByUs !== null && hidden.value === hiddenByUs) {
      hidden.value = text.value;
      hiddenByUs = text.value;
    }
  }

  // Manual / boot path: wait for the image, poke refresh, then reload once.
  // Only one of these runs at a time; a newer one replaces an older one.
  let recovery = 0;

  async function recover(manual) {
    if (!active) return;
    if (!extensionAlive()) {
      retire();
      return;
    }
    const run = ++recovery;
    if (manual) {
      failures = 0;
      cooldownUntil = 0;
    }
    for (let attempt = 0; attempt < 6; attempt++) {
      const img = findCaptchaImg();
      if (isCaptchaImg(img)) {
        // Being read already: a press of Solve still counts for that reading.
        if (inFlight) inFlight.manual = inFlight.manual || manual;
        else if (manual || img.src !== lastSolvedSrc) solveNow(manual);
        return;
      }
      if (attempt > 0 && attempt % 2 === 0 && (manual || !suggesting()) && triggerRefresh()) {
        showStatus("refreshing captcha…");
      } else if (manual && attempt === 0) {
        showStatus("captcha not loaded yet");
      }
      await sleepWhileVisible(RECOVER_MS);
      if (run !== recovery || !active) return;
    }
    if (manual || suggesting()) {
      showStatus("captcha not available", true);
      return;
    }
    showStatus("captcha not loading…");
    maybeReload(() => !isCaptchaImg(findCaptchaImg()));
  }

  // ---- Watchdog: re-solve whenever the captcha image changes -------------

  let timer = null;
  let timerDue = 0;
  let missingTicks = 0;
  let dormantTicks = 0;
  let visibleWaiters = [];

  function schedule(ms) {
    clearTimeout(timer);
    timer = null;
    // No polling in a hidden tab; onVisibility() picks up from there.
    if (gone || !running || document.hidden) return;
    timerDue = now() + ms;
    timer = setTimeout(onTimer, ms);
  }

  // Back to the normal pace after something changed.
  function wakeWatchdog() {
    if (active && timer && timerDue - now() > POLL_MS) schedule(POLL_MS);
  }

  function lookNow() {
    schedule(0);
  }

  function onTimer() {
    timer = null;
    if (!extensionAlive()) {
      retire();
      return;
    }
    if (active) {
      schedule(watch());
      return;
    }
    // Not the login screen yet (the role picker, a dashboard): look for the
    // form to appear in-page for a bounded time. A real navigation re-injects
    // the script anyway, so this only covers in-page transitions.
    if (isLoginScreen()) {
      activate();
      return;
    }
    dormantTicks += 1;
    if (dormantTicks < DORMANT_TICKS) schedule(DORMANT_MS);
  }

  // One look at the page. Returns the delay until the next one.
  function watch() {
    // The login form disappearing means the login screen is behind us. Give it
    // a few ticks so a transient DOM swap does not kill the extension, then go
    // dormant: no pill, no solving.
    if (!isLoginScreen()) {
      missingTicks += 1;
      if (missingTicks >= 3) {
        deactivate();
        return DORMANT_MS;
      }
      return POLL_MS;
    }
    missingTicks = 0;
    warmUp();
    if (inFlight) return POLL_MS;

    const img = findCaptchaImg();
    if (!isCaptchaImg(img)) return POLL_MS;
    if (img.src === lastSolvedSrc) {
      refill();
      return SETTLED_MS;
    }
    // A new image is worth trying even after giving up on the previous one.
    if (cooldownUntil === Infinity && img.src !== triedSrc) cooldownUntil = 0;
    if (cooldownUntil === Infinity) return SETTLED_MS;
    if (now() < cooldownUntil) return Math.min(POLL_MS, cooldownUntil - now());
    solveNow(false);
    return POLL_MS;
  }

  // Same captcha: make sure the value is still in the field. The site clears it
  // on a failed submit without always issuing a new image.
  function refill() {
    if (!lastSolvedText || filledSrc !== lastSolvedSrc) return; // not filled by us
    if (typedSrc === lastSolvedSrc) return; // the user took over
    const { text } = findFields();
    if (text && !text.value && document.activeElement !== text) {
      if (fill(lastSolvedText, lastSolvedSrc)) showStatus(lastSolvedText + " (refilled)");
    }
  }

  function sleepWhileVisible(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms)).then(() =>
      document.hidden ? new Promise((resolve) => visibleWaiters.push(resolve)) : undefined
    );
  }

  function onVisibility() {
    if (document.hidden) {
      clearTimeout(timer);
      timer = null;
      return;
    }
    const waiting = visibleWaiters;
    visibleWaiters = [];
    waiting.forEach((resolve) => resolve());
    if (running && !timer && (active || dormantTicks < DORMANT_TICKS)) schedule(0);
  }

  // `load` does not bubble, but it can be captured: a captcha is read the moment
  // it has loaded, without waiting for the next look at the page. Any other
  // image only brings a settled watchdog back to its normal pace.
  function onImageLoad(event) {
    const img = event.target;
    if (!img || img.tagName !== "IMG") return;
    if (isCaptchaImg(img)) lookNow();
    else wakeWatchdog();
  }

  // ---- Activation: login screen only --------------------------------------

  // The content script is injected on every supported page, but the extension
  // only works on the login screen. Everywhere else it stays dormant: no pill
  // in the DOM, no messages sent, and after a minute no timer either.

  function activate() {
    if (active) return;
    active = true;
    missingTicks = 0;
    ensurePill();
    warmUp();
    schedule(POLL_MS);
    if (isLoginForm()) {
      recover(false); // recover if the captcha is missing at load
    } else {
      showStatus("waiting for login form");
    }
  }

  function deactivate() {
    if (!active) return;
    setErrorState(false);
    active = false;
    recovery += 1; // stops a recover() loop
    clearTimeout(reloadTimer);
    reloadTimer = null;
    if (pill) {
      pill.remove();
      pill = null;
      statusEl = null;
      useBtn = null;
    }
    suggestion = null;
    inFlight = null;
    lastSolvedSrc = null;
    lastSolvedText = null;
    lastFilled = null;
    filledSrc = null;
    typedSrc = null;
    hiddenByUs = null;
    triedSrc = null;
    raster = null;
    rejects = 0;
    failures = 0;
    cooldownUntil = 0;
    // If this page ever shows the login form again without a reload (logout),
    // come back to life for it, for a bounded time.
    dormantTicks = 0;
  }

  // The extension was updated, reloaded or removed. This copy can do nothing
  // any more, so it takes its timers, listeners and pill with it.
  function retire() {
    if (gone) return;
    gone = true;
    clearTimeout(timer);
    timer = null;
    deactivate();
    document.removeEventListener("visibilitychange", onVisibility);
    document.removeEventListener("input", onUserInput, true);
    document.removeEventListener("load", onImageLoad, true);
  }

  // ---- Settings -----------------------------------------------------------

  function applySettings(next) {
    const modeChanged = next.fillMode !== settings.fillMode;
    settings = next;
    const shouldRun = Settings.runsOn(settings, location.hostname);
    if (shouldRun !== running) {
      running = shouldRun;
      if (running) {
        dormantTicks = 0;
        if (isLoginScreen()) activate();
        else schedule(DORMANT_MS);
      } else {
        deactivate();
        clearTimeout(timer);
        timer = null;
      }
    } else if (active && modeChanged) {
      if (suggestion) {
        suggestion = null;
        showStatus("idle");
      }
      if (filledSrc !== lastSolvedSrc) lastSolvedSrc = null; // read again in the new mode
    }
    renderPill();
  }

  // chrome.storage.local is the single source of truth, and every tab renders
  // whatever is stored. Reads can finish out of order; only the newest counts.
  let settingsRead = 0;

  async function loadSettings() {
    const read = ++settingsRead;
    let stored = null;
    try {
      stored = await chrome.storage.local.get(Settings.DEFAULTS);
    } catch (_) {
      // storage unavailable: run with the defaults
    }
    if (read === settingsRead && !gone) applySettings(Settings.normalise(stored));
  }

  function boot() {
    document.addEventListener("visibilitychange", onVisibility);
    document.addEventListener("input", onUserInput, true);
    document.addEventListener("load", onImageLoad, true);
    try {
      chrome.storage.onChanged.addListener((_changes, area) => {
        if (area === "local") loadSettings();
      });
    } catch (_) {}
    loadSettings();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
