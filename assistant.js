/* Native Dark Selector — Voice & Natural Language Dark Assistant Side Panel controller.
 * Features instant offline NLU + Web Speech API voice input + optional BYOK Gemini/OpenAI/Ollama fallback,
 * Chrome Side Panel mic-permission onboarding, live active-tab tracking, and full Undo stack.
 */
(function () {
  "use strict";

  const NDS = globalThis.NDS;
  const NLU = globalThis.NDSAssistant;
  const ASSISTANT_LOCAL_KEY = "nds_assistant_local_v1";

  const activeContextEl = document.getElementById("activeContext");
  const undoBtn = document.getElementById("undoBtn");
  const settingsBtn = document.getElementById("settingsBtn");
  const micBanner = document.getElementById("micBanner");
  const micBannerText = document.getElementById("micBannerText");
  const grantMicBtn = document.getElementById("grantMicBtn");
  const settingsDrawer = document.getElementById("settingsDrawer");
  const speakRepliesToggle = document.getElementById("speakRepliesToggle");
  const providerSelect = document.getElementById("providerSelect");
  const aiFields = document.getElementById("aiFields");
  const endpointField = document.getElementById("endpointField");
  const endpointInput = document.getElementById("endpointInput");
  const modelInput = document.getElementById("modelInput");
  const apiKeyInput = document.getElementById("apiKeyInput");
  const saveSettingsBtn = document.getElementById("saveSettingsBtn");
  const messagesEl = document.getElementById("messages");
  const quickChips = document.getElementById("quickChips");
  const composerForm = document.getElementById("composerForm");
  const micBtn = document.getElementById("micBtn");
  const chatInput = document.getElementById("chatInput");

  let activeTab = null;
  let tabContext = { host: null, url: "", port: "", path: "", firstPathSegment: "", parentDomain: null, pageInfo: null };
  let state = {
    config: NDS.sanitizeConfig(null),
    prefs: NDS.sanitizePrefs(null),
    scoped: NDS.sanitizeScoped(null)
  };
  let assistantPrefs = {
    provider: "local", // "local" | "gemini" | "openai"
    apiKey: "",
    endpoint: "http://localhost:11434/v1/chat/completions",
    model: "gemini-2.5-flash",
    speakReplies: false
  };
  const undoStack = [];
  let recognition = null;
  let isListening = false;

  function appendMessage(role, text, badges, isError) {
    const div = document.createElement("div");
    div.className = `msg ${role}${isError ? " error" : ""}`;
    div.textContent = text;

    if (Array.isArray(badges) && badges.length > 0) {
      const meta = document.createElement("div");
      meta.className = "msg-meta";
      for (const b of badges) {
        const span = document.createElement("span");
        span.className = "action-badge";
        span.textContent = b;
        meta.appendChild(span);
      }
      div.appendChild(meta);
    }

    messagesEl.appendChild(div);
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function speakText(text) {
    if (!assistantPrefs.speakReplies || typeof window.speechSynthesis === "undefined") return;
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text);
      utter.rate = 1.08;
      window.speechSynthesis.speak(utter);
    } catch (_) {}
  }

  async function loadAssistantPrefs() {
    try {
      const res = await chrome.storage.local.get(ASSISTANT_LOCAL_KEY);
      if (res && res[ASSISTANT_LOCAL_KEY]) {
        assistantPrefs = { ...assistantPrefs, ...res[ASSISTANT_LOCAL_KEY] };
      }
    } catch (_) {}
    renderSettingsDrawer();
  }

  async function saveAssistantPrefs() {
    assistantPrefs = {
      provider: providerSelect.value,
      apiKey: apiKeyInput.value.trim(),
      endpoint: endpointInput.value.trim() || "http://localhost:11434/v1/chat/completions",
      model: modelInput.value.trim() || (providerSelect.value === "gemini" ? "gemini-2.5-flash" : "llama3.2"),
      speakReplies: speakRepliesToggle.checked
    };
    await chrome.storage.local.set({ [ASSISTANT_LOCAL_KEY]: assistantPrefs });
    settingsDrawer.hidden = true;
    settingsBtn.setAttribute("aria-expanded", "false");
    appendMessage(
      "assistant",
      `Saved settings (${assistantPrefs.provider === "local" ? "Built-in Offline NLU" : assistantPrefs.provider.toUpperCase()}).`
    );
  }

  function renderSettingsDrawer() {
    speakRepliesToggle.checked = Boolean(assistantPrefs.speakReplies);
    providerSelect.value = assistantPrefs.provider || "local";
    endpointInput.value = assistantPrefs.endpoint || "http://localhost:11434/v1/chat/completions";
    modelInput.value =
      assistantPrefs.model || (providerSelect.value === "gemini" ? "gemini-2.5-flash" : "llama3.2");
    apiKeyInput.value = assistantPrefs.apiKey || "";

    const isExternal = providerSelect.value !== "local";
    aiFields.hidden = !isExternal;
    endpointField.hidden = providerSelect.value !== "openai";
    modelInput.placeholder = providerSelect.value === "gemini" ? "gemini-2.5-flash" : "llama3.2 or gpt-4o-mini";
  }

  async function refreshActiveTabContext() {
    const [tabs, synced] = await Promise.all([
      chrome.tabs.query({ active: true, currentWindow: true }),
      NDS.loadSyncedState()
    ]);
    state = { config: synced.config, prefs: synced.prefs, scoped: synced.scoped };
    activeTab = tabs[0] || null;

    const url = activeTab ? activeTab.url || "" : "";
    const ctx = NDS.parseUrlContext(url);
    let pageInfo = null;

    if (activeTab && typeof activeTab.id === "number" && !ctx.isProtected && ctx.host) {
      try {
        const resp = await chrome.tabs.sendMessage(activeTab.id, {
          type: "INSPECT_PAGE",
          includeDomHints: true
        });
        if (resp && resp.ok) pageInfo = resp;
      } catch (_) {}
    }

    tabContext = {
      host: ctx.isProtected ? null : ctx.host,
      url,
      port: ctx.port,
      path: ctx.path,
      firstPathSegment: ctx.firstPathSegment,
      parentDomain: ctx.host ? NDS.getParentDomain(ctx.host) : null,
      pageInfo
    };

    if (!tabContext.host) {
      activeContextEl.textContent = "Protected browser page";
    } else {
      const resolved = NDS.resolveEffectiveAction(state.config, url, {
        prefs: state.prefs,
        scoped: state.scoped,
        systemPrefersDark:
          pageInfo && typeof pageInfo.systemPrefersDark === "boolean" ? pageInfo.systemPrefersDark : null
      });
      const filterStr =
        resolved.siteFilter && !NDS.isDefaultFilter(resolved.siteFilter)
          ? ` · B${resolved.siteFilter.brightness}% C${resolved.siteFilter.contrast}%`
          : "";
      activeContextEl.textContent = `${ctx.hostPort}${ctx.firstPathSegment} · ${resolved.action}${filterStr}`;
    }

    undoBtn.disabled = undoStack.length === 0;
  }

  function pushUndoSnapshot() {
    undoStack.push({
      config: JSON.parse(JSON.stringify(state.config)),
      prefs: JSON.parse(JSON.stringify(state.prefs)),
      scoped: JSON.parse(JSON.stringify(state.scoped))
    });
    if (undoStack.length > 20) undoStack.shift();
    undoBtn.disabled = false;
  }

  async function performUndo() {
    if (undoStack.length === 0) {
      appendMessage("assistant", "Nothing to undo yet.");
      return;
    }
    const prev = undoStack.pop();
    undoBtn.disabled = undoStack.length === 0;
    await NDS.saveSyncedState(prev.config, prev.prefs, prev.scoped);
    await refreshActiveTabContext();
    const msg = "Reverted the last change.";
    appendMessage("assistant", msg);
    speakText(msg);
  }

  async function callExternalAi(userText) {
    const systemPrompt =
      "You control the Native Dark Selector Chrome extension. " +
      "Return ONLY valid JSON of the form {\"reply\": string, \"actions\": Array<Action>}. " +
      "Allowed action types:\n" +
      "- {\"type\":\"setRule\",\"target\":string,\"rule\":\"auto\"|\"dark\"|\"force\"|\"light\"}\n" +
      "- {\"type\":\"adjustSiteFilter\",\"host\":string,\"delta\":{\"brightness\"?:number,\"contrast\"?:number,\"sepia\"?:number}}\n" +
      "- {\"type\":\"setSiteFilter\",\"host\":string,\"patch\":{\"brightness\"?:number,\"contrast\"?:number,\"sepia\"?:number}}\n" +
      "- {\"type\":\"resetSiteFilter\",\"host\":string}\n" +
      "- {\"type\":\"addElementOptOut\",\"host\":string,\"selectors\":string[]}\n" +
      "- {\"type\":\"removeElementOptOut\",\"host\":string,\"selectors\":string[]|null}\n" +
      "- {\"type\":\"setSchedule\",\"enabled\":boolean,\"start\"?:\"HH:MM\",\"end\"?:\"HH:MM\"}\n" +
      "- {\"type\":\"setPrefs\",\"patch\":{\"followSystemTheme\"?:boolean,\"pierceShadowDom\"?:boolean,\"showBadge\"?:boolean}}\n" +
      "- {\"type\":\"setGlobalEnabled\",\"enabled\":boolean}\n" +
      "- {\"type\":\"setGlobalMode\",\"mode\":\"blocklist\"|\"allowlist\"}\n" +
      "Keep replies concise (1-2 sentences). Only use selectors visible in domHints or standard tags like canvas, svg, img, video.";

    const safeContext = {
      host: tabContext.host,
      port: tabContext.port,
      pathPrefix: tabContext.firstPathSegment,
      parentDomain: tabContext.parentDomain,
      currentMode: state.config.mode,
      globalEnabled: state.config.enabled,
      currentSiteFilter: tabContext.host ? NDS.resolveSiteFilter(tabContext.host, state.scoped) : null,
      currentElementOptOuts: tabContext.host ? NDS.resolveElementOptOuts(tabContext.host, state.scoped) : [],
      pageDiagnostics: tabContext.pageInfo
        ? {
            action: tabContext.pageInfo.action,
            nativeDarkDeclared: tabContext.pageInfo.nativeDarkDeclared,
            siteOptedOutMeta: tabContext.pageInfo.siteOptedOutMeta,
            autoDarkFlagDetected: tabContext.pageInfo.autoDarkFlagDetected,
            domHints: tabContext.pageInfo.domHints
          }
        : null
    };

    const userPayload = `Active page context: ${JSON.stringify(safeContext)}\nUser request: ${userText}`;

    if (assistantPrefs.provider === "gemini") {
      if (!assistantPrefs.apiKey) {
        throw new Error("Add your Gemini API key in AI / Voice settings first.");
      }
      const model = encodeURIComponent(assistantPrefs.model || "gemini-2.5-flash");
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(assistantPrefs.apiKey)}`;
      const resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: "user", parts: [{ text: userPayload }] }],
          generationConfig: { responseMimeType: "application/json", temperature: 0.2 }
        })
      });
      if (!resp.ok) throw new Error(`Gemini API returned HTTP ${resp.status}`);
      const data = await resp.json();
      const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
      return JSON.parse(rawText);
    }

    if (assistantPrefs.provider === "openai") {
      const headers = { "Content-Type": "application/json" };
      if (assistantPrefs.apiKey) headers.Authorization = `Bearer ${assistantPrefs.apiKey}`;
      const resp = await fetch(assistantPrefs.endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: assistantPrefs.model || "llama3.2",
          temperature: 0.2,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPayload }
          ]
        })
      });
      if (!resp.ok) throw new Error(`AI endpoint returned HTTP ${resp.status}`);
      const data = await resp.json();
      const rawText = (data?.choices?.[0]?.message?.content || "").trim();
      const jsonMatch = rawText.match(/\{[\s\S]*\}/);
      return JSON.parse(jsonMatch ? jsonMatch[0] : rawText);
    }

    return null;
  }

  async function handleUserMessage(rawText) {
    const text = (rawText || "").trim();
    if (!text) return;

    appendMessage("user", text);
    await refreshActiveTabContext();

    const parsed = NLU.parseNaturalCommand(text, tabContext);

    // If built-in offline NLU fully understands the request, execute immediately with zero latency
    if (parsed.matched || (parsed.actions.length > 0 && assistantPrefs.provider === "local")) {
      const result = NLU.applyAssistantActions(state, parsed.actions, tabContext);

      if (result.specialAction === "undo") {
        await performUndo();
        return;
      }
      if (result.specialAction === "help") {
        const helpMsg =
          "Try saying or typing: 'make it slightly darker', 'boost contrast', 'warmer', " +
          "'keep canvas light', 'keep .sidebar light', 'force dark', 'make docs.google.com/spreadsheets light', " +
          "'schedule 7pm to 7am', 'follow OS theme', 'enable shadow DOM', 'why is this white?', or 'undo'.";
        appendMessage("assistant", helpMsg);
        speakText("You can ask me to adjust darkness, fix maps or images, force dark mode, schedule hours, or diagnose a page.");
        return;
      }
      if (result.specialAction === "diagnose") {
        const report = NLU.buildDiagnosisReport(state, tabContext);
        appendMessage("assistant", report);
        speakText(report);
        return;
      }

      if (result.changed) {
        pushUndoSnapshot();
        try {
          await NDS.saveSyncedState(result.config, result.prefs, result.scoped);
          await refreshActiveTabContext();
          const reply = result.summaries.join(" ");
          appendMessage("assistant", reply, result.summaries);
          speakText(reply);
        } catch (err) {
          undoStack.pop();
          undoBtn.disabled = undoStack.length === 0;
          appendMessage("assistant", err.message || "Failed to save changes.", null, true);
        }
        return;
      }
    }

    // Fallback to optional BYOK AI provider (Gemini / OpenAI / Local Ollama) if configured
    if (assistantPrefs.provider !== "local") {
      try {
        appendMessage("assistant", `Thinking via ${assistantPrefs.provider}…`);
        const thinkingEl = messagesEl.lastElementChild;
        const aiResp = await callExternalAi(text);
        if (thinkingEl) thinkingEl.remove();

        const actions = NLU.validateExternalActions(aiResp && aiResp.actions, tabContext.host);
        if (actions.length > 0) {
          const result = NLU.applyAssistantActions(state, actions, tabContext);
          if (result.changed) {
            pushUndoSnapshot();
            await NDS.saveSyncedState(result.config, result.prefs, result.scoped);
            await refreshActiveTabContext();
          }
          const reply = (aiResp && aiResp.reply) || result.summaries.join(" ") || "Done.";
          appendMessage("assistant", reply, result.summaries);
          speakText(reply);
        } else {
          const reply = (aiResp && aiResp.reply) || "No changes were needed.";
          appendMessage("assistant", reply);
          speakText(reply);
        }
        return;
      } catch (err) {
        appendMessage(
          "assistant",
          `AI request failed: ${err && err.message ? err.message : "unknown error"}.`,
          null,
          true
        );
        return;
      }
    }

    appendMessage(
      "assistant",
      "I didn't recognize that exact command in offline mode. Type 'help' for examples, or connect Gemini / local Ollama in 'AI / Voice' for open-ended troubleshooting."
    );
  }

  // --- Voice Input (Web Speech API) + One-Time Mic Permission Tab Helper ---

  function setListeningUi(active) {
    isListening = active;
    micBtn.classList.toggle("listening", active);
    micBtn.title = active ? "Listening… click to stop" : "Speak a command (Web Speech API)";
  }

  function startVoiceInput() {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      appendMessage("assistant", "Web Speech recognition is not available in this browser build.", null, true);
      return;
    }

    if (isListening && recognition) {
      recognition.stop();
      setListeningUi(false);
      return;
    }

    recognition = new SpeechRec();
    recognition.lang = navigator.language || "en-US";
    recognition.interimResults = true;
    recognition.continuous = false;
    recognition.maxAlternatives = 1;

    let finalTranscript = "";

    recognition.onstart = () => {
      micBanner.hidden = true;
      setListeningUi(true);
      chatInput.placeholder = "Listening… speak your dark-mode fix";
    };

    recognition.onresult = (event) => {
      let interim = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const chunk = event.results[i][0].transcript;
        if (event.results[i].isFinal) finalTranscript += chunk;
        else interim += chunk;
      }
      chatInput.value = (finalTranscript + interim).trim();
    };

    recognition.onerror = (event) => {
      setListeningUi(false);
      chatInput.placeholder = "Say or type e.g. 'make it 10% darker and keep maps light'";
      if (event.error === "not-allowed" || event.error === "service-not-allowed") {
        micBannerText.textContent = "Chrome blocked mic prompt inside the Side Panel. Grant once in a tab:";
        micBanner.hidden = false;
      } else if (event.error !== "no-speech" && event.error !== "aborted") {
        appendMessage("assistant", `Voice input error: ${event.error}`, null, true);
      }
    };

    recognition.onend = () => {
      setListeningUi(false);
      chatInput.placeholder = "Say or type e.g. 'make it 10% darker and keep maps light'";
      const spoken = (finalTranscript || chatInput.value).trim();
      if (spoken) {
        chatInput.value = "";
        handleUserMessage(spoken);
      }
    };

    try {
      recognition.start();
    } catch (_) {
      setListeningUi(false);
    }
  }

  async function runMicPermissionOnboardingIfRequested() {
    const params = new URLSearchParams(location.search);
    if (params.get("grantMic") !== "1") return;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((t) => t.stop());
      appendMessage(
        "assistant",
        "Microphone permission granted! You can now use the Mic button inside the Dark Assistant Side Panel (or right here)."
      );
      micBanner.hidden = true;
    } catch (err) {
      appendMessage(
        "assistant",
        `Microphone permission was denied (${err && err.name ? err.name : "blocked"}). Allow microphone access in Chrome site settings for this extension.`,
        null,
        true
      );
    }
  }

  // --- Event Wiring ---

  composerForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const val = chatInput.value;
    chatInput.value = "";
    handleUserMessage(val);
  });

  micBtn.addEventListener("click", startVoiceInput);

  grantMicBtn.addEventListener("click", () => {
    chrome.tabs.create({ url: chrome.runtime.getURL("assistant.html?grantMic=1") });
  });

  undoBtn.addEventListener("click", performUndo);

  settingsBtn.addEventListener("click", () => {
    const opening = settingsDrawer.hidden;
    settingsDrawer.hidden = !opening;
    settingsBtn.setAttribute("aria-expanded", String(opening));
    if (opening) renderSettingsDrawer();
  });

  providerSelect.addEventListener("change", () => {
    const isExternal = providerSelect.value !== "local";
    aiFields.hidden = !isExternal;
    endpointField.hidden = providerSelect.value !== "openai";
    if (providerSelect.value === "gemini" && (!modelInput.value || modelInput.value === "llama3.2")) {
      modelInput.value = "gemini-2.5-flash";
    } else if (providerSelect.value === "openai" && (!modelInput.value || modelInput.value === "gemini-2.5-flash")) {
      modelInput.value = "llama3.2";
    }
  });

  saveSettingsBtn.addEventListener("click", saveAssistantPrefs);

  quickChips.addEventListener("click", (e) => {
    const btn = e.target.closest(".prompt-chip");
    if (!btn) return;
    handleUserMessage(btn.dataset.prompt || "");
  });

  chrome.tabs.onActivated.addListener(refreshActiveTabContext);
  chrome.tabs.onUpdated.addListener((tabId, info) => {
    if (activeTab && tabId === activeTab.id && (info.status === "complete" || info.url)) {
      refreshActiveTabContext();
    }
  });
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === "sync" && NDS.isSyncChangeRelevant(changes)) {
      refreshActiveTabContext();
    }
  });

  // Boot
  (async () => {
    await Promise.all([loadAssistantPrefs(), refreshActiveTabContext()]);
    appendMessage(
      "assistant",
      "Ready! Speak or type how you want this page to look — e.g. 'make it slightly darker', 'keep maps light', 'force dark', 'schedule 7pm to 7am', or 'why is this white?'."
    );
    await runMicPermissionOnboardingIfRequested();
  })();
})();
