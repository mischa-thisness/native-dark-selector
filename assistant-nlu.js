/* Native Dark Selector — Natural Language & Voice Assistant NLU + Action Reducer.
 * Works 100% offline with zero API key for instant voice/text control, and also validates
 * structured JSON action plans from optional BYOK AI providers (Gemini / OpenAI / Ollama).
 * Loaded in assistant.html (window) and Node tests.
 */
(function (root) {
  "use strict";

  const NDS = root.NDS || (typeof require === "function" ? require("./shared.js") : null);

  function parseSpokenTime(raw) {
    if (!raw || typeof raw !== "string") return null;
    const m = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i.exec(raw.trim());
    if (!m) return null;
    let h = Number(m[1]);
    const min = m[2] !== undefined ? Number(m[2]) : 0;
    const mer = m[3] ? m[3].toLowerCase() : null;
    if (min < 0 || min > 59) return null;
    if (mer) {
      if (h < 1 || h > 12) return null;
      if (mer === "pm" && h !== 12) h += 12;
      if (mer === "am" && h === 12) h = 0;
    } else if (h < 0 || h > 23) {
      return null;
    }
    return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
  }

  function extractExplicitTarget(clause) {
    // Match explicit domain/port/path tokens like "docs.google.com/spreadsheets", "localhost:3000", "figma.com"
    const m = clause.match(
      /\b((?:localhost|\d{1,3}(?:\.\d{1,3}){3}|(?:[a-z0-9-]+\.)+[a-z]{2,})(?::\d{2,5})?(?:\/[a-z0-9._~:/?#[\]@!$&'()*+,;=%-]*)?)\b/i
    );
    if (!m) return null;
    const candidate = m[1].replace(/[.,;!?]+$/, "");
    // Avoid mistaking CSS class selectors like ".sidebar" or decimal numbers like "1.5"
    if (/^\d+\.\d+$/.test(candidate)) return null;
    const idx = m.index || 0;
    if (idx > 0 && clause[idx - 1] === ".") return null;
    const parsed = NDS ? NDS.normalizeScopeKey(candidate) : null;
    return parsed ? parsed.key : null;
  }

  function extractExplicitSelector(clause) {
    // Backticked selector: keep `.map-box` light
    const bt = clause.match(/`([^`]+)`/);
    if (bt && NDS) {
      const clean = NDS.sanitizeCssSelector(bt[1]);
      if (clean) return clean;
    }
    // Explicit #id or .class selector token
    const sel = clause.match(/(?:^|\s)([#.][a-zA-Z_][\w-]*(?:\.[a-zA-Z_][\w-]*)*)/);
    if (sel && NDS) {
      const clean = NDS.sanitizeCssSelector(sel[1]);
      if (clean) return clean;
    }
    // Quoted selector after keyword "selector"
    const quoted = clause.match(/selector\s+["']([^"']+)["']/i);
    if (quoted && NDS) {
      const clean = NDS.sanitizeCssSelector(quoted[1]);
      if (clean) return clean;
    }
    return null;
  }

  function resolveTargetKey(clause, context) {
    const explicit = extractExplicitTarget(clause);
    if (explicit) return explicit;

    const ctx = context || {};
    const lower = clause.toLowerCase();

    if (/\b(entire|whole|root|all\s+subdomains?)\s+(domain|site)\b|\ball\s+subdomains?\b/.test(lower)) {
      return ctx.parentDomain || ctx.host || null;
    }
    if (/\b(this\s+path|only\s+this\s+page|just\s+this\s+(path|page|section|route))\b/.test(lower)) {
      if (ctx.host) {
        const base = ctx.port ? `${ctx.host}:${ctx.port}` : ctx.host;
        const seg = ctx.firstPathSegment || ctx.path || "";
        return seg ? `${base}${seg}` : base;
      }
    }
    if (/\b(this\s+port|only\s+this\s+port)\b/.test(lower) && ctx.host && ctx.port) {
      return `${ctx.host}:${ctx.port}`;
    }
    return ctx.host || null;
  }

  function splitClauses(text) {
    const trimmed = (text || "").trim();
    if (!trimmed) return [];
    // Do not split "maps and charts" or "images and videos" inside one phrase,
    // only split on punctuation or "and/then" followed by a fresh action verb/clause.
    return trimmed
      .split(/\s*(?:;|,(?=\s*[a-zA-Z])|\band\s+(?=(?:make|set|keep|fix|turn|force|exclude|reset|enable|disable|schedule|pause|resume|hide|show|boost|increase|decrease|lower|raise|add|remove|clear|undo|follow|use)\b)|\bthen\s+)\s*/i)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  function parseSingleClause(clause, context) {
    const lower = clause.toLowerCase().trim();
    if (!lower) return [];

    // 1. Undo
    if (/^(undo|revert|roll\s*back|go\s+back|cancel\s+last)\b/.test(lower)) {
      return [{ type: "undo" }];
    }

    // 2. Help
    if (/^(help|commands|examples|what\s+can\s+you\s+do)\b/.test(lower)) {
      return [{ type: "help" }];
    }

    // 3. Diagnose / Status
    if (
      /\b(why\s+is\s+(this|it|the\s+page)\s+(still\s+)?(white|light|bright|not\s+dark)|diagnose|what'?s\s+wrong|check\s+(this\s+)?page|status|inspect)\b/.test(
        lower
      )
    ) {
      return [{ type: "diagnose" }];
    }

    // 4. Schedule ("schedule 7pm to 7am", "dark hours 20:00 - 06:30", "turn off schedule")
    const schedRange = lower.match(
      /\b(?:schedule|dark\s+hours?|auto\s+hours?|night\s+hours?)\b.*?\b(?:from\s+)?(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\s*(?:to|-|until|–)\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\b/i
    );
    if (schedRange) {
      const start = parseSpokenTime(schedRange[1]);
      const end = parseSpokenTime(schedRange[2]);
      if (start && end) {
        return [{ type: "setSchedule", enabled: true, start, end }];
      }
    }
    if (/\b(disable|turn\s+off|stop|remove|clear)\b.*\bschedule\b|\bschedule\s+off\b/.test(lower)) {
      return [{ type: "setSchedule", enabled: false }];
    }
    if (/\b(enable|turn\s+on|use)\b.*\bschedule\b|\bschedule\s+on\b/.test(lower)) {
      return [{ type: "setSchedule", enabled: true }];
    }

    // 5. Follow OS Theme
    if (/\b(follow|sync|match)\b.*\b(os|system|windows|mac|macos|appearance)\b/.test(lower)) {
      const off = /\b(stop|don'?t|disable|turn\s+off|no\s+longer)\b/.test(lower);
      return [{ type: "setPrefs", patch: { followSystemTheme: !off } }];
    }

    // 6. Shadow DOM piercing
    if (/\b(shadow\s*dom|web\s+components?)\b/.test(lower)) {
      const off = /\b(disable|turn\s+off|stop|remove)\b/.test(lower);
      return [{ type: "setPrefs", patch: { pierceShadowDom: !off } }];
    }

    // 7. Toolbar Badge
    if (/\bbadge\b/.test(lower)) {
      const off = /\b(hide|disable|turn\s+off|remove)\b/.test(lower);
      return [{ type: "setPrefs", patch: { showBadge: !off } }];
    }

    // 8. Pre-paint zero-flash CSS
    if (/\b(pre-?paint|zero[\s-]flash)\b/.test(lower)) {
      const off = /\b(disable|turn\s+off)\b/.test(lower);
      return [{ type: "setPrefs", patch: { prepaintCss: !off } }];
    }

    // 9. Global pause / resume
    if (/\b(pause|disable|turn\s+off)\s+(globally|everything|all\s+sites?|dark\s+mode\s+everywhere|extension)\b|^pause$/.test(lower)) {
      return [{ type: "setGlobalEnabled", enabled: false }];
    }
    if (/\b(resume|unpause|turn\s+back\s+on|enable\s+globally|re-?enable)\b|^resume$/.test(lower)) {
      return [{ type: "setGlobalEnabled", enabled: true }];
    }

    // 10. Global default mode (blocklist / allowlist)
    if (/\b(dark\s+everywhere|blocklist)\b/.test(lower)) {
      return [{ type: "setGlobalMode", mode: "blocklist" }];
    }
    if (/\b(selected\s+(sites?\s+)?only|allowlist)\b/.test(lower)) {
      return [{ type: "setGlobalMode", mode: "allowlist" }];
    }

    // 11. Visual element opt-outs (maps/canvas, images/photos/videos, svg/icons, custom selector)
    const targetHost = (context && context.host) || extractExplicitTarget(clause);

    if (/\b(clear|reset|remove)\b.*\b(element|canvas|map|image|photo|svg|icon|selector)\s*(fix|fixes|opt-?out|opt-?outs|overrides?)\b/.test(lower)) {
      const specific = [];
      if (/\b(canvas|maps?|charts?|whiteboards?)\b/.test(lower)) specific.push("canvas");
      if (/\b(images?|photos?|pictures?|videos?)\b/.test(lower)) specific.push("img", "picture", "video");
      if (/\b(svgs?|icons?|logos?)\b/.test(lower)) specific.push("svg");
      const explicitSel = extractExplicitSelector(clause);
      if (explicitSel) specific.push(explicitSel);
      return [
        {
          type: "removeElementOptOut",
          host: targetHost,
          selectors: specific.length > 0 ? specific : null
        }
      ];
    }

    const explicitSel = extractExplicitSelector(clause);
    if (explicitSel && /\b(light|keep|opt\s*out|exclude|fix|don'?t\s+(darken|invert)|preserve)\b/.test(lower)) {
      return [{ type: "addElementOptOut", host: targetHost, selectors: [explicitSel] }];
    }

    const elementSelectors = [];
    if (/\b(canvas|maps?|charts?|diagrams?|whiteboards?|webgl|excalidraw|figma\s+canvas)\b/.test(lower)) {
      elementSelectors.push("canvas");
    }
    if (/\b(images?|photos?|pictures?|videos?|thumbnails?)\b/.test(lower)) {
      elementSelectors.push("img", "picture", "video");
    }
    if (/\b(svgs?|icons?|logos?)\b/.test(lower)) {
      elementSelectors.push("svg");
    }
    if (
      elementSelectors.length > 0 &&
      /\b(fix|keep|light|opt\s*out|exclude|broken|inverted|weird|messed\s+up|don'?t\s+(darken|invert)|preserve)\b/.test(lower)
    ) {
      return [{ type: "addElementOptOut", host: targetHost, selectors: elementSelectors }];
    }

    // 12. Visual darkness / brightness / contrast / warmth filter controls
    if (/\b(reset|clear|default)\b.*\b(darkness|brightness|contrast|sepia|warmth|filters?|look|tweaks?)\b/.test(lower)) {
      return [{ type: "resetSiteFilter", host: targetHost }];
    }

    const filterActions = [];
    const exactBright = lower.match(/\bbrightness\s*(?:to|=|:)?\s*(\d{2,3})\s*%?/);
    if (exactBright) {
      filterActions.push({ type: "setSiteFilter", host: targetHost, patch: { brightness: Number(exactBright[1]) } });
    }
    const exactContrast = lower.match(/\bcontrast\s*(?:to|=|:)?\s*(\d{2,3})\s*%?/);
    if (exactContrast) {
      filterActions.push({ type: "setSiteFilter", host: targetHost, patch: { contrast: Number(exactContrast[1]) } });
    }
    const exactSepia = lower.match(/\b(?:sepia|warmth)\s*(?:to|=|:)?\s*(\d{1,2})\s*%?/);
    if (exactSepia) {
      filterActions.push({ type: "setSiteFilter", host: targetHost, patch: { sepia: Number(exactSepia[1]) } });
    }

    if (filterActions.length === 0) {
      const isSlight = /\b(slightly|a\s+little|a\s+bit|subtle|tiny\s+bit)\b/.test(lower);
      const isMuch = /\b(much|way|a\s+lot|significantly|heavily)\b/.test(lower);
      const step = isSlight ? 6 : isMuch ? 20 : 12;

      if (/\b(darker|dimmer|too\s+bright|lower\s+brightness|less\s+bright|dim\s+(this|it|the\s+page))\b/.test(lower)) {
        filterActions.push({ type: "adjustSiteFilter", host: targetHost, delta: { brightness: -step } });
      } else if (/\b(brighter|too\s+dark|too\s+dim|raise\s+brightness|more\s+bright|lighten\s+(this|it))\b/.test(lower)) {
        filterActions.push({ type: "adjustSiteFilter", host: targetHost, delta: { brightness: step } });
      }

      if (/\b(more\s+contrast|higher\s+contrast|boost\s+contrast|increase\s+contrast|washed\s+out|hard\s+to\s+read|text\s+is\s+faint)\b/.test(lower)) {
        filterActions.push({ type: "adjustSiteFilter", host: targetHost, delta: { contrast: isSlight ? 6 : 10 } });
      } else if (/\b(less\s+contrast|lower\s+contrast|softer|too\s+harsh)\b/.test(lower)) {
        filterActions.push({ type: "adjustSiteFilter", host: targetHost, delta: { contrast: isSlight ? -6 : -10 } });
      }

      if (/\b(warmer|night\s*shift|reduce\s+blue\s+light|add\s+sepia|sepia|amber\s+tint)\b/.test(lower)) {
        filterActions.push({ type: "adjustSiteFilter", host: targetHost, delta: { sepia: isSlight ? 8 : 15 } });
      } else if (/\b(cooler|less\s+warm|remove\s+sepia|no\s+sepia)\b/.test(lower)) {
        filterActions.push({ type: "setSiteFilter", host: targetHost, patch: { sepia: 0 } });
      }
    }

    if (filterActions.length > 0) {
      return filterActions;
    }

    // 13. Per-site / Scoped Rule Changes (Force / Light / Dark / Auto)
    const ruleTarget = resolveTargetKey(clause, context);

    if (/\b(force(\s+dark)?|bypass(\s+opt-?out)?|override\s+(light|opt-?out)|still\s+white)\b/.test(lower)) {
      return [{ type: "setRule", target: ruleTarget, rule: "force" }];
    }
    if (
      /\b(make\s+.*\blight\b|keep\s+.*\blight\b|original\s+light|original\s+colors?|opt\s*out|exclude|whitelist|turn\s+off\s+(dark\s+mode\s+)?(here|on\s+this|for\s+this)|disable\s+(dark\s+mode\s+)?(here|on\s+this|for\s+this))\b|^light$/.test(
        lower
      )
    ) {
      return [{ type: "setRule", target: ruleTarget, rule: "light" }];
    }
    if (
      /\b(reset\s+(this\s+)?(site|page|rule|domain)|back\s+to\s+auto|use\s+auto|set\s+.*\bauto\b)\b|^auto$/.test(
        lower
      )
    ) {
      return [{ type: "setRule", target: ruleTarget, rule: "auto" }];
    }
    if (
      /\b(darken|turn\s+on\s+(dark\s+mode\s+)?(here|on\s+this|for\s+this)|enable\s+(dark\s+mode\s+)?(here|on\s+this|for\s+this)|make\s+.*\bdark\b|native\s+dark)\b|^dark$/.test(
        lower
      )
    ) {
      return [{ type: "setRule", target: ruleTarget, rule: "dark" }];
    }

    return [];
  }

  function parseNaturalCommand(text, context) {
    const clauses = splitClauses(text);
    const actions = [];
    const unmatchedClauses = [];

    for (const clause of clauses) {
      const parsed = parseSingleClause(clause, context);
      if (parsed.length > 0) {
        actions.push(...parsed);
      } else {
        unmatchedClauses.push(clause);
      }
    }

    return {
      actions,
      matched: actions.length > 0 && unmatchedClauses.length === 0,
      partial: actions.length > 0 && unmatchedClauses.length > 0,
      unmatchedClauses
    };
  }

  /**
   * Sanitizes and validates an action array (including actions returned by an external AI model)
   * against a strict allowlist before applying to Chrome extension state.
   */
  function validateExternalActions(rawActions, fallbackHost) {
    if (!Array.isArray(rawActions)) return [];
    const valid = [];

    for (const act of rawActions) {
      if (!act || typeof act !== "object" || typeof act.type !== "string") continue;

      switch (act.type) {
        case "setRule": {
          const target = act.target || fallbackHost;
          const rule = act.rule;
          if (target && ["auto", "dark", "force", "light"].includes(rule)) {
            valid.push({ type: "setRule", target: String(target), rule });
          }
          break;
        }
        case "setGlobalEnabled":
          if (typeof act.enabled === "boolean") {
            valid.push({ type: "setGlobalEnabled", enabled: act.enabled });
          }
          break;
        case "setGlobalMode":
          if (act.mode === "blocklist" || act.mode === "allowlist") {
            valid.push({ type: "setGlobalMode", mode: act.mode });
          }
          break;
        case "setSchedule": {
          const out = { type: "setSchedule" };
          if (typeof act.enabled === "boolean") out.enabled = act.enabled;
          if (typeof act.start === "string") out.start = NDS.normalizeTimeString(act.start, null);
          if (typeof act.end === "string") out.end = NDS.normalizeTimeString(act.end, null);
          valid.push(out);
          break;
        }
        case "setPrefs": {
          if (act.patch && typeof act.patch === "object") {
            const patch = {};
            for (const k of ["followSystemTheme", "showBadge", "pierceShadowDom", "prepaintCss"]) {
              if (typeof act.patch[k] === "boolean") patch[k] = act.patch[k];
            }
            if (Object.keys(patch).length > 0) valid.push({ type: "setPrefs", patch });
          }
          break;
        }
        case "addElementOptOut": {
          const host = act.host || fallbackHost;
          const sels = (Array.isArray(act.selectors) ? act.selectors : [act.selectors])
            .map((s) => NDS.sanitizeCssSelector(s))
            .filter(Boolean);
          if (host && sels.length > 0) {
            valid.push({ type: "addElementOptOut", host: String(host), selectors: sels });
          }
          break;
        }
        case "removeElementOptOut": {
          const host = act.host || fallbackHost;
          const sels = act.selectors
            ? (Array.isArray(act.selectors) ? act.selectors : [act.selectors])
                .map((s) => NDS.sanitizeCssSelector(s))
                .filter(Boolean)
            : null;
          if (host) valid.push({ type: "removeElementOptOut", host: String(host), selectors: sels });
          break;
        }
        case "setSiteFilter": {
          const host = act.host || fallbackHost;
          if (host && act.patch && typeof act.patch === "object") {
            valid.push({ type: "setSiteFilter", host: String(host), patch: act.patch });
          }
          break;
        }
        case "adjustSiteFilter": {
          const host = act.host || fallbackHost;
          if (host && act.delta && typeof act.delta === "object") {
            valid.push({ type: "adjustSiteFilter", host: String(host), delta: act.delta });
          }
          break;
        }
        case "resetSiteFilter": {
          const host = act.host || fallbackHost;
          if (host) valid.push({ type: "resetSiteFilter", host: String(host) });
          break;
        }
        case "undo":
        case "diagnose":
        case "help":
          valid.push({ type: act.type });
          break;
        default:
          break;
      }
    }

    return valid;
  }

  function applyAssistantActions(state, actions, context) {
    let config = NDS.sanitizeConfig(state.config);
    let prefs = NDS.sanitizePrefs(state.prefs);
    let scoped = NDS.sanitizeScoped(state.scoped);
    const summaries = [];
    let changed = false;
    let specialAction = null;
    const fallbackHost = (context && context.host) || null;

    const cleanActions = validateExternalActions(actions, fallbackHost);

    for (const act of cleanActions) {
      if (act.type === "undo" || act.type === "diagnose" || act.type === "help") {
        specialAction = act.type;
        continue;
      }

      if (act.type === "setGlobalEnabled") {
        config = { ...config, enabled: act.enabled };
        changed = true;
        summaries.push(act.enabled ? "Resumed Native Dark Selector globally." : "Paused Native Dark Selector globally.");
      } else if (act.type === "setGlobalMode") {
        config = { ...config, mode: act.mode };
        changed = true;
        summaries.push(
          act.mode === "blocklist"
            ? "Switched global mode to Dark Everywhere (blocklist)."
            : "Switched global mode to Selected Only (allowlist)."
        );
      } else if (act.type === "setSchedule") {
        const nextSched = NDS.sanitizeSchedule({
          ...prefs.schedule,
          ...(typeof act.enabled === "boolean" ? { enabled: act.enabled } : {}),
          ...(act.start ? { start: act.start } : {}),
          ...(act.end ? { end: act.end } : {})
        });
        prefs = { ...prefs, schedule: nextSched };
        changed = true;
        summaries.push(
          nextSched.enabled
            ? `Enabled schedule (${nextSched.start} – ${nextSched.end}).`
            : "Disabled dark-mode schedule."
        );
      } else if (act.type === "setPrefs") {
        prefs = NDS.sanitizePrefs({ ...prefs, ...act.patch });
        changed = true;
        for (const [k, v] of Object.entries(act.patch)) {
          if (k === "followSystemTheme") summaries.push(v ? "Enabled Follow OS Theme." : "Disabled Follow OS Theme.");
          if (k === "pierceShadowDom") summaries.push(v ? "Enabled Shadow DOM piercing." : "Disabled Shadow DOM piercing.");
          if (k === "showBadge") summaries.push(v ? "Enabled toolbar badge text." : "Hidden toolbar badge text.");
          if (k === "prepaintCss") summaries.push(v ? "Enabled zero-flash pre-paint CSS." : "Disabled pre-paint CSS.");
        }
      } else if (act.type === "setRule") {
        const res = NDS.setAnyRule(config, scoped, act.target, act.rule);
        config = res.config;
        scoped = res.scoped;
        changed = true;
        const label =
          act.rule === "auto"
            ? `Reset ${act.target} to Auto.`
            : `Set ${act.target} to ${act.rule.toUpperCase()}.`;
        summaries.push(label);
      } else if (act.type === "addElementOptOut") {
        scoped = NDS.addElementOptOut(scoped, act.host, act.selectors);
        changed = true;
        summaries.push(`Kept ${act.selectors.join(", ")} light on ${act.host}.`);
      } else if (act.type === "removeElementOptOut") {
        scoped = NDS.removeElementOptOut(scoped, act.host, act.selectors);
        changed = true;
        summaries.push(
          act.selectors
            ? `Removed ${act.selectors.join(", ")} opt-out on ${act.host}.`
            : `Cleared all element fixes on ${act.host}.`
        );
      } else if (act.type === "setSiteFilter") {
        scoped = NDS.setSiteFilter(scoped, act.host, act.patch);
        changed = true;
        const applied = NDS.resolveSiteFilter(act.host, scoped) || NDS.DEFAULT_FILTER;
        summaries.push(
          `Updated ${act.host} filter: brightness ${applied.brightness}%, contrast ${applied.contrast}%, warmth ${applied.sepia}%.`
        );
      } else if (act.type === "adjustSiteFilter") {
        const cur = NDS.resolveSiteFilter(act.host, scoped) || { ...NDS.DEFAULT_FILTER };
        const patch = {
          brightness: cur.brightness + (Number(act.delta.brightness) || 0),
          contrast: cur.contrast + (Number(act.delta.contrast) || 0),
          sepia: cur.sepia + (Number(act.delta.sepia) || 0)
        };
        scoped = NDS.setSiteFilter(scoped, act.host, patch);
        changed = true;
        const applied = NDS.resolveSiteFilter(act.host, scoped) || NDS.DEFAULT_FILTER;
        summaries.push(
          `Adjusted ${act.host}: brightness ${applied.brightness}%, contrast ${applied.contrast}%, warmth ${applied.sepia}%.`
        );
      } else if (act.type === "resetSiteFilter") {
        scoped = NDS.setSiteFilter(scoped, act.host, null);
        changed = true;
        summaries.push(`Reset visual filter on ${act.host} back to zero-overhead defaults.`);
      }
    }

    return { config, prefs, scoped, changed, summaries, specialAction };
  }

  function buildDiagnosisReport(state, context) {
    const ctx = context || {};
    if (!ctx.host) {
      return "This is a protected browser page (chrome:// or extension store), where Chrome blocks all extensions.";
    }

    const resolved = NDS.resolveEffectiveAction(state.config, ctx.url || ctx.host, {
      prefs: state.prefs,
      scoped: state.scoped,
      systemPrefersDark:
        ctx.pageInfo && typeof ctx.pageInfo.systemPrefersDark === "boolean"
          ? ctx.pageInfo.systemPrefersDark
          : null
    });

    const lines = [];
    lines.push(`Site: ${ctx.host} — status: ${resolved.action}${resolved.matchedHost ? ` (rule: ${resolved.matchedHost})` : ""}.`);

    if (resolved.pausedReason === "global") {
      lines.push("Master switch is paused globally. Say 'resume' to turn it back on.");
    } else if (resolved.pausedReason === "schedule") {
      lines.push(`Paused outside scheduled dark hours (${state.prefs.schedule.start}–${state.prefs.schedule.end}). Say 'turn off schedule' to override.`);
    } else if (resolved.pausedReason === "system-light") {
      lines.push("Follow OS Theme is enabled and your OS is currently in Light Mode. Say 'stop following system theme' to darken now.");
    } else if (ctx.pageInfo && ctx.pageInfo.autoDarkFlagDetected === false) {
      lines.push("Chrome's built-in flag chrome://flags/#enable-force-dark appears DISABLED on this machine. Enable it and relaunch Chrome.");
    } else if (ctx.pageInfo && ctx.pageInfo.siteOptedOutMeta && resolved.action === "native-dark") {
      lines.push("This page explicitly opts out with <meta name='color-scheme' content='only light'>. Say 'force dark' to bypass it.");
    } else if (ctx.pageInfo && ctx.pageInfo.nativeDarkDeclared) {
      lines.push("This site natively declares dark mode (color-scheme: dark), so Blink leaves its native dark styling intact.");
    }

    if (ctx.pageInfo && ctx.pageInfo.domHints && ctx.pageInfo.domHints.counts) {
      const c = ctx.pageInfo.domHints.counts;
      if (c.canvas > 0) lines.push(`Detected ${c.canvas} <canvas> element(s) — say 'keep canvas light' if maps/charts look inverted.`);
      if (c.openShadowRoots > 0 && !state.prefs.pierceShadowDom) {
        lines.push(`Detected ${c.openShadowRoots} open Shadow DOM root(s) — say 'enable shadow dom' if components stay unstyled.`);
      }
    }

    return lines.join(" ");
  }

  const api = {
    parseSpokenTime,
    parseNaturalCommand,
    validateExternalActions,
    applyAssistantActions,
    buildDiagnosisReport
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  root.NDSAssistant = api;
})(typeof globalThis !== "undefined" ? globalThis : self);
