# CaptchX

**A browser extension that reads a login captcha and fills it in, using a tiny AI model that runs entirely on your computer.**

![Manifest V3](https://img.shields.io/badge/extension-Manifest%20V3-4285F4)
![ONNX Runtime Web](https://img.shields.io/badge/model-ONNX%20in%20WebAssembly-005CED)
[![Latest release](https://img.shields.io/github/v/release/CipherxHub/CaptchX)](https://github.com/CipherxHub/CaptchX/releases)

No server, no account, no API key and no network requests.

```
captcha image ─▶ 200×40 grayscale ─▶ small neural network ─▶ "6FW3KU" ─▶ login field
```

| | |
|---|---|
| **Speed** | about 20 ms per captcha, after a 0.4 s start-up |
| **Size** | about 6.9 MB, model included |
| **Accuracy** | 16 of 20 captchas accepted in a live test |
| **Works on** | Chrome, Edge, Brave and other Chromium browsers, version 110 or newer |

## Install

1. Download **[CaptchX-1.0.0.zip][zip]** from the [latest release][releases] and unzip it somewhere permanent.
2. Open `chrome://extensions`, `edge://extensions` or `brave://extensions`.
3. Turn on **Developer mode**.
4. Click **Load unpacked** and choose the unzipped `CaptchX` **folder**, not the ZIP.
5. Open a supported login page. The captcha fills itself in.

Want to see it work? Press **Alt+Shift+X** or click the toolbar icon to show a small status label.

## Where it runs

Only on the sites listed in [`manifest.json`](manifest.json), and only on their login screen. After you sign in, it switches itself off.

You can also switch it off for one site, or altogether, in the options.

It's built for one login page layout. To use it on another site with the same layout, add the address to both lists in the manifest.

## Options

Right-click the toolbar icon and choose **Options**:

- **On or off**, for everything or per site.
- **Suggest only.** CaptchX shows its reading and waits until you press **Use**. It types nothing, and never refreshes or reloads the page by itself.
- **Status label**, always shown or hidden.

If a captcha can't be read because of an error, the toolbar icon shows a red **!**. The label says what went wrong.

## Privacy

- Nothing leaves your browser. There is no analytics and no update check.
- It doesn't read your username, password, cookies or anything after sign-in.
- It stores only your choices from the options page.

## When it gets one wrong

It mixes up look-alikes such as `B` and `8`, or `G` and `6`. A wrong answer costs you one extra try, and the next captcha is filled in for you. If you have started typing the answer yourself, it leaves your text alone. If a reading isn't exactly six characters, it asks for a new image instead of guessing.

## Learn more

[CaptchX in detail](docs/details.md) covers the model, the status messages, a self-test page, how releases are built and every known limit.

## Responsible use

This is for **your own account**, because captchas are hard to read. Automating a login may break the site's rules, and you are responsible for how you use it. Don't use it on accounts or systems you aren't allowed to access.

## Credits

ONNX Runtime Web 1.19.2 is included under the MIT licence: see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

[zip]: https://github.com/CipherxHub/CaptchX/releases/latest/download/CaptchX-1.0.0.zip
[releases]: https://github.com/CipherxHub/CaptchX/releases
