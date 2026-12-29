const test = require("node:test");
const assert = require("node:assert/strict");
const { makePage, settle } = require("./helpers.js");

function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
}
const answer = (text) => ({ ok: true, text, ms: 20 });

test("fills the field and its hidden copy, once per image", async () => {
  const page = await makePage();
  await page.clock.advance(10_000);
  assert.equal(page.field.value, "ABC123");
  assert.equal(page.hidden.value, "ABC123");
  assert.equal(page.solves.length, 1);
  assert.equal(page.refreshes, 0);
  assert.equal(page.pill().style.display, "none");
});

test("reads a new image and reuses the canvas", async () => {
  const page = await makePage({ answers: ["ABC123", "DEF456"] });
  await page.clock.advance(3000);
  page.showCaptcha("two");
  await page.clock.advance(0);
  assert.equal(page.field.value, "DEF456", "read as soon as it has loaded");
  assert.equal(page.solves.length, 2);
  assert.equal(page.canvases, 1);
});

test("an image that loads late is read once and not refreshed away", async () => {
  const page = await makePage({ captcha: null });
  await page.clock.advance(300);
  page.showCaptcha("one");
  await page.clock.advance(10_000);
  assert.equal(page.solves.length, 1);
  assert.equal(page.refreshes, 0);
  assert.equal(page.reloads, 0);
});

test("loads the model before the captcha arrives, and keeps it while the page is open", async () => {
  const page = await makePage({ captcha: null });
  assert.equal(page.warmUps, 1);
  assert.equal(page.solves.length, 0);
  page.showCaptcha("one");
  await page.clock.advance(5 * 60_000);
  assert.ok(page.warmUps >= 5 && page.warmUps <= 6, String(page.warmUps));

  page.setHidden(true);
  const before = page.warmUps;
  await page.clock.advance(5 * 60_000);
  assert.equal(page.warmUps, before, "not for a hidden tab");

  const elsewhere = await makePage({ login: false });
  await elsewhere.clock.advance(60_000);
  assert.equal(elsewhere.warmUps, 0);
});

test("a slow reading does not make it press refresh", async () => {
  const slow = deferred();
  const page = await makePage({ captcha: null, answers: [() => slow.promise] });
  await page.clock.advance(300);
  page.showCaptcha("one");
  await page.clock.advance(5000);
  assert.equal(page.refreshes, 0);
  slow.resolve(answer("ABC123"));
  await page.clock.advance(0);
  assert.equal(page.field.value, "ABC123");
});

test("drops an answer when the image changed while the model was running", async () => {
  const slow = deferred();
  const page = await makePage({ answers: [() => slow.promise, "DEF456"] });
  page.showCaptcha("two");
  slow.resolve(answer("ABC123"));
  await settle();
  assert.equal(page.field.value, "");
  await page.clock.advance(400);
  assert.equal(page.field.value, "DEF456");
});

test("never overwrites what the user typed for this image", async () => {
  const slow = deferred();
  const page = await makePage({ answers: [() => slow.promise, "DEF456"] });
  page.type("XY");
  slow.resolve(answer("ABC123"));
  await page.clock.advance(5000);
  assert.equal(page.field.value, "XY");
  assert.equal(page.hidden.value, "");
  assert.match(page.status(), /kept what you typed/);

  // Text typed for the previous image is stale once a new one is showing.
  page.showCaptcha("two");
  await page.clock.advance(400);
  assert.equal(page.field.value, "DEF456");
});

test("Solve replaces typed text, because the user asked for it", async () => {
  const page = await makePage();
  page.type("XY");
  page.press("Solve");
  await settle();
  assert.equal(page.field.value, "ABC123");
});

test("a correction by the user is copied to the hidden field and left alone", async () => {
  const page = await makePage();
  page.type("ABC128");
  assert.equal(page.hidden.value, "ABC128");
  page.type("");
  page.blur();
  await page.clock.advance(5000);
  assert.equal(page.field.value, "");
});

test("puts the answer back when the site clears the field", async () => {
  const page = await makePage();
  page.field.value = "";
  page.hidden.value = "";
  page.field.focus();
  await page.clock.advance(3000);
  assert.equal(page.field.value, "", "not while the field has focus");
  page.blur();
  await page.clock.advance(1200);
  assert.equal(page.field.value, "ABC123");
  assert.equal(page.hidden.value, "ABC123");
  assert.equal(page.solves.length, 1);
});

test("a short reading leaves the field empty and asks for a new image", async () => {
  const page = await makePage({ answers: ["ABC", "DEF456"] });
  assert.equal(page.field.value, "");
  assert.equal(page.refreshes, 1);
  page.showCaptcha("two");
  await page.clock.advance(800);
  assert.equal(page.solves.length, 1, "waits 0.9 s before reading again");
  await page.clock.advance(800);
  assert.equal(page.field.value, "DEF456");
});

test("a short reading does not refresh an image the user typed an answer for", async () => {
  const slow = deferred();
  const page = await makePage({ answers: [() => slow.promise] });
  page.type("ABC123");
  slow.resolve(answer("ABC"));
  await page.clock.advance(10_000);
  assert.equal(page.refreshes, 0);
  assert.equal(page.field.value, "ABC123");
});

test("failures back off, stop, and show an error until Solve is pressed", async () => {
  const page = await makePage({ answers: [{ ok: false, error: "boom" }] });
  await page.clock.advance(10 * 60_000);
  assert.equal(page.solves.length, 4);
  assert.match(page.status(), /^captcha error: boom — press Solve/);
  assert.equal(page.errorStates.at(-1), true);
  page.press("Solve");
  await settle();
  assert.equal(page.solves.length, 5);
});

test("a model that never answers does not block the page for ever", async () => {
  const page = await makePage({ answers: [() => new Promise(() => {}), "ABC123"] });
  await page.clock.advance(36_000);
  assert.equal(page.field.value, "ABC123");
});

test("suggest mode waits for the Use button", async () => {
  const page = await makePage({ stored: { fillMode: "suggest" } });
  await page.clock.advance(5000);
  assert.equal(page.field.value, "");
  assert.equal(page.hidden.value, "");
  assert.equal(page.pill().style.display, "flex");
  assert.match(page.status(), /ABC123 — press Use/);
  page.press("Use");
  assert.equal(page.field.value, "ABC123");
  assert.equal(page.pill().style.display, "none");
  assert.equal(page.document.activeElement, page.field);
});

test("suggest mode does not fill a suggestion for an older image", async () => {
  const page = await makePage({ stored: { fillMode: "suggest" } });
  page.showCaptcha("two");
  page.press("Use");
  assert.equal(page.field.value, "");
});

test("suggest mode never refreshes or reloads by itself", async () => {
  const unreadable = await makePage({ stored: { fillMode: "suggest" }, answers: ["ABC"] });
  await unreadable.clock.advance(60_000);
  assert.equal(unreadable.refreshes, 0);
  assert.equal(unreadable.solves.length, 1);

  const missing = await makePage({ stored: { fillMode: "suggest" }, captcha: null });
  await missing.clock.advance(60_000);
  assert.equal(missing.refreshes + missing.reloads, 0);
  assert.match(missing.status(), /not available/);
});

test("does nothing when switched off, and follows the switch", async () => {
  for (const off of [{ enabled: false }, { sitesOff: ["login.example.com"] }]) {
    const page = await makePage({ stored: off });
    await page.clock.advance(60_000);
    assert.equal(page.solves.length, 0);
    assert.equal(page.pill(), null);
    assert.equal(page.warmUps, 0);
    assert.equal(page.clock.fired, 0);

    await page.storage.local.set({ enabled: true, sitesOff: [] });
    await settle();
    assert.equal(page.field.value, "ABC123");

    await page.storage.local.set({ enabled: false });
    await settle();
    assert.equal(page.pill(), null);
    assert.equal(page.clock.timers.size, 0);
  }
});

test("the pill follows the stored setting", async () => {
  const page = await makePage();
  await page.storage.local.set({ pillVisible: true });
  await settle();
  assert.equal(page.pill().style.display, "flex");
  assert.equal(page.pill().children[0].getAttribute("aria-live"), "polite");
});

test("no polling while the tab is hidden", async () => {
  const page = await makePage();
  await page.clock.advance(2000);
  page.setHidden(true);
  const before = page.clock.fired;
  page.showCaptcha("two");
  await page.clock.advance(60_000);
  assert.equal(page.clock.fired, before);
  assert.equal(page.solves.length, 1);
  page.setHidden(false);
  await page.clock.advance(0);
  assert.equal(page.solves.length, 2);
});

test("a page without a login form is dropped after a minute", async () => {
  const page = await makePage({ login: false });
  await page.clock.advance(5 * 60_000);
  assert.equal(page.clock.timers.size, 0);
  assert.equal(page.clock.fired, 85);
  assert.equal(page.pill(), null);
  assert.equal(page.solves.length, 0);
});

test("goes dormant when the login form disappears", async () => {
  const page = await makePage();
  page.form.remove();
  await page.clock.advance(5000);
  assert.equal(page.pill(), null);
});

test("a missing captcha reloads the page, unless it turns up in time", async () => {
  const page = await makePage({ captcha: null });
  await page.clock.advance(7200);
  assert.match(page.status(), /reloading/);
  page.showCaptcha("one");
  await page.clock.advance(5000);
  assert.equal(page.reloads, 0);

  const broken = await makePage({ captcha: null });
  await broken.clock.advance(10_000);
  assert.equal(broken.reloads, 1);
});

test("does not reload when reloads cannot be counted", async () => {
  const page = await makePage({ captcha: null });
  page.globals.sessionStorage.setItem = () => {
    throw new Error("blocked");
  };
  await page.clock.advance(30_000);
  assert.equal(page.reloads, 0);
  assert.match(page.status(), /reload the page/);
});

test("stops cleanly when the extension is reloaded", async () => {
  const page = await makePage();
  page.runtime.id = undefined;
  page.showCaptcha("two");
  await page.clock.advance(5000);
  assert.equal(page.clock.timers.size, 0);
  assert.equal(page.pill(), null);
  assert.equal(page.document.listeners.input.length, 0);
});
