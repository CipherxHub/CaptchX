// Small stand-ins for the browser: a manual clock, chrome.storage, and just
// enough DOM for the content script. Nothing here touches a real page.

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const HOST = "login.example.com";

const settle = () => new Promise((resolve) => setImmediate(resolve));

class Clock {
  constructor() {
    this.time = 1_000_000;
    this.nextId = 1;
    this.timers = new Map();
    this.fired = 0;
    this.setTimeout = (fn, ms = 0) => {
      const id = this.nextId++;
      this.timers.set(id, { fn, at: this.time + ms });
      return id;
    };
    this.clearTimeout = (id) => this.timers.delete(id);
  }

  async advance(ms) {
    const end = this.time + ms;
    for (;;) {
      await settle();
      const due = [...this.timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at);
      if (!due.length) break;
      const [id, t] = due[0];
      this.timers.delete(id);
      this.time = Math.max(this.time, t.at);
      this.fired += 1;
      t.fn();
    }
    this.time = end;
    await settle();
  }
}

function makeStorage(initial = {}) {
  const data = { ...initial };
  const listeners = [];
  return {
    data,
    local: {
      get: async (defaults) => ({ ...defaults, ...data }),
      set: async (change) => {
        Object.assign(data, change);
        for (const fn of listeners) fn(change, "local");
      }
    },
    onChanged: { addListener: (fn) => listeners.push(fn) }
  };
}

// Runs classic scripts in one shared global scope, as the browser does.
function runScripts(files, globals) {
  const context = vm.createContext(globals);
  for (const f of files) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, f), "utf8"), context, { filename: f });
  }
  return context;
}

// ---- DOM -------------------------------------------------------------------

function matchesOne(el, selector) {
  const m = /^([a-z]+)?(?:#([\w-]+))?((?:\[[^\]]+\])*)$/i.exec(selector.trim());
  if (!m) throw new Error("unsupported selector: " + selector);
  if (m[1] && el.tagName !== m[1].toUpperCase()) return false;
  if (m[2] && el.id !== m[2]) return false;
  for (const [, name, op, value] of m[3].matchAll(/\[([\w-]+)(\*?=)"([^"]*)"(?: i)?\]/g)) {
    const have = el.getAttribute(name);
    if (have === null) return false;
    if (op === "=" ? have !== value : !have.toLowerCase().includes(value.toLowerCase())) return false;
  }
  return true;
}

class El {
  constructor(tag, attrs = {}) {
    this.tagName = tag.toUpperCase();
    this.attrs = {};
    this.style = {};
    this.children = [];
    this.parentElement = null;
    this.listeners = {};
    this.textContent = "";
    this.className = "";
    for (const [k, v] of Object.entries(attrs)) this.setAttribute(k, v);
  }
  get id() {
    return this.attrs.id || "";
  }
  set id(v) {
    this.attrs.id = v;
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
  }
  getAttribute(k) {
    return k in this.attrs ? this.attrs[k] : null;
  }
  appendChild(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  remove() {
    if (this.parentElement) {
      this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
    }
    this.parentElement = null;
  }
  *walk() {
    for (const c of this.children) {
      yield c;
      yield* c.walk();
    }
  }
  contains(el) {
    return el === this || [...this.walk()].includes(el);
  }
  querySelectorAll(selector) {
    const parts = selector.split(",");
    return [...this.walk()].filter((el) => parts.some((p) => matchesOne(el, p)));
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
  closest(tag) {
    for (let el = this; el; el = el.parentElement) if (matchesOne(el, tag)) return el;
    return null;
  }
  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }
  removeEventListener(type, fn) {
    this.listeners[type] = (this.listeners[type] || []).filter((f) => f !== fn);
  }
  dispatchEvent(event) {
    event.target ||= this;
    for (const fn of [...(this.listeners[event.type] || [])]) fn(event);
  }
  click() {
    this.dispatchEvent({ type: "click" });
  }
  focus() {
    this.ownerDocument.activeElement = this;
  }
}

class InputEl extends El {
  constructor(attrs) {
    super("input", attrs);
    this.current = "";
  }
  get value() {
    return this.current;
  }
  set value(v) {
    this.current = String(v);
  }
}

function makeImage(name) {
  const img = new El("img");
  Object.assign(img, {
    src: "data:image/jpeg;base64," + name,
    complete: true,
    naturalWidth: 200,
    naturalHeight: 40
  });
  return img;
}

// A synthetic login page with the content script running in it.
//
//   answers  replies to CAPTCHA_SOLVE in order: a string, an object, or a
//            function returning a promise; the last one repeats
async function makePage({ stored = {}, answers = ["ABC123"], captcha = "one", login = true } = {}) {
  const clock = new Clock();
  const storage = makeStorage(stored);
  const page = { clock, storage, solves: [], errorStates: [], warmUps: 0, refreshes: 0, reloads: 0, canvases: 0 };

  const document = new El("document");
  const body = document.appendChild(new El("body"));
  Object.assign(document, { body, hidden: false, readyState: "complete", activeElement: body });
  Object.defineProperty(document, "images", { get: () => document.querySelectorAll("img") });
  document.createElement = (tag) => {
    const el = tag === "canvas" ? makeCanvas() : new El(tag);
    el.ownerDocument = document;
    return el;
  };
  function makeCanvas() {
    page.canvases += 1;
    const el = new El("canvas");
    el.getContext = () => ({
      clearRect() {},
      drawImage() {},
      getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) })
    });
    return el;
  }

  const form = new El("form", { action: "/login" });
  const block = new El("div", { id: "captchaBlock" });
  const field = new InputEl({ name: "captchaStr" });
  const hidden = new InputEl({ name: "gResponse" });
  const refresh = new El("button", { id: "button-addon2" });
  refresh.addEventListener("click", () => {
    page.refreshes += 1;
    if (page.onRefresh) page.onRefresh();
  });
  form.appendChild(new InputEl({ name: "username" }));
  form.appendChild(new InputEl({ name: "password" }));
  form.appendChild(block);
  block.appendChild(refresh);
  form.appendChild(field);
  form.appendChild(hidden);
  for (const el of form.walk()) el.ownerDocument = document;
  if (login) body.appendChild(form);

  // Events reach the document's capturing listeners before the target.
  const deliver = (el, event) => {
    event.target = el;
    document.dispatchEvent(event);
    el.dispatchEvent(event);
  };
  field.dispatchEvent = (event) => {
    event.target ||= field;
    document.dispatchEvent(event);
    El.prototype.dispatchEvent.call(field, event);
  };

  const runtime = {
    id: "test-id",
    sendMessage(msg) {
      if (!runtime.id) throw new Error("Extension context invalidated.");
      if (msg.type === "CAPTCHX_ERROR_STATE") {
        page.errorStates.push(msg.failed);
        return Promise.resolve();
      }
      if (msg.type === "CAPTCHX_WARM_UP") {
        page.warmUps += 1;
        return Promise.resolve();
      }
      page.solves.push(msg);
      const next = answers.length > 1 ? answers.shift() : answers[0];
      if (typeof next === "function") return next();
      return Promise.resolve(typeof next === "string" ? { ok: true, text: next, ms: 20 } : next);
    }
  };

  const session = new Map();
  const globals = {
    document,
    location: { hostname: HOST, reload: () => (page.reloads += 1) },
    sessionStorage: {
      getItem: (k) => session.get(k) ?? null,
      setItem: (k, v) => session.set(k, v),
      removeItem: (k) => session.delete(k)
    },
    chrome: { runtime, storage },
    Date: { now: () => clock.time },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    HTMLInputElement: InputEl,
    HTMLTextAreaElement: class {},
    Event: class {
      constructor(type) {
        this.type = type;
        this.isTrusted = false;
      }
    },
    btoa,
    atob,
    URL
  };
  globals.window = globals;

  Object.assign(page, {
    document,
    form,
    block,
    field,
    hidden,
    runtime,
    globals,
    showCaptcha(name) {
      for (const old of block.querySelectorAll("img")) old.remove();
      if (!name) return;
      const img = block.appendChild(makeImage(name));
      deliver(img, { type: "load", isTrusted: true });
    },
    type(text) {
      field.focus();
      field.value = text;
      field.dispatchEvent({ type: "input", isTrusted: true });
    },
    blur: () => (document.activeElement = body),
    setHidden(value) {
      document.hidden = value;
      document.dispatchEvent({ type: "visibilitychange" });
    },
    pill: () => document.querySelector("#__captcha_solver"),
    status: () => page.pill().children[0].textContent,
    press: (label) => page.pill().children.find((c) => c.textContent === label).click()
  });

  if (captcha) page.showCaptcha(captcha);
  runScripts(["lib/core.js", "lib/settings.js", "content.js"], globals);
  await settle();
  return page;
}

module.exports = { ROOT, HOST, Clock, settle, makeStorage, runScripts, makePage };
