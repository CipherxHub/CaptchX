const test = require("node:test");
const assert = require("node:assert/strict");
const Core = require("../lib/core.js");
const { Clock, settle, runScripts } = require("./helpers.js");

const PIXELS = Core.packPixels(new Uint8Array(Core.PIXELS));

function makeOffscreen(reader) {
  const clock = new Clock();
  const sent = [];
  let listener = null;
  const chrome = {
    runtime: {
      id: "test-id",
      getURL: (p) => p,
      sendMessage: async (msg) => sent.push(msg.type),
      onMessage: { addListener: (fn) => (listener = fn) }
    }
  };
  const globals = {
    chrome, atob, btoa, URL,
    performance: { now: () => clock.time },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    CaptchXModel: { createReader: () => reader }
  };
  runScripts(["lib/core.js", "lib/settings.js", "offscreen.js"], globals);
  const ask = (pixels, sender = { id: "test-id" }) =>
    new Promise((resolve) => {
      const msg = { target: "offscreen", type: "CAPTCHA_SOLVE_OFFSCREEN", pixels };
      if (listener(msg, sender, resolve) !== true) resolve("ignored");
    });
  const keepWarm = (sender = { id: "test-id" }) =>
    listener({ target: "offscreen", type: "CAPTCHX_KEEP_WARM" }, sender, () => {});
  return { clock, sent, ask, keepWarm };
}

test("answers the service worker, and nobody else", async () => {
  const o = makeOffscreen({ load: async () => {}, read: async () => ({ text: "ABC123" }) });
  assert.equal((await o.ask(PIXELS)).text, "ABC123");
  assert.equal(await o.ask(PIXELS, { id: "test-id", tab: { id: 1 } }), "ignored");
  assert.equal(await o.ask(PIXELS, { id: "other" }), "ignored");
  assert.match((await o.ask([1, 2, 3])).error, /bad pixel buffer/);
});

test("a failed load asks for a new document", async () => {
  const o = makeOffscreen({
    load: async () => {
      throw new Error("no wasm");
    }
  });
  const res = await o.ask(PIXELS);
  assert.equal(res.ok, false);
  assert.equal(res.restart, true);
  assert.match(res.error, /no wasm/);
});

test("reports being idle ten minutes after the last captcha or open login page", async () => {
  const o = makeOffscreen({ load: async () => {}, read: async () => ({ text: "ABC123" }) });
  await o.clock.advance(500_000);
  await o.ask(PIXELS);
  await o.clock.advance(500_000);
  o.keepWarm();
  await o.clock.advance(500_000);
  assert.deepEqual(o.sent, []);
  o.keepWarm({ id: "other" });
  await o.clock.advance(100_000);
  await settle();
  assert.deepEqual(o.sent, ["CAPTCHX_OFFSCREEN_IDLE"]);
});
