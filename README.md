# CaptchX

A local, offline captcha reader for login pages.

CaptchX is a Manifest V3 browser extension that runs a small ONNX CRNN entirely
inside your browser and types the answer into the login form. There is no server,
no API key, no account, and no network request: the model and the runtime are
shipped with the extension and nothing leaves the browser.

```
captcha image ─▶ 200×40 grayscale ─▶ ONNX CRNN + CTC (WASM) ─▶ "6FW3KU" ─▶ form field
```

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

## Supported hosts

The extension is scoped to the origins listed in `manifest.json` — in both
`host_permissions` and `content_scripts[0].matches` — so it does not run
anywhere else. To add another host, add it to both lists.

All supported hosts serve the same login form, so one code path covers them.
Every supported host was checked live against the real login page: the widget
(`#captchaBlock`, `#button-addon2` → `loadCaptcha()`, `#captchaStr`), the
200×40 captcha image, the automatic fill, and the six-character rule all behave
the same way on each host. In a submission test (deliberately wrong username and
password, so only the captcha decides the message), 16 of 20 captchas across the
hosts were accepted; the four that were not were glyph confusions, not
host-specific failures. When the site rejects one it loads an error page with a
fresh captcha, which the extension fills automatically — so a miss costs one
extra submit, nothing more.

## Install

Chrome, Edge, Brave or any Chromium browser 110+.

### Download the ZIP (easiest)

1. Download **[`CaptchX-1.0.0.zip`][zip]** from the [latest release][releases].
2. **Unzip it.** You get a folder named `CaptchX` that directly contains
   `manifest.json`, `content.js`, `model/` and `vendor/`.
3. Open the extensions page:
   - Chrome: `chrome://extensions`
   - Edge: `edge://extensions`
   - Brave: `brave://extensions`
4. Turn on **Developer mode**.
5. Click **Load unpacked** and select the unzipped `CaptchX` **folder**.
6. Open a supported site's login page and choose **Student**.

The ZIP already contains the model and the runtime, so there is nothing else to
download.

Two things that trip people up:

- **Select the folder, not the `.zip`.** "Load unpacked" takes a directory; a ZIP
  is rejected with "Manifest file is missing or unreadable".
- **Do not delete or move the unzipped folder.** The browser re-reads it from
  that path on every start; if it disappears, the extension shows up as broken.
  Unzip somewhere permanent (`Documents`, a projects folder) rather than a temp
  folder or a Downloads folder you clear out.

### From source

```bash
git clone https://github.com/CipherxHub/CaptchX.git
```

Then follow steps 3–6 above, selecting the repository folder.

The captcha is filled with no visible UI. When you change any file, press the
reload icon on the extension card and refresh the tab.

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

## Using it

| Pill text | Meaning |
|---|---|
| `captcha: idle` | injected on the login screen, waiting for a captcha |
| `waiting for login form` | the captcha block is there but the username field is not |
| `reading…` | running the model |
| `6FW3KU (20ms)` | solved, and the field has been filled |
| `refreshing captcha…` | clicking the site's own refresh control |
| `captcha missing — reloading` | no captcha rendered; reloading the page |
| `captcha missing — reload the page` | gave up after 3 reloads (refresh manually) |
| `captcha field not found` | the page markup is not the expected login form |
| `"AB12C" is not 6 chars — refreshing (2)` | the reading was rejected; asking for a new captcha (it backs off if this keeps happening) |
| `failed: …` / `error: …` | the model or the message channel failed |

These appear only while the pill is shown; the filling happens either way.

The **Solve** button forces a re-read of the current image.

Pressing the site's refresh button (⟳ next to the image) swaps the image; the
extension notices the new image within ~400 ms and re-solves it, so the field
never holds a stale answer. If the page clears the field without changing the
image, the last answer is put back — but never while the field has focus, so
manual typing is not overridden.

## Self test

The extension ships its own model check, which is also a quick way to confirm
that WebAssembly works on your machine:

1. Copy the extension ID from its card on the extensions page.
2. Open `chrome-extension://<ID>/test.html`.
3. Pick a captcha image or paste a `data:image/...;base64,...` URL, then click
   **Run**. You should get the text, the output shape (`50x1x37`) and a timing.

## How it works

```
content.js    finds the captcha image, draws it to a 200×40 canvas, reads luminance
background.js creates the offscreen document once and relays messages
offscreen.js  inflates the wasm + model, runs inference, CTC-decodes the output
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

## Size and speed

| Asset | Size |
|---|---|
| `model/captcha.onnx.gz` (int8, gzip) | 4.0 MB |
| `vendor/ort/ort-wasm-simd-threaded.wasm.gz` | 2.8 MB |
| `vendor/ort/ort.wasm.min.js` + `.mjs` | 71 KB |
| extension code (js/html/css/icons) | ~27 KB |
| **total** | **≈ 6.9 MB** |

- Both large assets are shipped gzip-compressed and inflated in memory
  (`DecompressionStream`), because on-disk size is what costs the user.
- Warm inference is ~20 ms single-threaded in Chromium's wasm runtime. Session
  init, including both inflations and a warm-up pass, is ~0.4 s and runs eagerly
  at startup so the first real solve does not pay it.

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

## Privacy

- No network requests. The model and runtime are loaded from the extension
  package itself; there is no update check, analytics, telemetry or remote call.
- The only host permissions are the origins listed in `manifest.json`, and the
  only permissions are `offscreen` and `storage`. `storage` holds one boolean —
  whether the status pill is shown — and nothing else.
- The decoded text is written into the login form and, if the pill is visible,
  shown there. Nothing is logged, stored or transmitted.
- No cookies, credentials or page content are read.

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

## Responsible use

This is a personal convenience tool for **your own account**. It exists because
captchas are hard to read, not to attack the service. Automating logins or
bypassing access controls may break your institution's acceptable-use policy,
and you are responsible for how you use it. Do not use it to access accounts or
systems you are not authorised to use.

## Third-party

ONNX Runtime Web 1.19.2 is bundled under the MIT licence — see
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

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
offscreen.html/js  wasm host; gzip inflate, ORT session, inference, CTC decode
content.js         page script; finds the captcha, fills the form, status pill
test.html/js/css   standalone model check
icons/             toolbar icons, 16/32/48/128 px
pack.ps1           builds release/CaptchX-<version>.zip for a release
model/             captcha.onnx.gz (int8 CRNN, gzipped)
vendor/ort/        ONNX Runtime Web 1.19.2 (wasm backend, wasm gzipped)
```

[zip]: https://github.com/CipherxHub/CaptchX/releases/latest/download/CaptchX-1.0.0.zip
[releases]: https://github.com/CipherxHub/CaptchX/releases
