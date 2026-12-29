const test = require("node:test");
const assert = require("node:assert/strict");
const Core = require("../lib/core.js");
const { HOST, Clock, settle, makeStorage, runScripts } = require("./helpers.js");

const PIXELS = Core.packPixels(new Uint8Array(Core.PIXELS));

// Runs the service worker. `documentReady` says whether the offscreen page
// already listens; creating it takes 50 ms.
function makeWorker({ exists = false, stored = {}, reply = { ok: true, text: "ABC123" } } = {}) {
  const clock = new Clock();
  const w = {
    clock, exists, documentReady: exists, created: 0, closed: 0, delivered: 0,
    reply, badges: [], optionsOpened: 0, storage: makeStorage(stored)
  };
  const events = {};
  const event = (name) => ({ addListener: (fn) => (events[name] = fn) });
  const chrome = {
    runtime: {
      id: "test-id",
      getManifest: () => ({
        action: { default_title: "CaptchX" },
        content_scripts: [{ matches: [`https://${HOST}/*`] }]
      }),
      getContexts: async () => (w.exists ? [{}] : []),
      openOptionsPage: async () => (w.optionsOpened += 1),
      onMessage: event("message"),
      async sendMessage() {
        if (!w.documentReady) {
          throw new Error("Could not establish connection. Receiving end does not exist.");
        }
        w.delivered += 1;
        return typeof w.reply === "function" ? w.reply() : w.reply;
      }
    },
    offscreen: {
      createDocument() {
        if (w.exists) return Promise.reject(new Error("Only a single offscreen document may be created."));
        w.created += 1;
        w.exists = true;
        return new Promise((resolve) =>
          clock.setTimeout(() => {
            w.documentReady = true;
            resolve();
          }, 50)
        );
      },
      async closeDocument() {
        w.closed += 1;
        w.exists = w.documentReady = false;
      }
    },
    action: {
      onClicked: event("clicked"),
      setBadgeText: async (b) => w.badges.push(b),
      setBadgeBackgroundColor: async () => {},
      setTitle: async () => {}
    },
    commands: { onCommand: event("command") },
    storage: w.storage
  };
  const globals = { chrome, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, URL, btoa, atob };
  globals.importScripts = (...files) => files.forEach((f) => runScriptIn(f));
  let context = null;
  const fs = require("node:fs");
  const path = require("node:path");
  const vm = require("node:vm");
  const runScriptIn = (f) =>
    vm.runInContext(fs.readFileSync(path.join(__dirname, "..", f), "utf8"), context, { filename: f });
  context = runScripts([], globals);
  runScriptIn("background.js");

  const page = { id: "test-id", tab: { id: 7 }, url: `https://${HOST}/login` };
  w.send = (msg, sender = page) =>
    new Promise((resolve) => {
      if (events.message(msg, sender, resolve) !== true) resolve("ignored");
    });
  w.solve = (sender) => w.send({ type: "CAPTCHA_SOLVE", pixels: PIXELS }, sender);
  w.idle = (sender = { id: "test-id" }) => w.send({ type: "CAPTCHX_OFFSCREEN_IDLE" }, sender);
  w.click = () => events.clicked();
  w.command = (name) => events.command(name);
  return w;
}

test("concurrent requests share one document and none is lost", async () => {
  const w = makeWorker();
  const first = w.solve();
  await settle(); // the document exists now, but its scripts are still loading
  const second = w.solve();
  await w.clock.advance(1000);
  assert.equal((await first).text, "ABC123");
  assert.equal((await second).text, "ABC123");
  assert.equal(w.created, 1);
  assert.equal(w.delivered, 2);
});

test("a restarted worker waits for a document that is still loading", async () => {
  const w = makeWorker({ exists: true });
  w.documentReady = false;
  const reply = w.solve();
  await w.clock.advance(250);
  w.documentReady = true;
  await w.clock.advance(100);
  assert.equal((await reply).text, "ABC123");
  assert.equal(w.delivered, 1);
});

test("a document that never answers is reported and replaced", async () => {
  const w = makeWorker({ exists: true });
  w.documentReady = false;
  const reply = w.solve();
  await w.clock.advance(5000);
  assert.match((await reply).error, /did not answer/);
  assert.equal(w.closed, 1);
});

test("a failed model load closes the document, so the next try is a clean one", async () => {
  const w = makeWorker({ reply: { ok: false, restart: true, error: "x" } });
  const reply = w.solve();
  await w.clock.advance(100);
  assert.equal((await reply).ok, false);
  await settle();
  assert.equal(w.closed, 1);
  w.reply = { ok: true, text: "ABC123" };
  const again = w.solve();
  await w.clock.advance(100);
  assert.equal((await again).ok, true);
  assert.equal(w.created, 2);
});

test("a login page gets the model ready, and its captcha shares that document", async () => {
  const w = makeWorker();
  w.send({ type: "CAPTCHX_WARM_UP" });
  await settle();
  const reply = w.solve();
  await w.clock.advance(1000);
  assert.equal((await reply).text, "ABC123");
  assert.equal(w.created, 1);

  const other = makeWorker();
  other.send({ type: "CAPTCHX_WARM_UP" }, { id: "test-id", tab: { id: 1 }, url: "https://other.example.net/" });
  await other.clock.advance(1000);
  assert.equal(other.created, 0, "not for other sites");
});

test("an idle document is closed, but not under a running request", async () => {
  let finish;
  const w = makeWorker({ exists: true, reply: () => new Promise((r) => (finish = r)) });
  const reply = w.solve();
  await settle();
  await w.idle();
  assert.equal(w.closed, 0);
  finish({ ok: true, text: "ABC123" });
  await reply;
  await w.idle({ id: "test-id", tab: { id: 7 }, url: `https://${HOST}/` });
  assert.equal(w.closed, 0, "a page cannot close it");
  await w.idle();
  assert.equal(w.closed, 1);
});

test("requests from anywhere else are ignored", async () => {
  const w = makeWorker({ exists: true });
  for (const sender of [
    { id: "other", tab: { id: 1 }, url: `https://${HOST}/` },
    { id: "test-id", tab: { id: 1 }, url: "https://other.example.net/" },
    { id: "test-id", url: `https://${HOST}/` }
  ]) {
    assert.equal(await w.solve(sender), "ignored");
  }
  assert.match((await w.send({ type: "CAPTCHA_SOLVE", pixels: "short" })).error, /bad pixel/);
  assert.equal(w.delivered, 0);
});

test("errors are mirrored on the tab's badge", async () => {
  const w = makeWorker();
  await w.send({ type: "CAPTCHX_ERROR_STATE", failed: true });
  await w.send({ type: "CAPTCHX_ERROR_STATE", failed: false });
  assert.deepEqual(w.badges.map((b) => [b.tabId, b.text]), [[7, "!"], [7, ""]]);
});

test("two quick toggles cancel out; when off, the options open instead", async () => {
  const w = makeWorker();
  w.click();
  w.command("toggle-pill");
  await settle();
  assert.equal(w.storage.data.pillVisible, false);
  w.click();
  await settle();
  assert.equal(w.storage.data.pillVisible, true);

  const off = makeWorker({ stored: { enabled: false } });
  off.click();
  await settle();
  assert.equal(off.optionsOpened, 1);
  assert.equal(off.storage.data.pillVisible, undefined);
});
