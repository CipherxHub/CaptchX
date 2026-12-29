# CaptchX in detail

The short version is in the [README](../README.md).

## What it does

- Watches the login form on any supported host and finds the captcha image
  (`#captchaBlock img`, an inline `data:image/jpeg`).
- Works **only on the login screen**. Every other page stays untouched: no pill,
  no timer, no messages, and it does not look at anything after you log in.
- Rasterises it to 200×40 grayscale and normalises it the same way the training
  pipeline did.
- Runs the bundled CRNN in WebAssembly via ONNX Runtime Web (in an MV3 offscreen
  document, because service workers have no DOM or canvas).
- Writes the decoded text into `input[name="captchaStr"]` (and `gResponse` when
  the form has one).
- Re-solves whenever the captcha image changes, so pressing the site's own
  refresh button is picked up automatically.
- Recovers when the page renders the login form with no captcha at all: it tries
  the site's refresh control, then reloads the page (bounded, so it cannot loop).
- Only accepts a **six-character** reading. A login captcha is always exactly six
  upper-case alphanumerics, so a short or malformed reading means a glyph was
  dropped: the field is left empty, the captcha is refreshed, and it tries again.
- Drops a reading when the image changed while the model was running, and leaves
  the field alone when you have typed something for the current image.

## Showing the status pill

The pill is **hidden by default** — the extension fills the captcha and stays out
of the way. To watch what it is doing:

- click the **CaptchX toolbar icon**, or
- press **Alt+Shift+X**.

Either one flips the setting for **every supported tab** and remembers it, so you
only set it once; any login screen you open shows the pill in that state. The
pill carries the **Solve** button, so turn it on when you want to force a
re-read.

The pill only exists on the login screen. Once you are signed in, the extension
goes dormant, removes the pill, and does nothing at all on the rest of the site —
so the pill disappearing after login is expected, not a fault.

If `Alt+Shift+X` does nothing, the shortcut was taken by another extension;
assign one at `chrome://extensions/shortcuts` (or `edge://extensions/shortcuts`).
The toolbar icon always works.

The pill is announced by screen readers without taking the focus, its buttons
work from the keyboard, and errors are spelled out as well as coloured. It has no
animation.

## Options

Open them from the toolbar icon's right-click menu, or from **Details** on the
extensions page. Changes apply at once, also in tabs that are already open.

| Option | Default | What it does |
|---|---|---|
| CaptchX is on | on | the master switch; while it is off, the toolbar icon opens this page |
| When a captcha has been read | fill it in | or only suggest it, and wait for **Use** in the pill |
| Sites | all on | switches single sites off; the list comes from `manifest.json` |
| Always show the status label | off | the same setting as the toolbar icon and Alt+Shift+X |

In suggest mode the pill shows itself while a reading waits for you. CaptchX then
never presses the site's refresh control or reloads the page on its own. When the
image is missing, the **Solve** button does press the refresh control.

## Using it

| Pill text | Meaning |
|---|---|
| `captcha: idle` | injected on the login screen, waiting for a captcha |
| `waiting for login form` | the captcha block is there but the username field is not |
| `reading…` | running the model |
| `6FW3KU (20ms)` | solved, and the field has been filled |
| `6FW3KU — press Use to fill it in` | suggest mode: waiting for you |
| `6FW3KU — kept what you typed` | solved, but you had typed something; **Solve** replaces it |
| `captcha changed` | the image was replaced during the reading; the new one is next |
| `refreshing captcha…` | clicking the site's own refresh control |
| `captcha missing — reloading` | no captcha rendered; reloading the page |
| `captcha missing — reload the page` | gave up after 3 reloads (refresh manually) |
| `captcha not available` | no captcha image turned up; refresh the page |
| `captcha field not found` | the page markup is not the expected login form |
| `"AB12C" is not 6 chars — refreshing (2)` | the reading was rejected; asking for a new captcha (it backs off if this keeps happening) |
| `"AB12C" is not 6 chars — type it in, or refresh the image` | the same, in suggest mode or when you had already typed an answer |
| `captcha error: …` | the model or the message channel failed; it tries again after 5, 10 and 20 seconds, then waits for **Solve** or a new image |

These appear only while the pill is shown; the filling happens either way. An
error starts with `captcha error:` and also puts a red **!** on the toolbar icon
for that tab.

The **Solve** button forces a re-read of the current image, and replaces what is
in the field (in suggest mode it still waits for **Use**).

Pressing the site's refresh button (⟳ next to the image) swaps the image; the
extension reads the new image as soon as it has loaded, so
the field does not keep a stale answer. If the page clears the field without
changing the image, the last answer is put back within about a second — but never
while the field has focus or after you edited it, so manual typing is not
overridden.

After the extension itself is updated or reloaded, login pages that were already
open need a refresh.

## Self test

The extension ships its own model check, which is also a quick way to confirm
that WebAssembly works on your machine:

1. Copy the extension ID from its card on the extensions page.
2. Open `chrome-extension://<ID>/test.html`.
3. Pick a captcha image or paste a `data:image/...;base64,...` URL, then click
   **Run**. You should get the text, the output shape (`50x1x37`) and the load
   and inference times.

## How it works

```
content.js    finds the captcha image, draws it to a 200×40 canvas, reads luminance
background.js checks the sender, opens the offscreen document, relays messages
offscreen.js  loads the model once, answers, reports when it has been idle
lib/model.js  inflates the wasm + model, runs inference, CTC-decodes the output
content.js    writes the text into input[name="captchaStr"] and gResponse
content.js    activates only on the login screen; removes itself after login
background.js also toggles the status pill from the toolbar icon / Alt+Shift+X
```

MV3 service workers have no DOM, so inference runs in an
[offscreen document](https://developer.chrome.com/docs/extensions/reference/api/offscreen).
The extension CSP includes `'wasm-unsafe-eval'` so WebAssembly can compile, and
the manifest sets `cross_origin_embedder_policy` / `cross_origin_opener_policy`
so extension pages are cross-origin isolated, which enables `SharedArrayBuffer`
and therefore multi-threaded wasm. It falls back to a single thread when
isolation is unavailable.

The offscreen document is created when a login page opens, so the model is
usually ready before the captcha arrives. It stays while that page is visible and
closes ten minutes later, which frees the memory the model needs. If the model fails
to load, the document is closed as well, because ONNX Runtime cannot start twice
in the same page. The pixels travel between the parts as base64, about 11 KB per
captcha.

A captcha is read when its image finishes loading. As a safety net, the page is
also checked every 400 ms while something is expected to happen, every
1.2 s once the current captcha is dealt with, and not at all while the tab is
hidden.

## Size and speed

| Asset | Size |
|---|---|
| `model/captcha.onnx.gz` (int8, gzip) | 4.0 MB |
| `vendor/ort/ort-wasm-simd-threaded.wasm.gz` | 2.8 MB |
| `vendor/ort/ort.wasm.min.js` + `.mjs` | 71 KB |
| extension code (js/html/css/icons) | ~57 KB |
| **total** | **≈ 6.9 MB** |

- Both large assets are shipped gzip-compressed and inflated in memory
  (`DecompressionStream`), because on-disk size is what costs the user.
- Warm inference is ~20 ms single-threaded in Chromium's wasm runtime. Session
  init, including both inflations and a warm-up pass, is ~0.4 s. It starts when
  the login page opens, and again after ten idle minutes.

## Model

- Input `image`: `float32 [1, 1, 40, 200]`, grayscale luminance
  (`0.299 R + 0.587 G + 0.114 B`) normalised to `[-1, 1]`.
- Output `output`: `float32 [50, 1, 37]`, greedy CTC-decoded. Index 0 is the
  blank, 1…36 map to `0123456789abcdefghijklmnopqrstuvwxyz`, printed uppercase.
- Conv and MatMul weights are int8. The GRU weights are stored as int8
  constants and dequantised to fp32 at load, which is how the model stays small
  without changing its output: the runtime quantises them that way anyway.

### Rebuilding the model

If you replace the model, keep the input/output names and shapes above, and run
the self-test page before trusting it. The extension expects a gzipped model:

```powershell
node -e "const fs=require('fs'),z=require('zlib');const b=fs.readFileSync('model/captcha.onnx');fs.writeFileSync('model/captcha.onnx.gz',z.gzipSync(b,{level:9}))"
```

## Limitations

- **Accuracy is not 100%.** In a live test that submitted a deliberately wrong
  username and password (so the server's message tells whether the captcha
  passed), 16 of 20 captchas across the supported hosts were accepted. Every
  miss was a confused glyph (`B`↔`8`, `G`↔`6`, `2`↔`Z`, `I`↔`1`), not a dropped
  one; the model is often confident about the wrong reading, so confidence
  cannot be used to filter it. A miss costs one extra submit: the error page
  carries a fresh captcha that is filled automatically.
- A **dropped** glyph makes the reading short, which the six-character rule
  catches by refreshing before anything is filled in.
- The six-character rule assumes the site always issues six characters. That was
  checked on every supported host; if a host ever issues a different length,
  every answer will be rejected and refreshed.
- The site sometimes serves the login form with no captcha element at all. That
  is a server-side failure; the extension reloads the page up to three times,
  after which you need to refresh manually.
- It is written for one specific page layout. If the site changes its markup,
  the selectors in `content.js` need updating.

## Tests

The tests use Node's built-in runner and need no packages (Node 22 or newer):

```powershell
node --test
```

They run the real scripts against small stand-ins for the browser, on made-up
pages. They do not run the model; the self-test page does that. Every push also
runs them on GitHub, and checks that the ZIP builds.

## Releases

The downloadable ZIP is built from the tagged source with `pack.ps1`, which
stages only the files the extension needs into a `CaptchX/` folder and zips it:

```powershell
.\pack.ps1 -Version 1.0.0
```

That writes `release/CaptchX-1.0.0.zip`, the asset attached to the GitHub
release. `release/` is git-ignored, because the ZIP is a build artifact — the
source of truth is always the tagged commit.

## Layout

```
manifest.json      MV3 manifest: permissions, host scope, CSP, COOP/COEP
background.js      service worker; offscreen lifecycle, message relay, pill toggle
offscreen.html/js  wasm host; answers the service worker
content.js         page script; finds the captcha, fills the form, status pill
options.html/js/css  options page
lib/core.js        pixel packing, answer and retry rules
lib/settings.js    settings, site list, message sender checks
lib/model.js       gzip inflate, ORT session, inference, CTC decode
test.html/css, selftest.js  standalone model check
tests/             automated tests, not part of the ZIP
icons/             toolbar icons, 16/32/48/128 px
pack.ps1           builds release/CaptchX-<version>.zip for a release
model/             captcha.onnx.gz (int8 CRNN, gzipped)
vendor/ort/        ONNX Runtime Web 1.19.2 (wasm backend, wasm gzipped)
```

[zip]: https://github.com/CipherxHub/CaptchX/releases/latest/download/CaptchX-1.0.0.zip
[releases]: https://github.com/CipherxHub/CaptchX/releases
