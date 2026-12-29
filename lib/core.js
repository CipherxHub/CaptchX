// Pure rules shared by the content script, the service worker and the tests.
// No DOM and no chrome APIs in here, and no build step: a classic script gets
// the global `CaptchXCore`, Node gets a module.

(() => {
  "use strict";

  const W = 200;
  const H = 40;
  const PIXELS = W * H;

  // A login captcha is always exactly six upper-case alphanumerics. Anything
  // else means the model misread or dropped a glyph, so it is not an answer.
  const CAPTCHA_LEN = 6;
  const CAPTCHA_RE = /^[0-9A-Z]{6}$/;

  function isCaptchaText(text) {
    return typeof text === "string" && CAPTCHA_RE.test(text);
  }

  // RGBA bytes -> one luminance byte per pixel.
  function toLuminance(rgba) {
    const out = new Uint8Array(rgba.length >> 2);
    for (let i = 0, p = 0; p < out.length; i += 4, p++) {
      out[p] = 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
    }
    return out;
  }

  // Extension messages are serialised as JSON, where a plain array of 8000
  // numbers is several times larger than the same bytes in base64.
  const PACKED_LEN = Math.ceil(PIXELS / 3) * 4;

  function packPixels(bytes) {
    return btoa(String.fromCharCode.apply(null, bytes));
  }

  function isPackedPixels(value) {
    return typeof value === "string" && value.length === PACKED_LEN;
  }

  function unpackPixels(packed) {
    if (!isPackedPixels(packed)) throw new Error("bad pixel buffer: expected " + PIXELS);
    const bin = atob(packed);
    if (bin.length !== PIXELS) throw new Error("bad pixel buffer: expected " + PIXELS);
    const out = new Uint8Array(PIXELS);
    for (let i = 0; i < PIXELS; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  // Pause after an unreadable image: 0.9 s, growing to 15 s.
  function rejectPaceMs(rejects) {
    const over = Math.min(Math.max(rejects, 1) - 1, 5);
    return Math.min(900 * Math.pow(1.8, over), 15000);
  }

  // Pause after the model or the message channel failed: 5 s, 10 s, 20 s, then
  // stop. Trying the same broken thing for ever only burns battery.
  const MAX_FAILURES = 4;

  function failurePaceMs(failures) {
    return failures >= MAX_FAILURES ? Infinity : 5000 * Math.pow(2, Math.max(failures, 1) - 1);
  }

  // May an automatic answer for the image `src` replace what is in the field?
  //
  //   value       what the field holds now
  //   lastFilled  what this extension last wrote there
  //   typedSrc    the image that was showing when the user last typed, or null
  //   focused     whether the field has focus
  function mayFill({ value, lastFilled, typedSrc, src, focused }) {
    if (!value) return true;
    if (value === lastFilled) return true;
    if (typedSrc) return typedSrc !== src; // text typed for an older image is stale
    // Text of unknown origin: restored by the browser, or typed before this
    // script loaded. Focus is the only hint left.
    return !focused;
  }

  const api = {
    W,
    H,
    PIXELS,
    CAPTCHA_LEN,
    MAX_FAILURES,
    isCaptchaText,
    toLuminance,
    packPixels,
    isPackedPixels,
    unpackPixels,
    rejectPaceMs,
    failurePaceMs,
    mayFill
  };

  globalThis.CaptchXCore = api;
  if (typeof module === "object" && module.exports) module.exports = api;
})();
