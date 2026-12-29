// Options page. Every change is stored at once in chrome.storage.local, and
// open login pages follow the storage change event. The sites come from the
// manifest, so this page never needs editing when that list changes.

const Settings = globalThis.CaptchXSettings;

const enabledBox = document.getElementById("enabled");
const pillBox = document.getElementById("pillVisible");
const modeRadios = [...document.querySelectorAll('input[name="fillMode"]')];
const sitesBox = document.getElementById("sites");
const saved = document.getElementById("saved");

const siteBoxes = new Map(); // host -> checkbox

for (const host of Settings.manifestHosts(chrome.runtime.getManifest())) {
  const label = document.createElement("label");
  const box = document.createElement("input");
  box.type = "checkbox";
  box.addEventListener("change", () => {
    const off = [...siteBoxes].filter(([, b]) => !b.checked).map(([h]) => h);
    save({ sitesOff: off });
  });
  siteBoxes.set(host, box);
  label.append(box, " " + host);
  sitesBox.append(label);
}

enabledBox.addEventListener("change", () => save({ enabled: enabledBox.checked }));
pillBox.addEventListener("change", () => save({ pillVisible: pillBox.checked }));
for (const radio of modeRadios) {
  radio.addEventListener("change", () => {
    if (radio.checked) save({ fillMode: radio.value });
  });
}

async function save(change) {
  try {
    await chrome.storage.local.set(change);
    saved.textContent = "Saved.";
  } catch (e) {
    saved.textContent = "Could not save: " + ((e && e.message) || e);
    render(); // show what is really stored
  }
}

async function render() {
  let stored = null;
  try {
    stored = await chrome.storage.local.get(Settings.DEFAULTS);
  } catch (e) {
    saved.textContent = "Could not read the settings: " + ((e && e.message) || e);
  }
  const settings = Settings.normalise(stored);
  enabledBox.checked = settings.enabled;
  pillBox.checked = settings.pillVisible;
  for (const radio of modeRadios) radio.checked = radio.value === settings.fillMode;
  for (const [host, box] of siteBoxes) {
    box.checked = !settings.sitesOff.includes(host);
    box.disabled = !settings.enabled;
  }
}

chrome.storage.onChanged.addListener((_changes, area) => {
  if (area === "local") render();
});

render();
