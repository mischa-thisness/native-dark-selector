/* Native Dark Selector — shared pure state & domain-matching helpers.
 * Loaded in content scripts (window), popup (window), service worker (importScripts), and Node tests.
 */
(function (root) {
  "use strict";

  /* chrome.storage.sync layout (v2). A small meta item holds { v, enabled, mode }; the rules are
   * spread over RULE_SHARD_COUNT items by a hash of the hostname, so an edit rewrites one small
   * item instead of the whole rule map, and no single item nears Chrome's 8 KB per-item cap.
   * Versions up to 1.1 kept the whole config in LEGACY_STORAGE_KEY; it is still read while no
   * meta item exists, and the service worker migrates it (see background.js). */
  const LEGACY_STORAGE_KEY = "nds_config_v1";
  const META_STORAGE_KEY = "nds_meta_v2";
  const RULE_SHARD_PREFIX = "nds_rules_v2_";
  const RULE_SHARD_COUNT = 32;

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

  /* Rule-set limits. chrome.storage.sync holds at most 102,400 bytes in all, so the rule map is
   * kept below that and an oversized write is refused here with a clear message instead of by
   * Chrome. mcp/native_dark_mcp.py enforces the same limits (MAX_RULES, MAX_RULES_BYTES). */
  const MAX_RULES = 2000;
  const MAX_RULES_BYTES = 90000;

  /* Approximate stored size of a rule map: '"host":"rule",' per entry. */
  function rulesStorageBytes(rules) {
    let bytes = 0;
    if (rules && typeof rules === "object") {
      for (const [host, rule] of Object.entries(rules)) bytes += host.length + String(rule).length + 6;
    }
    return bytes;
  }

  /* A message when config.rules exceeds MAX_RULES or MAX_RULES_BYTES, else null. */
  function ruleLimitError(config) {
    const rules = config && config.rules && typeof config.rules === "object" ? config.rules : {};
    const count = Object.keys(rules).length;
    if (count > MAX_RULES) {
      return `Too many site rules (${count}); the limit is ${MAX_RULES}. Remove some rules and try again.`;
    }
    const bytes = rulesStorageBytes(rules);
    if (bytes > MAX_RULES_BYTES) {
      return (
        `Storage quota exceeded (${count} rules): the rules need about ${Math.ceil(bytes / 1000)} KB ` +
        `and Chrome sync allows ${MAX_RULES_BYTES / 1000} KB. Remove some rules and try again.`
      );
    }
    return null;
  }

  /* User-facing text for a rejected chrome.storage write. ruleCount is the size of the rule
   * set that was being saved (optional). */
  function describeStorageError(err, ruleCount) {
    const raw = String(err && err.message ? err.message : err || "unknown error");
    const n = typeof ruleCount === "number" ? ` (${ruleCount} rule${ruleCount === 1 ? "" : "s"})` : "";
    if (/MAX_WRITE_OPERATIONS_PER_(MINUTE|HOUR)/i.test(raw)) {
      return `Chrome sync write limit reached${n}: too many changes in a short time. Wait a minute and try again, or make the changes in one batch.`;
    }
    if (/QUOTA_BYTES|MAX_ITEMS|quota/i.test(raw)) {
      return `Storage quota exceeded${n}: ${raw}`;
    }
    return raw;
  }

  function isPlainObject(value) {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
  }

  /* ---- Storage layout helpers (see LEGACY_STORAGE_KEY / META_STORAGE_KEY above) ---- */

  /* "nds_rules_v2_00" .. "nds_rules_v2_1f". */
  function ruleShardKey(index) {
    return RULE_SHARD_PREFIX + index.toString(16).padStart(2, "0");
  }

  const RULE_SHARD_KEYS = Object.freeze(Array.from({ length: RULE_SHARD_COUNT }, (_, i) => ruleShardKey(i)));
  const CONFIG_STORAGE_KEYS = Object.freeze([META_STORAGE_KEY, ...RULE_SHARD_KEYS, LEGACY_STORAGE_KEY]);
  const CONFIG_KEY_SET = new Set(CONFIG_STORAGE_KEYS);

  /* Shard of a hostname: FNV-1a (32-bit) of its characters, modulo RULE_SHARD_COUNT. */
  function ruleShardIndex(host) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < host.length; i++) {
      hash ^= host.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash % RULE_SHARD_COUNT;
  }

  function isConfigStorageKey(key) {
    return CONFIG_KEY_SET.has(key);
  }

  /* True when a storage.onChanged `changes` object touches any config item. */
  function storageChangeTouchesConfig(changes) {
    return Boolean(changes) && Object.keys(changes).some(isConfigStorageKey);
  }

  /* The config held by storage items (a chrome.storage.sync.get result): the v2 layout when
   * its meta item exists, otherwise the legacy single item, otherwise the default. */
  function configFromStorage(items) {
    const all = isPlainObject(items) ? items : {};
    const meta = all[META_STORAGE_KEY];
    if (!isPlainObject(meta)) return sanitizeConfig(all[LEGACY_STORAGE_KEY]);
    const rules = {};
    for (const key of RULE_SHARD_KEYS) {
      const shard = all[key];
      if (!isPlainObject(shard)) continue;
      for (const [host, rule] of Object.entries(shard)) rules[host] = rule;
    }
    return sanitizeConfig({ enabled: meta.enabled, mode: meta.mode, rules });
  }

  /* The full v2 item set for a config: the meta item and every shard (empty shards as {}). */
  function configToStorage(config) {
    const cfg = sanitizeConfig(config);
    const items = { [META_STORAGE_KEY]: { v: 2, enabled: cfg.enabled, mode: cfg.mode } };
    for (const key of RULE_SHARD_KEYS) items[key] = {};
    for (const host of Object.keys(cfg.rules).sort()) {
      items[RULE_SHARD_KEYS[ruleShardIndex(host)]][host] = cfg.rules[host];
    }
    return items;
  }

  /* What to write so that storage `items` hold `config`: { set, remove }. Only items whose
   * value changes are set (an empty shard that does not exist yet is not created), and the
   * legacy item is removed once the v2 items hold the config. Set before remove. */
  function planConfigWrite(items, config) {
    const current = isPlainObject(items) ? items : {};
    const desired = configToStorage(config);
    const set = {};
    for (const [key, value] of Object.entries(desired)) {
      const existing = current[key];
      if (existing === undefined && key !== META_STORAGE_KEY && Object.keys(value).length === 0) continue;
      if (JSON.stringify(existing) !== JSON.stringify(value)) set[key] = value;
    }
    const remove = current[LEGACY_STORAGE_KEY] !== undefined ? [LEGACY_STORAGE_KEY] : [];
    return { set, remove };
  }

  /* Applies the change from `base` to `target` (settings and rules that differ between them)
   * onto `current`, so edits staged against an older copy keep changes made meanwhile by
   * another device or an older extension version. All three are sanitized configs. */
  function rebaseConfigChange(current, base, target) {
    const cur = sanitizeConfig(current);
    const from = sanitizeConfig(base);
    const to = sanitizeConfig(target);
    const out = { enabled: cur.enabled, mode: cur.mode, rules: { ...cur.rules } };
    if (to.enabled !== from.enabled) out.enabled = to.enabled;
    if (to.mode !== from.mode) out.mode = to.mode;
    const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
    for (const host of new Set([...Object.keys(from.rules), ...Object.keys(to.rules)])) {
      const before = own(from.rules, host) ? from.rules[host] : undefined;
      const after = own(to.rules, host) ? to.rules[host] : undefined;
      if (before === after) continue;
      if (after === undefined) delete out.rules[host];
      else out.rules[host] = after;
    }
    return sanitizeConfig(out);
  }

  /* A local copy of the config items for pages that follow storage.onChanged (popup, content
   * scripts): an event carries only the items that changed, so the copy is needed to rebuild
   * the whole config without reading storage again. Changes that arrive before the initial
   * read are kept and applied on top of it. */
  function createConfigMirror() {
    let items = null;
    let early = [];
    function applyChange(target, key, change) {
      if (change && change.newValue !== undefined) target[key] = change.newValue;
      else delete target[key];
    }
    return {
      /* Initial read (a storage get result). Returns the config. */
      load(stored) {
        items = {};
        const all = isPlainObject(stored) ? stored : {};
        for (const key of CONFIG_STORAGE_KEYS) if (all[key] !== undefined) items[key] = all[key];
        for (const [key, change] of early) applyChange(items, key, change);
        early = [];
        return configFromStorage(items);
      },
      /* A sync-area onChanged event. Returns the new config, or null when no config item
       * changed or the initial read has not arrived yet. */
      update(changes) {
        if (!storageChangeTouchesConfig(changes)) return null;
        for (const [key, change] of Object.entries(changes)) {
          if (!isConfigStorageKey(key)) continue;
          if (items) applyChange(items, key, change);
          else early.push([key, change]);
        }
        return items ? configFromStorage(items) : null;
      }
    };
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

  /* Static stylesheets the service worker registers with chrome.scripting.registerContentScripts
   * so that Chrome applies them to a matching top-level page before its first paint, with no
   * storage read. Both put their rule in the cascade layer that content.js also writes to, so
   * content.js can override or neutralize a sheet that went stale after a live config change. */
  const STATIC_STYLE_FILES = Object.freeze({
    "opt-out": "styles/opt-out.css",
    "force-dark": "styles/force-dark.css"
  });
  const STATIC_STYLE_ID_PREFIX = "nds-static-";
  // A rule key that can be written as a match-pattern host: DNS-style labels only. IPv6
  // literals and "local-file" (file:// pages) stay with content.js alone.
  const PATTERN_HOST_RE = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/;
  const IPV4_RE = /^\d+\.\d+\.\d+\.\d+$/;

  /* The hosts findMatchingRule resolves to ruleHost, before more specific rules are taken out:
   * the host itself, every subdomain when the parent walk reaches it (two or more labels),
   * "www." + host, and for a "www." rule the bare host when that has no rule of its own. */
  function staticMatchPatterns(ruleHost, rules) {
    const has = (key) => Object.prototype.hasOwnProperty.call(rules, key);
    const patterns = [];
    if (ruleHost.includes(".") && !IPV4_RE.test(ruleHost)) {
      patterns.push(`*://*.${ruleHost}/*`);
    } else {
      patterns.push(`*://${ruleHost}/*`);
      if (!IPV4_RE.test(ruleHost)) patterns.push(`*://www.${ruleHost}/*`);
    }
    if (ruleHost.startsWith("www.")) {
      const bare = ruleHost.slice(4);
      // findMatchingRule only adds "www." to a host that does not already start with it.
      if (bare && !bare.startsWith("www.") && !has(bare)) patterns.push(`*://${bare}/*`);
    }
    return patterns;
  }

  /**
   * Compiles the rule set into registered-content-script entries for the explicit Light and
   * Force rules: [{ action: "opt-out" | "force-dark", css, matches, excludeMatches }].
   * A page matches an entry exactly when resolveEffectiveAction gives it that action through
   * that rule: every more specific rule below the rule's host (any value, Dark included) is
   * excluded, and the most specific rule has its own entry. Nothing is compiled while paused
   * (every page is smart-opt-out then) or for Auto pages in allowlist mode: smart-opt-out
   * depends on what the page itself declares, which a static sheet cannot know.
   */
  function compileStaticStyleScripts(config) {
    const cfg = sanitizeConfig(config);
    if (!cfg.enabled) return [];
    const ruleHosts = Object.keys(cfg.rules).filter((h) => h !== "local-file" && PATTERN_HOST_RE.test(h));
    const grouped = { "opt-out": [], "force-dark": [] };
    const entries = [];
    for (const host of ruleHosts.sort()) {
      const rule = cfg.rules[host];
      const action = rule === "light" ? "opt-out" : rule === "force" ? "force-dark" : null;
      if (!action) continue;
      const matches = staticMatchPatterns(host, cfg.rules);
      const excludeMatches = [];
      // Only a host with two or more labels reaches its subdomains (see findMatchingRule).
      const reachesSubdomains = host.includes(".") && !IPV4_RE.test(host);
      for (const other of ruleHosts) {
        if (other === host) continue;
        const below = reachesSubdomains ? other.endsWith("." + host) : other === "www." + host;
        if (!below) continue;
        excludeMatches.push(`*://*.${other}/*`);
        // A "www." rule also owns its bare host when that has no rule of its own.
        if (other.startsWith("www.")) {
          const bare = other.slice(4);
          if (bare !== host && !bare.startsWith("www.") && !Object.prototype.hasOwnProperty.call(cfg.rules, bare)) {
            excludeMatches.push(`*://${bare}/*`);
          }
        }
      }
      if (excludeMatches.length) {
        entries.push({ action, css: STATIC_STYLE_FILES[action], matches, excludeMatches });
      } else {
        grouped[action].push(...matches);
      }
    }
    for (const action of ["opt-out", "force-dark"]) {
      if (grouped[action].length) {
        entries.unshift({ action, css: STATIC_STYLE_FILES[action], matches: grouped[action], excludeMatches: [] });
      }
    }
    return entries;
  }

  const api = {
    LEGACY_STORAGE_KEY,
    META_STORAGE_KEY,
    RULE_SHARD_PREFIX,
    RULE_SHARD_COUNT,
    CONFIG_STORAGE_KEYS,
    ruleShardIndex,
    isConfigStorageKey,
    storageChangeTouchesConfig,
    configFromStorage,
    configToStorage,
    planConfigWrite,
    rebaseConfigChange,
    createConfigMirror,
    DEFAULT_CONFIG,
    PROTECTED_HOSTS,
    normalizeHost,
    isProtectedUrl,
    sanitizeConfig,
    MAX_RULES,
    MAX_RULES_BYTES,
    rulesStorageBytes,
    ruleLimitError,
    describeStorageError,
    extractImportConfig,
    findMatchingRule,
    resolveEffectiveAction,
    computeToggledRule,
    STATIC_STYLE_FILES,
    STATIC_STYLE_ID_PREFIX,
    compileStaticStyleScripts,
    logDebug
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  root.NDS = api;
})(typeof globalThis !== "undefined" ? globalThis : self);
