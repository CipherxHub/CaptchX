// Settings and the list of supported sites. The sites always come from the
// manifest at run time, so there is one place to edit them.

(() => {
  "use strict";

  // Everything the extension stores, in chrome.storage.local.
  const DEFAULTS = Object.freeze({
    pillVisible: false, // show the status pill
    enabled: true, // master switch
    fillMode: "fill", // "fill", or "suggest" to wait for a confirmation
    sitesOff: Object.freeze([]) // hosts, as written in the manifest, switched off
  });

  // Stored values may be missing or come from another version.
  function normalise(stored) {
    const s = stored || {};
    return {
      pillVisible: s.pillVisible === true,
      enabled: s.enabled !== false,
      fillMode: s.fillMode === "suggest" ? "suggest" : "fill",
      sitesOff: Array.isArray(s.sitesOff)
        ? s.sitesOff.filter((h) => typeof h === "string")
        : []
    };
  }

  // "https://login.example.com/*" -> "login.example.com"
  function hostOfPattern(pattern) {
    const m = /^(?:\*|https?):\/\/([^/]+)\//.exec(String(pattern));
    return m ? m[1].toLowerCase() : null;
  }

  function manifestHosts(manifest) {
    const patterns = [];
    for (const cs of manifest.content_scripts || []) patterns.push(...(cs.matches || []));
    return [...new Set(patterns.map(hostOfPattern).filter(Boolean))];
  }

  function hostMatches(patternHost, hostname) {
    if (patternHost === "*") return true;
    if (patternHost.startsWith("*.")) {
      const base = patternHost.slice(2);
      return hostname === base || hostname.endsWith("." + base);
    }
    return patternHost === hostname;
  }

  function runsOn(settings, hostname) {
    return settings.enabled && !settings.sitesOff.some((h) => hostMatches(h, hostname));
  }

  // True only for this extension's own content script on a supported site.
  function isPageSender(sender, runtimeId, hosts) {
    if (!sender || sender.id !== runtimeId || !sender.tab || !sender.url) return false;
    let url;
    try {
      url = new URL(sender.url);
    } catch (_) {
      return false;
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") return false;
    return hosts.some((h) => hostMatches(h, url.hostname));
  }

  // True only for the extension's own background contexts (never a tab).
  function isInternalSender(sender, runtimeId) {
    return !!sender && sender.id === runtimeId && !sender.tab;
  }

  const api = {
    DEFAULTS,
    normalise,
    hostOfPattern,
    manifestHosts,
    hostMatches,
    runsOn,
    isPageSender,
    isInternalSender
  };

  globalThis.CaptchXSettings = api;
  if (typeof module === "object" && module.exports) module.exports = api;
})();
