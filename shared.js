/* Native Dark Selector — shared pure state, domain/path/port matching, schedule,
 * element opt-outs, visual filter, pre-paint CSS spec, & sync-storage helpers.
 * Loaded in content scripts (window), popup, assistant side panel, service worker (importScripts), and Node tests.
 */
(function (root) {
  "use strict";

  const STORAGE_KEY = "nds_config_v1";
  const PREFS_KEY = "nds_prefs_v1";
  const SCOPED_KEY = "nds_scoped_v1";
  const SHARD_PREFIX = "nds_rules_s";
  const LOCAL_CACHE_KEY = "nds_local_cache_v1";

  // Chrome sync limits: 8,192 B per item, 102,400 B total. Keep safe headroom.
  const MAX_SYNC_ITEM_BYTES = 7200;
  const MAX_SYNC_TOTAL_BYTES = 98000;

  const VALID_RULES = new Set(["light", "dark", "force"]);

  const DEFAULT_CONFIG = Object.freeze({
    enabled: true,
    mode: "blocklist", // "blocklist" (Dark Everywhere, opt-out exceptions) | "allowlist" (Selected Sites Only)
    rules: {}          // { [hostname]: "light" | "dark" | "force" }
  });

  const DEFAULT_SCHEDULE = Object.freeze({
    enabled: false,
    start: "19:00",
    end: "07:00"
  });

  const DEFAULT_PREFS = Object.freeze({
    followSystemTheme: false, // Auto-pause when OS/Chrome appearance is Light
    showBadge: true,          // Show ON / LT / F / OFF / SYS / SCH badge text on toolbar icon
    pierceShadowDom: false,   // Opt-in: apply color-scheme sheets inside open Shadow DOM roots
    prepaintCss: true,        // Dynamic registerContentScripts zero-flash pre-paint CSS
    schedule: DEFAULT_SCHEDULE
  });

  const DEFAULT_FILTER = Object.freeze({
    brightness: 100,
    contrast: 100,
    sepia: 0
  });

  const DEFAULT_SCOPED = Object.freeze({
    scopedRules: {},    // { ["host:port" | "host/path" | "host:port/path"]: "light" | "dark" | "force" }
    elementOptOuts: {}, // { [hostname]: ["canvas", ".map-container", ...] }
    siteFilters: {}     // { [hostname]: { brightness, contrast, sepia } }
  });

  const PROTECTED_HOSTS = new Set([
    "chromewebstore.google.com"
  ]);

  const PROTECTED_PATH_PREFIXES = [
    { host: "chrome.google.com", prefix: "/webstore" },
    { host: "microsoftedge.microsoft.com", prefix: "/addons" }
  ];

  // Common 2-label public suffixes so parent-domain walking / scope selection never targets a bare suffix.
  const MULTI_PART_PUBLIC_SUFFIXES = new Set([
    "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "net.uk",
    "com.au", "net.au", "org.au", "edu.au", "gov.au",
    "co.nz", "org.nz", "net.nz", "govt.nz",
    "co.jp", "ne.jp", "or.jp", "go.jp", "ac.jp",
    "com.br", "org.br", "net.br", "gov.br",
    "com.cn", "net.cn", "org.cn", "gov.cn",
    "com.tw", "org.tw", "com.hk", "com.sg",
    "co.kr", "or.kr", "go.kr",
    "co.in", "net.in", "org.in", "gov.in",
    "com.mx", "com.ar", "co.za", "co.il",
    "com.tr", "com.ua", "com.pl", "com.es",
    "com.my", "com.ph", "com.vn", "co.id", "co.th"
  ]);

  const INTERNAL_SCHEME_RE = /^(chrome|chrome-extension|chrome-search|chrome-untrusted|edge|brave|vivaldi|opera|arc|about|devtools|view-source|data|javascript|blob):/i;

  function utf8ByteLength(str) {
    if (typeof str !== "string") return 0;
    if (typeof TextEncoder !== "undefined") {
      return new TextEncoder().encode(str).length;
    }
    return unescape(encodeURIComponent(str)).length;
  }

  function clamp(num, min, max) {
    return Math.min(max, Math.max(min, num));
  }

  function isIpAddress(host) {
    if (!host || typeof host !== "string") return false;
    if (host.includes(":")) return true; // IPv6 (with or without brackets)
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
      return host.split(".").every((octet) => Number(octet) <= 255);
    }
    return false;
  }

  function normalizeHost(input) {
    if (!input || typeof input !== "string") return null;
    let trimmed = input.trim();
    if (!trimmed) return null;

    if (INTERNAL_SCHEME_RE.test(trimmed)) {
      return null;
    }

    // Allow users to type wildcard notation like "*.google.com" -> "google.com"
    if (trimmed.startsWith("*.")) {
      trimmed = trimmed.slice(2);
    }

    if (trimmed.toLowerCase() === "local-file") {
      return "local-file";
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
      if (!host) return null;
      return host;
    } catch (_) {
      return null;
    }
  }

  function normalizePathPrefix(pathname) {
    if (!pathname || typeof pathname !== "string") return "";
    let p = pathname.trim().replace(/\/+/g, "/");
    if (!p || p === "/") return "";
    if (!p.startsWith("/")) p = "/" + p;
    if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
    return p;
  }

  function parseUrlContext(urlOrHost) {
    if (!urlOrHost || typeof urlOrHost !== "string") {
      return { host: null, port: "", hostPort: null, path: "", firstPathSegment: "", isFile: false, isProtected: true };
    }
    const trimmed = urlOrHost.trim();
    if (!trimmed || INTERNAL_SCHEME_RE.test(trimmed)) {
      return { host: null, port: "", hostPort: null, path: "", firstPathSegment: "", isFile: false, isProtected: true };
    }
    if (trimmed.toLowerCase() === "local-file") {
      return { host: "local-file", port: "", hostPort: "local-file", path: "", firstPathSegment: "", isFile: true, isProtected: false };
    }

    const hasScheme = trimmed.includes("://");
    const candidate = trimmed.startsWith("*.") ? trimmed.slice(2) : trimmed;

    try {
      const u = hasScheme ? new URL(candidate) : new URL("https://" + candidate);
      if (u.protocol === "file:") {
        return { host: "local-file", port: "", hostPort: "local-file", path: "", firstPathSegment: "", isFile: true, isProtected: false };
      }
      if (u.protocol !== "http:" && u.protocol !== "https:") {
        return { host: null, port: "", hostPort: null, path: "", firstPathSegment: "", isFile: false, isProtected: true };
      }
      const host = u.hostname.toLowerCase().replace(/\.$/, "");
      if (!host) {
        return { host: null, port: "", hostPort: null, path: "", firstPathSegment: "", isFile: false, isProtected: true };
      }
      // Omit default ports (80 for http, 443 for https); URL already normalizes them to ""
      const port = u.port || "";
      const hostPort = port ? `${host}:${port}` : host;
      const path = normalizePathPrefix(u.pathname);
      const segs = path ? path.split("/").filter(Boolean) : [];
      const firstPathSegment = segs.length > 0 ? "/" + segs[0] : "";

      return {
        host,
        port,
        hostPort,
        path,
        firstPathSegment,
        isFile: false,
        isProtected: hasScheme ? isProtectedUrl(trimmed) : false
      };
    } catch (_) {
      return { host: null, port: "", hostPort: null, path: "", firstPathSegment: "", isFile: false, isProtected: true };
    }
  }

  /**
   * Normalizes a user-supplied rule key:
   *  - Plain host ("docs.google.com", "*.google.com") -> { key: "docs.google.com", isScoped: false, ... }
   *  - Port-scoped ("localhost:3000") -> { key: "localhost:3000", isScoped: true, ... }
   *  - Path-scoped ("docs.google.com/spreadsheets") -> { key: "docs.google.com/spreadsheets", isScoped: true, ... }
   *  - Port + path ("localhost:3000/admin") -> { key: "localhost:3000/admin", isScoped: true, ... }
   */
  function normalizeScopeKey(input) {
    if (!input || typeof input !== "string") return null;
    const trimmed = input.trim();
    if (!trimmed || INTERNAL_SCHEME_RE.test(trimmed)) return null;

    if (trimmed.toLowerCase() === "local-file") {
      return { key: "local-file", isScoped: false, host: "local-file", port: "", path: "" };
    }

    const ctx = parseUrlContext(trimmed);
    if (!ctx.host) return null;

    const isScoped = Boolean(ctx.port || ctx.path);
    const key = `${ctx.port ? `${ctx.host}:${ctx.port}` : ctx.host}${ctx.path}`;
    return {
      key,
      isScoped,
      host: ctx.host,
      port: ctx.port,
      path: ctx.path
    };
  }

  function isProtectedUrl(urlStr) {
    if (!urlStr || typeof urlStr !== "string") return true;
    if (INTERNAL_SCHEME_RE.test(urlStr)) {
      return true;
    }
    try {
      const u = new URL(urlStr);
      if (u.protocol === "file:") return false;
      if (u.protocol !== "http:" && u.protocol !== "https:") return true;
      const host = u.hostname.toLowerCase().replace(/\.$/, "");
      if (PROTECTED_HOSTS.has(host)) return true;
      for (const entry of PROTECTED_PATH_PREFIXES) {
        if (host === entry.host && u.pathname.startsWith(entry.prefix)) {
          return true;
        }
      }
      return false;
    } catch (_) {
      return true;
    }
  }

  function isPublicSuffix(domain) {
    if (!domain || typeof domain !== "string") return true;
    const parts = domain.toLowerCase().split(".");
    if (parts.length <= 1) return true;
    if (parts.length === 2 && MULTI_PART_PUBLIC_SUFFIXES.has(domain.toLowerCase())) {
      return true;
    }
    return false;
  }

  /**
   * Returns the registrable root domain if `hostname` is a subdomain (e.g. "docs.google.com" -> "google.com",
   * "www.reddit.com" -> "reddit.com", "a.b.co.uk" -> "b.co.uk"), or null if already at apex / IP / localhost.
   */
  function getParentDomain(hostname) {
    if (!hostname || typeof hostname !== "string") return null;
    const host = hostname.toLowerCase();
    if (host === "localhost" || host === "local-file" || isIpAddress(host)) {
      return null;
    }
    const parts = host.split(".");
    if (parts.length < 3) return null;

    const lastTwo = parts.slice(-2).join(".");
    if (MULTI_PART_PUBLIC_SUFFIXES.has(lastTwo)) {
      if (parts.length <= 3) return null;
      return parts.slice(-3).join(".");
    }
    return lastTwo;
  }

  function isWwwAlias(a, b) {
    if (!a || !b || a === b) return false;
    const la = a.toLowerCase();
    const lb = b.toLowerCase();
    return la === "www." + lb || lb === "www." + la;
  }

  // --- Schedule helpers ---

  function normalizeTimeString(str, fallback) {
    if (typeof str === "string") {
      const m = /^(\d{1,2}):(\d{2})$/.exec(str.trim());
      if (m) {
        const hh = Number(m[1]);
        const mm = Number(m[2]);
        if (hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59) {
          return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
        }
      }
    }
    return fallback;
  }

  function parseTimeMinutes(hhmm) {
    const clean = normalizeTimeString(hhmm, "00:00");
    const [h, m] = clean.split(":").map(Number);
    return h * 60 + m;
  }

  function sanitizeSchedule(raw) {
    return {
      enabled: Boolean(raw && typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_SCHEDULE.enabled),
      start: normalizeTimeString(raw && raw.start, DEFAULT_SCHEDULE.start),
      end: normalizeTimeString(raw && raw.end, DEFAULT_SCHEDULE.end)
    };
  }

  function isWithinSchedule(schedule, nowDate) {
    const sched = sanitizeSchedule(schedule);
    if (!sched.enabled) return true;
    const now = nowDate instanceof Date ? nowDate : new Date();
    const cur = now.getHours() * 60 + now.getMinutes();
    const start = parseTimeMinutes(sched.start);
    const end = parseTimeMinutes(sched.end);
    if (start === end) return true;
    if (start < end) {
      return cur >= start && cur < end;
    }
    // Overnight window (e.g. 19:00 -> 07:00)
    return cur >= start || cur < end;
  }

  function getNextScheduleBoundaryMs(schedule, nowDate) {
    const sched = sanitizeSchedule(schedule);
    if (!sched.enabled) return null;
    const now = nowDate instanceof Date ? nowDate : new Date();
    const candidates = [sched.start, sched.end].map((hhmm) => {
      const [h, m] = hhmm.split(":").map(Number);
      const d = new Date(now.getTime());
      d.setHours(h, m, 1, 0); // +1s past the exact minute boundary
      if (d.getTime() <= now.getTime()) {
        d.setDate(d.getDate() + 1);
      }
      return d.getTime();
    });
    return Math.min(...candidates);
  }

  // --- Element opt-out & visual filter helpers ---

  function sanitizeCssSelector(sel) {
    if (typeof sel !== "string") return null;
    const trimmed = sel.trim();
    if (!trimmed || trimmed.length > 160) return null;
    // Reject tokens that could break out of a selector list or inject rules
    if (/[{};]|<\/style|@import|expression\s*\(/i.test(trimmed)) return null;
    return trimmed;
  }

  function sanitizeSiteFilter(raw) {
    if (!raw || typeof raw !== "object") return { ...DEFAULT_FILTER };
    return {
      brightness:
        typeof raw.brightness === "number" && Number.isFinite(raw.brightness)
          ? Math.round(clamp(raw.brightness, 50, 130))
          : DEFAULT_FILTER.brightness,
      contrast:
        typeof raw.contrast === "number" && Number.isFinite(raw.contrast)
          ? Math.round(clamp(raw.contrast, 70, 140))
          : DEFAULT_FILTER.contrast,
      sepia:
        typeof raw.sepia === "number" && Number.isFinite(raw.sepia)
          ? Math.round(clamp(raw.sepia, 0, 60))
          : DEFAULT_FILTER.sepia
    };
  }

  function isDefaultFilter(f) {
    if (!f) return true;
    return (
      f.brightness === DEFAULT_FILTER.brightness &&
      f.contrast === DEFAULT_FILTER.contrast &&
      f.sepia === DEFAULT_FILTER.sepia
    );
  }

  function buildFilterCssValue(filter) {
    const f = sanitizeSiteFilter(filter);
    if (isDefaultFilter(f)) return "";
    const parts = [];
    if (f.brightness !== 100) parts.push(`brightness(${(f.brightness / 100).toFixed(2)})`);
    if (f.contrast !== 100) parts.push(`contrast(${(f.contrast / 100).toFixed(2)})`);
    if (f.sepia !== 0) parts.push(`sepia(${(f.sepia / 100).toFixed(2)})`);
    return parts.join(" ");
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
        if (host && VALID_RULES.has(v)) {
          cfg.rules[host] = v;
        }
      }
    }
    return cfg;
  }

  function sanitizePrefs(raw) {
    return {
      followSystemTheme:
        raw && typeof raw.followSystemTheme === "boolean"
          ? raw.followSystemTheme
          : DEFAULT_PREFS.followSystemTheme,
      showBadge:
        raw && typeof raw.showBadge === "boolean"
          ? raw.showBadge
          : DEFAULT_PREFS.showBadge,
      pierceShadowDom:
        raw && typeof raw.pierceShadowDom === "boolean"
          ? raw.pierceShadowDom
          : DEFAULT_PREFS.pierceShadowDom,
      prepaintCss:
        raw && typeof raw.prepaintCss === "boolean"
          ? raw.prepaintCss
          : DEFAULT_PREFS.prepaintCss,
      schedule: sanitizeSchedule(raw && raw.schedule)
    };
  }

  function sanitizeScoped(raw) {
    const out = {
      scopedRules: {},
      elementOptOuts: {},
      siteFilters: {}
    };
    if (!raw || typeof raw !== "object") return out;

    if (raw.scopedRules && typeof raw.scopedRules === "object" && !Array.isArray(raw.scopedRules)) {
      for (const [k, v] of Object.entries(raw.scopedRules)) {
        const parsed = normalizeScopeKey(k);
        if (parsed && parsed.isScoped && VALID_RULES.has(v)) {
          out.scopedRules[parsed.key] = v;
        }
      }
    }

    if (raw.elementOptOuts && typeof raw.elementOptOuts === "object" && !Array.isArray(raw.elementOptOuts)) {
      for (const [hostKey, list] of Object.entries(raw.elementOptOuts)) {
        const host = normalizeHost(hostKey);
        if (!host || !Array.isArray(list)) continue;
        const cleanList = [];
        const seen = new Set();
        for (const item of list) {
          const sel = sanitizeCssSelector(item);
          if (sel && !seen.has(sel) && cleanList.length < 20) {
            seen.add(sel);
            cleanList.push(sel);
          }
        }
        if (cleanList.length > 0) {
          out.elementOptOuts[host] = cleanList;
        }
      }
    }

    if (raw.siteFilters && typeof raw.siteFilters === "object" && !Array.isArray(raw.siteFilters)) {
      for (const [hostKey, fVal] of Object.entries(raw.siteFilters)) {
        const host = normalizeHost(hostKey);
        if (!host) continue;
        const cleanF = sanitizeSiteFilter(fVal);
        if (!isDefaultFilter(cleanF)) {
          out.siteFilters[host] = cleanF;
        }
      }
    }

    return out;
  }

  function isScopedEmpty(scoped) {
    const s = sanitizeScoped(scoped);
    return (
      Object.keys(s.scopedRules).length === 0 &&
      Object.keys(s.elementOptOuts).length === 0 &&
      Object.keys(s.siteFilters).length === 0
    );
  }

  // --- Rule matching (Scoped path/port + Host/www/parent) ---

  function pathMatchesPrefix(actualPath, rulePath) {
    if (!rulePath) return true;
    const actual = normalizePathPrefix(actualPath);
    const rule = normalizePathPrefix(rulePath);
    if (!rule) return true;
    if (actual === rule) return true;
    return actual.startsWith(rule + "/");
  }

  function findMatchingScopedRule(urlCtx, scopedRules) {
    if (!urlCtx || !urlCtx.host || !scopedRules) return { rule: null, matchedHost: null };
    const targetHost = urlCtx.host.toLowerCase();
    const targetPort = urlCtx.port || "";
    const targetPath = normalizePathPrefix(urlCtx.path);

    let best = null; // { rule, matchedHost, tier, pathLen }

    for (const [key, rule] of Object.entries(scopedRules)) {
      const parsed = normalizeScopeKey(key);
      if (!parsed || !parsed.isScoped || !VALID_RULES.has(rule)) continue;

      const hostExact = parsed.host === targetHost;
      const hostWww = !hostExact && isWwwAlias(parsed.host, targetHost);
      if (!hostExact && !hostWww) continue;

      // Port check: if rule specifies a port, URL must match that exact port
      if (parsed.port && parsed.port !== targetPort) continue;

      // Path check: if rule specifies a path prefix, URL path must match on segment boundary
      if (parsed.path && !pathMatchesPrefix(targetPath, parsed.path)) continue;

      // Specificity tier (higher wins):
      // 4: exact host + port + path
      // 3: exact host + path (or www alias + path as 2.5)
      // 2: exact host + port (no path)
      let tier = 0;
      if (parsed.port && parsed.path) tier = hostExact ? 4 : 3.5;
      else if (parsed.path) tier = hostExact ? 3 : 2.5;
      else if (parsed.port) tier = hostExact ? 2 : 1.5;

      const pathLen = parsed.path ? parsed.path.length : 0;
      if (!best || tier > best.tier || (tier === best.tier && pathLen > best.pathLen)) {
        best = { rule, matchedHost: parsed.key, tier, pathLen };
      }
    }

    return best ? { rule: best.rule, matchedHost: best.matchedHost } : { rule: null, matchedHost: null };
  }

  function findMatchingRule(hostname, rules) {
    if (!hostname || !rules) return { rule: null, matchedHost: null };
    const host = hostname.toLowerCase();

    // 1. Exact host match
    if (rules[host]) {
      return { rule: rules[host], matchedHost: host };
    }

    // Do not alias or walk parent labels for IPs, localhost, or local-file
    if (host === "localhost" || host === "local-file" || isIpAddress(host)) {
      return { rule: null, matchedHost: null };
    }

    // 2. Toggle leading www. alias for exact match
    const noWww = host.startsWith("www.") ? host.slice(4) : null;
    if (noWww && rules[noWww]) {
      return { rule: rules[noWww], matchedHost: noWww };
    }
    const withWww = !host.startsWith("www.") ? "www." + host : null;
    if (withWww && rules[withWww]) {
      return { rule: rules[withWww], matchedHost: withWww };
    }

    // 3. Walk parent domains (e.g., docs.sub.example.com -> sub.example.com -> example.com)
    const parts = (noWww || host).split(".");
    for (let i = 1; i < parts.length - 1; i++) {
      const parent = parts.slice(i).join(".");
      if (isPublicSuffix(parent)) continue;
      if (rules[parent]) {
        return { rule: rules[parent], matchedHost: parent };
      }
    }

    return { rule: null, matchedHost: null };
  }

  function resolveElementOptOuts(hostname, scoped) {
    if (!hostname || !scoped || !scoped.elementOptOuts) return [];
    const map = scoped.elementOptOuts;
    const host = hostname.toLowerCase();
    const collected = [];
    const seen = new Set();

    const addFrom = (k) => {
      const list = map[k];
      if (!Array.isArray(list)) return;
      for (const s of list) {
        if (!seen.has(s)) {
          seen.add(s);
          collected.push(s);
        }
      }
    };

    addFrom(host);
    if (host !== "localhost" && host !== "local-file" && !isIpAddress(host)) {
      const noWww = host.startsWith("www.") ? host.slice(4) : null;
      if (noWww) addFrom(noWww);
      else addFrom("www." + host);

      const parts = (noWww || host).split(".");
      for (let i = 1; i < parts.length - 1; i++) {
        const parent = parts.slice(i).join(".");
        if (!isPublicSuffix(parent)) addFrom(parent);
      }
    }
    return collected;
  }

  function resolveSiteFilter(hostname, scoped) {
    if (!hostname || !scoped || !scoped.siteFilters) return null;
    const map = scoped.siteFilters;
    const host = hostname.toLowerCase();
    if (map[host]) return sanitizeSiteFilter(map[host]);

    if (host !== "localhost" && host !== "local-file" && !isIpAddress(host)) {
      const noWww = host.startsWith("www.") ? host.slice(4) : null;
      if (noWww && map[noWww]) return sanitizeSiteFilter(map[noWww]);
      if (!noWww && map["www." + host]) return sanitizeSiteFilter(map["www." + host]);
      const parts = (noWww || host).split(".");
      for (let i = 1; i < parts.length - 1; i++) {
        const parent = parts.slice(i).join(".");
        if (!isPublicSuffix(parent) && map[parent]) return sanitizeSiteFilter(map[parent]);
      }
    }
    return null;
  }

  /**
   * Resolves what action should apply to a page under Chrome's WebContentsForceDark flag.
   * Accepts either a hostname ("docs.google.com") OR a full URL ("https://docs.google.com/spreadsheets/d/1").
   */
  function resolveEffectiveAction(config, hostOrUrl, options) {
    const cfg = sanitizeConfig(config);
    const prefs = sanitizePrefs(options && options.prefs);
    const scoped = sanitizeScoped(options && options.scoped);
    const systemPrefersDark =
      options && typeof options.systemPrefersDark === "boolean" ? options.systemPrefersDark : null;
    const nowDate = options && options.now instanceof Date ? options.now : new Date();

    const urlInput = (options && options.url) || hostOrUrl;
    const urlCtx = parseUrlContext(urlInput);
    const hostname = urlCtx.host || normalizeHost(hostOrUrl);

    if (!hostname) {
      return {
        action: "native-dark",
        rule: null,
        matchedHost: null,
        matchedScope: null,
        effectiveDark: false,
        pausedReason: null,
        elementOptOuts: [],
        siteFilter: null
      };
    }

    const scopedMatch = findMatchingScopedRule(urlCtx, scoped.scopedRules);
    const hostMatch = scopedMatch.rule ? null : findMatchingRule(hostname, cfg.rules);
    const rule = scopedMatch.rule || (hostMatch ? hostMatch.rule : null);
    const matchedHost = scopedMatch.rule ? scopedMatch.matchedHost : hostMatch ? hostMatch.matchedHost : null;
    const matchedScope = scopedMatch.rule ? "scoped" : rule ? "host" : null;
    const elementOptOuts = resolveElementOptOuts(hostname, scoped);
    const siteFilter = resolveSiteFilter(hostname, scoped);

    if (!cfg.enabled) {
      return {
        action: "smart-opt-out",
        rule,
        matchedHost,
        matchedScope,
        effectiveDark: false,
        pausedReason: "global",
        elementOptOuts,
        siteFilter
      };
    }

    if (prefs.schedule.enabled && !isWithinSchedule(prefs.schedule, nowDate)) {
      return {
        action: "smart-opt-out",
        rule,
        matchedHost,
        matchedScope,
        effectiveDark: false,
        pausedReason: "schedule",
        elementOptOuts,
        siteFilter
      };
    }

    if (prefs.followSystemTheme && systemPrefersDark === false) {
      return {
        action: "smart-opt-out",
        rule,
        matchedHost,
        matchedScope,
        effectiveDark: false,
        pausedReason: "system-light",
        elementOptOuts,
        siteFilter
      };
    }

    if (rule === "light") {
      return {
        action: "opt-out",
        rule,
        matchedHost,
        matchedScope,
        effectiveDark: false,
        pausedReason: null,
        elementOptOuts,
        siteFilter
      };
    }
    if (rule === "force") {
      return {
        action: "force-dark",
        rule,
        matchedHost,
        matchedScope,
        effectiveDark: true,
        pausedReason: null,
        elementOptOuts,
        siteFilter
      };
    }
    if (rule === "dark") {
      return {
        action: "native-dark",
        rule,
        matchedHost,
        matchedScope,
        effectiveDark: true,
        pausedReason: null,
        elementOptOuts,
        siteFilter
      };
    }

    if (cfg.mode === "allowlist") {
      return {
        action: "smart-opt-out",
        rule: null,
        matchedHost: null,
        matchedScope: null,
        effectiveDark: false,
        pausedReason: null,
        elementOptOuts,
        siteFilter
      };
    }
    return {
      action: "native-dark",
      rule: null,
      matchedHost: null,
      matchedScope: null,
      effectiveDark: true,
      pausedReason: null,
      elementOptOuts,
      siteFilter
    };
  }

  /**
   * Sets or clears ("auto") a host-level rule while keeping www. aliases tidy.
   */
  function setSiteRule(config, hostname, rule) {
    const cfg = sanitizeConfig(config);
    const host = normalizeHost(hostname);
    if (!host) return cfg;

    const nextRules = { ...cfg.rules };
    const wwwPeer = !host.startsWith("www.") ? "www." + host : null;

    if (rule === "auto" || !rule) {
      delete nextRules[host];
      if (wwwPeer && nextRules[wwwPeer]) {
        delete nextRules[wwwPeer];
      }
    } else if (VALID_RULES.has(rule)) {
      nextRules[host] = rule;
      if (wwwPeer && nextRules[wwwPeer]) {
        delete nextRules[wwwPeer];
      }
    }

    return { ...cfg, rules: nextRules };
  }

  /**
   * Sets or clears either a plain host rule (config.rules) OR a port/path scoped rule (scoped.scopedRules).
   */
  function setAnyRule(config, scoped, keyInput, rule) {
    const parsed = normalizeScopeKey(keyInput);
    const cleanCfg = sanitizeConfig(config);
    const cleanScoped = sanitizeScoped(scoped);
    if (!parsed) return { config: cleanCfg, scoped: cleanScoped };

    if (!parsed.isScoped) {
      return {
        config: setSiteRule(cleanCfg, parsed.host, rule),
        scoped: cleanScoped
      };
    }

    const nextScopedRules = { ...cleanScoped.scopedRules };
    if (rule === "auto" || !rule) {
      delete nextScopedRules[parsed.key];
    } else if (VALID_RULES.has(rule)) {
      nextScopedRules[parsed.key] = rule;
    }

    return {
      config: cleanCfg,
      scoped: { ...cleanScoped, scopedRules: nextScopedRules }
    };
  }

  function addElementOptOut(scoped, hostname, selectors) {
    const cleanScoped = sanitizeScoped(scoped);
    const host = normalizeHost(hostname);
    if (!host) return cleanScoped;

    const list = Array.isArray(selectors) ? selectors : [selectors];
    const existing = cleanScoped.elementOptOuts[host] ? [...cleanScoped.elementOptOuts[host]] : [];
    const seen = new Set(existing);

    for (const raw of list) {
      const sel = sanitizeCssSelector(raw);
      if (sel && !seen.has(sel) && existing.length < 20) {
        seen.add(sel);
        existing.push(sel);
      }
    }

    const nextMap = { ...cleanScoped.elementOptOuts };
    if (existing.length > 0) nextMap[host] = existing;
    return { ...cleanScoped, elementOptOuts: nextMap };
  }

  function removeElementOptOut(scoped, hostname, selectors) {
    const cleanScoped = sanitizeScoped(scoped);
    const host = normalizeHost(hostname);
    if (!host || !cleanScoped.elementOptOuts[host]) return cleanScoped;

    const nextMap = { ...cleanScoped.elementOptOuts };
    if (!selectors) {
      delete nextMap[host];
      return { ...cleanScoped, elementOptOuts: nextMap };
    }

    const toRemove = new Set(
      (Array.isArray(selectors) ? selectors : [selectors])
        .map((s) => sanitizeCssSelector(s))
        .filter(Boolean)
    );
    const remaining = cleanScoped.elementOptOuts[host].filter((s) => !toRemove.has(s));
    if (remaining.length > 0) nextMap[host] = remaining;
    else delete nextMap[host];

    return { ...cleanScoped, elementOptOuts: nextMap };
  }

  function setSiteFilter(scoped, hostname, patch) {
    const cleanScoped = sanitizeScoped(scoped);
    const host = normalizeHost(hostname);
    if (!host) return cleanScoped;

    const nextFilters = { ...cleanScoped.siteFilters };
    if (!patch) {
      delete nextFilters[host];
      return { ...cleanScoped, siteFilters: nextFilters };
    }

    const current = nextFilters[host] ? sanitizeSiteFilter(nextFilters[host]) : { ...DEFAULT_FILTER };
    const updated = sanitizeSiteFilter({ ...current, ...patch });
    if (isDefaultFilter(updated)) {
      delete nextFilters[host];
    } else {
      nextFilters[host] = updated;
    }
    return { ...cleanScoped, siteFilters: nextFilters };
  }

  function computeToggledRule(config, hostname) {
    const cfg = sanitizeConfig(config);
    const host = normalizeHost(hostname);
    if (!host) return cfg;

    const baseCfg = cfg.enabled ? cfg : { ...cfg, enabled: true };
    const resolved = resolveEffectiveAction(baseCfg, host);
    const nextRules = { ...baseCfg.rules };

    if (!cfg.enabled) {
      if (!resolved.effectiveDark) {
        if (resolved.matchedHost === host || resolved.matchedHost === "www." + host) {
          delete nextRules[resolved.matchedHost];
        }
        const afterClear = resolveEffectiveAction({ ...baseCfg, rules: nextRules }, host);
        if (!afterClear.effectiveDark) {
          nextRules[host] = "dark";
        }
      }
      return { ...baseCfg, rules: nextRules };
    }

    const isDirectOrWwwOnly =
      resolved.matchedHost === host || resolved.matchedHost === "www." + host;

    if (baseCfg.mode === "blocklist") {
      if (resolved.effectiveDark) {
        if (resolved.matchedHost === "www." + host) {
          delete nextRules[resolved.matchedHost];
        }
        nextRules[host] = "light";
      } else {
        delete nextRules[host];
        if (isDirectOrWwwOnly && resolved.matchedHost) {
          delete nextRules[resolved.matchedHost];
        } else if (resolved.matchedHost && resolved.matchedHost !== host) {
          nextRules[host] = "dark";
        }
      }
    } else {
      if (!resolved.effectiveDark) {
        if (resolved.matchedHost === "www." + host) {
          delete nextRules[resolved.matchedHost];
        }
        nextRules[host] = "dark";
      } else {
        delete nextRules[host];
        if (isDirectOrWwwOnly && resolved.matchedHost) {
          delete nextRules[resolved.matchedHost];
        } else if (resolved.matchedHost && resolved.matchedHost !== host) {
          nextRules[host] = "light";
        }
      }
    }

    return { ...baseCfg, rules: nextRules };
  }

  function computeForcedRule(config, hostname) {
    const cfg = sanitizeConfig(config);
    const host = normalizeHost(hostname);
    if (!host) return cfg;
    const baseCfg = cfg.enabled ? cfg : { ...cfg, enabled: true };
    const resolved = resolveEffectiveAction(baseCfg, host);
    if (resolved.action === "force-dark" && (resolved.matchedHost === host || resolved.matchedHost === "www." + host)) {
      return setSiteRule(baseCfg, host, "auto");
    }
    return setSiteRule(baseCfg, host, "force");
  }

  // --- Dynamic Pre-Paint CSS Spec Builder (for chrome.scripting.registerContentScripts) ---

  function hostToChromeMatchPatterns(host) {
    if (!host || host === "local-file") return [];
    // Chrome match patterns reject IPv6 brackets
    if (host.includes(":")) return [];
    if (host === "localhost" || isIpAddress(host)) {
      return [`*://${host}/*`];
    }
    const base = host.startsWith("www.") ? host.slice(4) : host;
    if (host.startsWith("www.")) {
      return [`*://${host}/*`, `*://${base}/*`];
    }
    return [`*://${host}/*`, `*://*.${host}/*`];
  }

  function scopedKeyToChromePattern(key) {
    const parsed = normalizeScopeKey(key);
    if (!parsed || !parsed.host || parsed.host === "local-file" || parsed.host.includes(":")) return null;
    // Chrome match patterns do NOT support explicit port numbers; exclude whole host safely instead
    if (parsed.port) return null;
    const pathPart = parsed.path ? `${parsed.path}/*` : "/*";
    return [`*://${parsed.host}${pathPart}`, ...(parsed.path ? [`*://${parsed.host}${parsed.path}`] : [])];
  }

  function isSubdomainOf(childHost, parentHost) {
    if (!childHost || !parentHost || childHost === parentHost) return false;
    return childHost.endsWith("." + parentHost);
  }

  /**
   * Computes dynamic content-script CSS registrations for zero-flash pre-paint Light/Force rules.
   * Returns an array of script descriptors ready for chrome.scripting.registerContentScripts.
   */
  function buildPrepaintScriptSpecs(config, prefs, scoped, runtimeOpts) {
    const cleanCfg = sanitizeConfig(config);
    const cleanPrefs = sanitizePrefs(prefs);
    const cleanScoped = sanitizeScoped(scoped);
    const nowDate = runtimeOpts && runtimeOpts.now instanceof Date ? runtimeOpts.now : new Date();
    const systemPrefersDark =
      runtimeOpts && typeof runtimeOpts.systemPrefersDark === "boolean" ? runtimeOpts.systemPrefersDark : null;

    if (!cleanPrefs.prepaintCss || !cleanCfg.enabled) return [];
    if (cleanPrefs.schedule.enabled && !isWithinSchedule(cleanPrefs.schedule, nowDate)) return [];
    if (cleanPrefs.followSystemTheme && systemPrefersDark === false) return [];

    const lightHosts = [];
    const forceHosts = [];
    const darkHosts = [];

    for (const [host, rule] of Object.entries(cleanCfg.rules)) {
      if (rule === "light") lightHosts.push(host);
      else if (rule === "force") forceHosts.push(host);
      else if (rule === "dark") darkHosts.push(host);
    }

    // Collect hosts with scoped port/path overrides so parent pre-paint rules exclude them safely
    const scopedByRule = { light: [], force: [], dark: [] };
    const hostsWithAnyScopedOverride = new Set();
    for (const [key, rule] of Object.entries(cleanScoped.scopedRules)) {
      const parsed = normalizeScopeKey(key);
      if (!parsed) continue;
      hostsWithAnyScopedOverride.add(parsed.host);
      if (scopedByRule[rule]) scopedByRule[rule].push(key);
    }

    const specs = [];

    function buildSpec(id, cssFile, targetHosts, targetScopedKeys, otherHosts) {
      const matches = new Set();
      const excludes = new Set();

      for (const h of targetHosts) {
        for (const p of hostToChromeMatchPatterns(h)) matches.add(p);
        // Exclude more-specific subdomains with a different rule
        for (const other of otherHosts) {
          if (isSubdomainOf(other, h) || isWwwAlias(other, h)) {
            for (const p of hostToChromeMatchPatterns(other)) excludes.add(p);
          }
        }
        // Exclude hosts that have scoped rules with a potentially conflicting rule
        for (const sh of hostsWithAnyScopedOverride) {
          if (sh === h || isSubdomainOf(sh, h) || isWwwAlias(sh, h)) {
            excludes.add(`*://${sh}/*`);
          }
        }
      }

      for (const sk of targetScopedKeys) {
        const pats = scopedKeyToChromePattern(sk);
        if (pats) {
          for (const p of pats) matches.add(p);
        }
      }

      if (matches.size === 0) return;
      const spec = {
        id,
        css: [cssFile],
        matches: [...matches].sort(),
        runAt: "document_start",
        allFrames: true
      };
      if (excludes.size > 0) {
        spec.excludeMatches = [...excludes].sort();
      }
      specs.push(spec);
    }

    buildSpec("nds-prepaint-light", "prepaint-light.css", lightHosts, scopedByRule.light, [...darkHosts, ...forceHosts]);
    buildSpec("nds-prepaint-force", "prepaint-force.css", forceHosts, scopedByRule.force, [...darkHosts, ...lightHosts]);

    return specs;
  }

  // --- Chrome Sync Sharding & Storage Helpers ---

  function packSyncItems(config, prefs, prevShardCount, scoped) {
    const cleanCfg = sanitizeConfig(config);
    const cleanPrefs = sanitizePrefs(prefs);
    const cleanScoped = sanitizeScoped(scoped);
    const entries = Object.entries(cleanCfg.rules).sort((a, b) => a[0].localeCompare(b[0]));

    const primaryRules = {};
    const shards = [];

    const primaryBaseBytes =
      utf8ByteLength(STORAGE_KEY) +
      utf8ByteLength(JSON.stringify({ enabled: cleanCfg.enabled, mode: cleanCfg.mode, rules: {} }));

    let primaryBytes = primaryBaseBytes;
    let overflowIdx = 0;

    for (let i = 0; i < entries.length; i++) {
      const [host, rule] = entries[i];
      const entryBytes = utf8ByteLength(JSON.stringify(host)) + utf8ByteLength(JSON.stringify(rule)) + 2;
      if (shards.length === 0 && primaryBytes + entryBytes <= MAX_SYNC_ITEM_BYTES) {
        primaryRules[host] = rule;
        primaryBytes += entryBytes;
      } else {
        overflowIdx = i;
        break;
      }
      overflowIdx = i + 1;
    }

    if (overflowIdx < entries.length) {
      let currentShard = {};
      let currentKey = SHARD_PREFIX + "0";
      let currentBytes = utf8ByteLength(currentKey) + 2;

      for (let i = overflowIdx; i < entries.length; i++) {
        const [host, rule] = entries[i];
        const entryBytes = utf8ByteLength(JSON.stringify(host)) + utf8ByteLength(JSON.stringify(rule)) + 2;
        if (Object.keys(currentShard).length > 0 && currentBytes + entryBytes > MAX_SYNC_ITEM_BYTES) {
          shards.push(currentShard);
          currentShard = {};
          currentKey = SHARD_PREFIX + String(shards.length);
          currentBytes = utf8ByteLength(currentKey) + 2;
        }
        currentShard[host] = rule;
        currentBytes += entryBytes;
      }
      if (Object.keys(currentShard).length > 0) {
        shards.push(currentShard);
      }
    }

    const toSet = {
      [STORAGE_KEY]: {
        enabled: cleanCfg.enabled,
        mode: cleanCfg.mode,
        rules: primaryRules
      },
      [PREFS_KEY]: {
        followSystemTheme: cleanPrefs.followSystemTheme,
        showBadge: cleanPrefs.showBadge,
        pierceShadowDom: cleanPrefs.pierceShadowDom,
        prepaintCss: cleanPrefs.prepaintCss,
        schedule: cleanPrefs.schedule,
        shardCount: shards.length
      }
    };

    const toRemove = [];
    if (!isScopedEmpty(cleanScoped)) {
      toSet[SCOPED_KEY] = cleanScoped;
    } else {
      toRemove.push(SCOPED_KEY);
    }

    for (let i = 0; i < shards.length; i++) {
      toSet[SHARD_PREFIX + String(i)] = shards[i];
    }

    const oldCount = typeof prevShardCount === "number" && prevShardCount > 0 ? prevShardCount : 0;
    for (let i = shards.length; i < oldCount; i++) {
      toRemove.push(SHARD_PREFIX + String(i));
    }

    let totalBytes = 0;
    let scopedItemBytes = 0;
    for (const [k, v] of Object.entries(toSet)) {
      const b = utf8ByteLength(k) + utf8ByteLength(JSON.stringify(v));
      totalBytes += b;
      if (k === SCOPED_KEY) scopedItemBytes = b;
    }

    return {
      toSet,
      toRemove,
      totalBytes,
      shardCount: shards.length,
      exceedsTotalQuota: totalBytes > MAX_SYNC_TOTAL_BYTES || scopedItemBytes > MAX_SYNC_ITEM_BYTES
    };
  }

  function unpackSyncItems(items) {
    const safeItems = items && typeof items === "object" ? items : {};
    const primary = sanitizeConfig(safeItems[STORAGE_KEY]);
    const rawPrefs = safeItems[PREFS_KEY];
    const prefs = sanitizePrefs(rawPrefs);
    const scoped = sanitizeScoped(safeItems[SCOPED_KEY]);

    const mergedRules = { ...primary.rules };
    let maxShardIdx = -1;

    for (const [key, val] of Object.entries(safeItems)) {
      if (!key.startsWith(SHARD_PREFIX)) continue;
      const idx = Number(key.slice(SHARD_PREFIX.length));
      if (!Number.isInteger(idx) || idx < 0) continue;
      if (idx > maxShardIdx) maxShardIdx = idx;
      if (val && typeof val === "object" && !Array.isArray(val)) {
        for (const [hostKey, ruleVal] of Object.entries(val)) {
          const host = normalizeHost(hostKey);
          if (host && VALID_RULES.has(ruleVal)) {
            mergedRules[host] = ruleVal;
          }
        }
      }
    }

    const declaredShards =
      rawPrefs && typeof rawPrefs.shardCount === "number" && rawPrefs.shardCount >= 0
        ? rawPrefs.shardCount
        : 0;

    return {
      config: {
        enabled: primary.enabled,
        mode: primary.mode,
        rules: mergedRules
      },
      prefs,
      scoped,
      shardCount: Math.max(declaredShards, maxShardIdx + 1)
    };
  }

  function isSyncChangeRelevant(changes) {
    if (!changes || typeof changes !== "object") return false;
    for (const key of Object.keys(changes)) {
      if (key === STORAGE_KEY || key === PREFS_KEY || key === SCOPED_KEY || key.startsWith(SHARD_PREFIX)) {
        return true;
      }
    }
    return false;
  }

  function validateImportPayload(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { ok: false, error: "File must contain a JSON object." };
    }

    const hasEnabled = typeof raw.enabled === "boolean";
    const hasMode = raw.mode === "blocklist" || raw.mode === "allowlist";
    const hasRulesObj = Boolean(raw.rules && typeof raw.rules === "object" && !Array.isArray(raw.rules));
    const hasScopedObj = Boolean(raw.scoped && typeof raw.scoped === "object" && !Array.isArray(raw.scoped));

    if (!hasRulesObj && !hasMode && !hasEnabled && !hasScopedObj) {
      return { ok: false, error: "Not a Native Dark Selector export file." };
    }

    if (raw.rules !== undefined && !hasRulesObj) {
      return { ok: false, error: "Invalid 'rules' field in JSON." };
    }

    const config = sanitizeConfig(raw);
    const prefs = raw.prefs && typeof raw.prefs === "object" ? sanitizePrefs(raw.prefs) : null;
    const scoped = hasScopedObj ? sanitizeScoped(raw.scoped) : null;

    if (
      hasRulesObj &&
      Object.keys(raw.rules).length > 0 &&
      Object.keys(config.rules).length === 0 &&
      !hasMode &&
      !hasScopedObj
    ) {
      return { ok: false, error: "No valid domain rules found in JSON." };
    }

    const totalRules =
      Object.keys(config.rules).length + (scoped ? Object.keys(scoped.scopedRules).length : 0);

    return {
      ok: true,
      config,
      prefs,
      scoped,
      ruleCount: totalRules
    };
  }

  function mergeConfigs(currentCfg, importedCfg) {
    const cur = sanitizeConfig(currentCfg);
    const imp = sanitizeConfig(importedCfg);
    return {
      enabled: cur.enabled,
      mode: cur.mode,
      rules: { ...cur.rules, ...imp.rules }
    };
  }

  function mergeScoped(currentScoped, importedScoped) {
    const cur = sanitizeScoped(currentScoped);
    const imp = sanitizeScoped(importedScoped);
    const elementOptOuts = { ...cur.elementOptOuts };
    for (const [host, sels] of Object.entries(imp.elementOptOuts)) {
      const merged = Array.from(new Set([...(elementOptOuts[host] || []), ...sels])).slice(0, 20);
      if (merged.length > 0) elementOptOuts[host] = merged;
    }
    return {
      scopedRules: { ...cur.scopedRules, ...imp.scopedRules },
      elementOptOuts,
      siteFilters: { ...cur.siteFilters, ...imp.siteFilters }
    };
  }

  function buildExportPayload(config, prefs, scoped) {
    const cleanScoped = sanitizeScoped(scoped);
    const payload = {
      schemaVersion: 3,
      exportedAt: new Date().toISOString(),
      ...sanitizeConfig(config),
      prefs: sanitizePrefs(prefs)
    };
    if (!isScopedEmpty(cleanScoped)) {
      payload.scoped = cleanScoped;
    }
    return payload;
  }

  // --- Chrome Storage Async Wrappers ---

  async function loadSyncedState() {
    const items = await chrome.storage.sync.get(null);
    return unpackSyncItems(items);
  }

  async function mirrorToLocalCache(config, prefs, scoped) {
    if (typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) return;
    try {
      await chrome.storage.local.set({
        [LOCAL_CACHE_KEY]: {
          config: sanitizeConfig(config),
          prefs: sanitizePrefs(prefs),
          scoped: sanitizeScoped(scoped)
        }
      });
    } catch (_) {}
  }

  async function loadLocalCachedState() {
    if (typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) return null;
    try {
      const res = await chrome.storage.local.get(LOCAL_CACHE_KEY);
      const cached = res && res[LOCAL_CACHE_KEY];
      if (!cached || typeof cached !== "object" || !cached.config) return null;
      return {
        config: sanitizeConfig(cached.config),
        prefs: sanitizePrefs(cached.prefs),
        scoped: sanitizeScoped(cached.scoped)
      };
    } catch (_) {
      return null;
    }
  }

  async function saveSyncedState(config, prefs, scoped) {
    const cleanCfg = sanitizeConfig(config);
    const cleanPrefs = sanitizePrefs(prefs);
    const cleanScoped = sanitizeScoped(scoped);
    const current = await chrome.storage.sync.get(null);
    const { shardCount: prevShards } = unpackSyncItems(current);
    const packed = packSyncItems(cleanCfg, cleanPrefs, prevShards, cleanScoped);

    if (packed.exceedsTotalQuota) {
      throw new Error("Sync storage quota exceeded. Remove unused rules or element overrides before saving.");
    }

    await chrome.storage.sync.set(packed.toSet);
    if (packed.toRemove.length > 0) {
      await chrome.storage.sync.remove(packed.toRemove);
    }
    await mirrorToLocalCache(cleanCfg, cleanPrefs, cleanScoped);

    return {
      config: cleanCfg,
      prefs: cleanPrefs,
      scoped: cleanScoped,
      totalBytes: packed.totalBytes,
      shardCount: packed.shardCount
    };
  }

  const api = {
    STORAGE_KEY,
    PREFS_KEY,
    SCOPED_KEY,
    SHARD_PREFIX,
    LOCAL_CACHE_KEY,
    MAX_SYNC_ITEM_BYTES,
    MAX_SYNC_TOTAL_BYTES,
    DEFAULT_CONFIG,
    DEFAULT_SCHEDULE,
    DEFAULT_PREFS,
    DEFAULT_FILTER,
    DEFAULT_SCOPED,
    PROTECTED_HOSTS,
    utf8ByteLength,
    isIpAddress,
    normalizeHost,
    normalizePathPrefix,
    parseUrlContext,
    normalizeScopeKey,
    isProtectedUrl,
    isPublicSuffix,
    getParentDomain,
    isWwwAlias,
    normalizeTimeString,
    parseTimeMinutes,
    sanitizeSchedule,
    isWithinSchedule,
    getNextScheduleBoundaryMs,
    sanitizeCssSelector,
    sanitizeSiteFilter,
    isDefaultFilter,
    buildFilterCssValue,
    sanitizeConfig,
    sanitizePrefs,
    sanitizeScoped,
    isScopedEmpty,
    pathMatchesPrefix,
    findMatchingScopedRule,
    findMatchingRule,
    resolveElementOptOuts,
    resolveSiteFilter,
    resolveEffectiveAction,
    setSiteRule,
    setAnyRule,
    addElementOptOut,
    removeElementOptOut,
    setSiteFilter,
    computeToggledRule,
    computeForcedRule,
    buildPrepaintScriptSpecs,
    packSyncItems,
    unpackSyncItems,
    isSyncChangeRelevant,
    validateImportPayload,
    mergeConfigs,
    mergeScoped,
    buildExportPayload,
    loadSyncedState,
    saveSyncedState,
    loadLocalCachedState,
    mirrorToLocalCache
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  root.NDS = api;
})(typeof globalThis !== "undefined" ? globalThis : self);
