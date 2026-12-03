/* Native Dark Selector — shared pure state & domain-matching helpers.
 * Loaded in content scripts (window), popup (window), service worker (importScripts), and Node tests.
 */
(function (root) {
  "use strict";

  const STORAGE_KEY = "nds_config_v1";

  const DEFAULT_CONFIG = Object.freeze({
    enabled: true,
    mode: "blocklist", // "blocklist" (Dark Everywhere, opt-out exceptions) | "allowlist" (Selected Sites Only)
    rules: {}          // { [hostname]: "light" | "dark" | "force" }
  });

  // Set chrome.storage.local { nds_debug: true } (e.g. from the service worker console)
  // to log errors that are otherwise swallowed. Off by default: no console output.
  const DEBUG_KEY = "nds_debug";
  let debugEnabled = false;
  try {
    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
      chrome.storage.local.get(DEBUG_KEY).then(
        (stored) => {
          debugEnabled = Boolean(stored && stored[DEBUG_KEY]);
        },
        () => {}
      );
      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName === "local" && changes[DEBUG_KEY]) {
          debugEnabled = Boolean(changes[DEBUG_KEY].newValue);
        }
      });
    }
  } catch (_) {
    // Not running inside the extension (Node tests) or storage is unavailable here.
  }

  function logDebug(context, err) {
    if (!debugEnabled) return;
    try {
      console.debug(`[native-dark-selector] ${context}:`, err);
    } catch (_) {
      // console unavailable
    }
  }

  const PROTECTED_HOSTS = new Set([
    "chromewebstore.google.com",
    "chrome.google.com"
  ]);

  // A normalized rule key: a bracketed IPv6 literal, or dot-separated labels of
  // [a-z0-9_-] (Unicode names arrive punycoded from the URL parser). "*", empty labels
  // and other characters the URL parser lets through never match a real tab, so they are
  // rejected. mcp/native_dark_mcp.py applies the same rule (tests/fixtures/rule_engine_cases.json).
  const VALID_HOST_RE = /^(?:\[[0-9a-f:.]+\]|[a-z0-9_-]+(?:\.[a-z0-9_-]+)*)$/;

  function normalizeHost(input) {
    if (!input || typeof input !== "string") return null;
    const trimmed = input.trim();
    // The URL parser silently drops tabs and newlines inside the input; refuse them instead.
    if (!trimmed || /\s/.test(trimmed)) return null;

    if (/^(chrome|chrome-extension|edge|brave|about|devtools|view-source|data|javascript):/i.test(trimmed)) {
      return null;
    }

    try {
      const url = trimmed.includes("://") ? new URL(trimmed) : new URL("https://" + trimmed);
      if (url.protocol === "file:") {
        return "local-file";
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        return null;
      }
      const host = url.hostname.toLowerCase().replace(/\.$/, "");
      if (!host || !VALID_HOST_RE.test(host)) return null;
      return host;
    } catch (_) {
      return null;
    }
  }

  function isProtectedUrl(urlStr) {
    if (!urlStr || typeof urlStr !== "string") return true;
    if (/^(chrome|chrome-extension|edge|brave|about|devtools|view-source):/i.test(urlStr)) {
      return true;
    }
    try {
      const u = new URL(urlStr);
      if (u.protocol === "file:") return false;
      if (u.protocol !== "http:" && u.protocol !== "https:") return true;
      const host = u.hostname.toLowerCase();
      if (host === "chromewebstore.google.com") return true;
      if (host === "chrome.google.com" && u.pathname.startsWith("/webstore")) return true;
      return false;
    } catch (_) {
      return true;
    }
  }

  function sanitizeConfig(raw) {
    const cfg = {
      enabled: raw && typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_CONFIG.enabled,
      mode: raw && (raw.mode === "blocklist" || raw.mode === "allowlist") ? raw.mode : DEFAULT_CONFIG.mode,
      rules: {}
    };
    if (raw && raw.rules && typeof raw.rules === "object" && !Array.isArray(raw.rules)) {
      for (const [k, v] of Object.entries(raw.rules)) {
        const host = normalizeHost(k);
        // Case-insensitive, like sanitize_extension_config in Python ("Dark" -> "dark").
        const value = typeof v === "string" ? v.toLowerCase() : "";
        if (host && (value === "light" || value === "dark" || value === "force")) {
          cfg.rules[host] = value;
        }
      }
    }
    return cfg;
  }

  function isPlainObject(value) {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
  }

  /**
   * Finds the { enabled, mode, rules } object inside parsed backup JSON.
   * Accepts the popup Export / nds_export_rules shape (rules at the top level) and the
   * nds_export_rules(include_metadata=true) wrapper ({ ..., config: { enabled, mode, rules } }).
   * Returns null when there is no rules object, so an unrelated file can never be
   * imported as an empty rule set. Mirrors unwrap_rules_snapshot in mcp/native_dark_mcp.py.
   */
  function extractImportConfig(parsed) {
    if (!isPlainObject(parsed)) return null;
    if (isPlainObject(parsed.rules)) return parsed;
    if (isPlainObject(parsed.config) && isPlainObject(parsed.config.rules)) return parsed.config;
    return null;
  }

  function findMatchingRule(hostname, rules) {
    if (!hostname || !rules) return { rule: null, matchedHost: null };
    const host = hostname.toLowerCase();
    // Own keys only: a host named "constructor" must not match Object.prototype.
    const has = (key) => Object.prototype.hasOwnProperty.call(rules, key) && Boolean(rules[key]);

    // 1. Exact host match
    if (has(host)) {
      return { rule: rules[host], matchedHost: host };
    }

    // 2. Toggle leading www. alias for exact match
    const noWww = host.startsWith("www.") ? host.slice(4) : null;
    if (noWww && has(noWww)) {
      return { rule: rules[noWww], matchedHost: noWww };
    }
    const withWww = !host.startsWith("www.") ? "www." + host : null;
    if (withWww && has(withWww)) {
      return { rule: rules[withWww], matchedHost: withWww };
    }

    // 3. Walk parent domains (e.g., docs.sub.example.com -> sub.example.com -> example.com)
    const parts = (noWww || host).split(".");
    for (let i = 1; i < parts.length - 1; i++) {
      const parent = parts.slice(i).join(".");
      if (has(parent)) {
        return { rule: rules[parent], matchedHost: parent };
      }
    }

    return { rule: null, matchedHost: null };
  }

  /**
   * Resolves what action should apply to a page under Chrome's WebContentsForceDark flag.
   * Actions:
   *  - "native-dark"   : Do nothing; let Blink's WebContentsForceDark darken light pages natively.
   *  - "force-dark"    : Strip site color-scheme opt-outs and enforce color-scheme: normal !important.
   *  - "opt-out"       : Unconditionally enforce color-scheme: only light !important (+ meta).
   *  - "smart-opt-out" : Opt out of WebContentsForceDark unless the site already declares native dark color-scheme.
   */
  function resolveEffectiveAction(config, hostname) {
    const cfg = sanitizeConfig(config);
    if (!hostname) {
      return { action: "native-dark", rule: null, matchedHost: null, effectiveDark: false };
    }

    const { rule, matchedHost } = findMatchingRule(hostname, cfg.rules);

    if (!cfg.enabled) {
      return { action: "smart-opt-out", rule, matchedHost, effectiveDark: false };
    }

    if (rule === "light") {
      return { action: "opt-out", rule, matchedHost, effectiveDark: false };
    }
    if (rule === "force") {
      return { action: "force-dark", rule, matchedHost, effectiveDark: true };
    }
    if (rule === "dark") {
      return { action: "native-dark", rule, matchedHost, effectiveDark: true };
    }

    // Auto (inherits global mode)
    if (cfg.mode === "allowlist") {
      return { action: "smart-opt-out", rule: null, matchedHost: null, effectiveDark: false };
    }
    return { action: "native-dark", rule: null, matchedHost: null, effectiveDark: true };
  }

  /**
   * Computes the next rule when the user presses Alt+Shift+N (toggle the current site).
   * Only the site's rule changes. While paused globally the global switch stays off: the site
   * is toggled relative to what it would be once resumed, and Alt+Shift+M resumes.
   */
  function computeToggledRule(config, hostname) {
    const cfg = sanitizeConfig(config);
    const resolved = resolveEffectiveAction({ ...cfg, enabled: true }, hostname);
    const nextRules = { ...cfg.rules };

    if (cfg.mode === "blocklist") {
      // Default is dark. If currently dark -> opt out ("light"). If currently light -> remove rule (back to auto dark).
      if (resolved.effectiveDark) {
        nextRules[hostname] = "light";
      } else {
        delete nextRules[hostname];
        if (resolved.matchedHost && resolved.matchedHost !== hostname) {
          // A parent domain opted it out; override this specific subdomain to dark
          nextRules[hostname] = "dark";
        }
      }
    } else {
      // Allowlist: default is light. If currently light -> enable ("dark"). If currently dark -> remove rule (back to auto light).
      if (!resolved.effectiveDark) {
        nextRules[hostname] = "dark";
      } else {
        delete nextRules[hostname];
        if (resolved.matchedHost && resolved.matchedHost !== hostname) {
          nextRules[hostname] = "light";
        }
      }
    }

    return { ...cfg, rules: nextRules };
  }

  const api = {
    STORAGE_KEY,
    DEFAULT_CONFIG,
    PROTECTED_HOSTS,
    normalizeHost,
    isProtectedUrl,
    sanitizeConfig,
    extractImportConfig,
    findMatchingRule,
    resolveEffectiveAction,
    computeToggledRule,
    logDebug
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  root.NDS = api;
})(typeof globalThis !== "undefined" ? globalThis : self);
