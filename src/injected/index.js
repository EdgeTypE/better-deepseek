/**
 * Injected script — runs in MAIN world to intercept network requests.
 *
 * This script patches window.fetch and XMLHttpRequest to inject the system prompt,
 * skills, and memory context into DeepSeek's chat completion API calls.
 *
 * It communicates with the content script via CustomEvents on window.
 */

import { normalizeConfig, normalizeDeepResearch } from "./config.js";
import { patchFetch } from "./fetch-patch.js";
import { patchXmlHttpRequest } from "./xhr-patch.js";
import {
  buildDeepSeekApiHeaders,
  captureClientHeader,
  normalizeBearerToken,
} from "./client-headers.js";
import { createNativeXhrRequester } from "./native-xhr.js";
import {
  installInputTracker,
  patchSendBeacon,
  patchTelemetryStringify,
  prepareMutatedPromptPreview,
} from "./telemetry-sync.js";

(function () {
  "use strict";

  const EVENTS = {
    configUpdate: "bds:config-update",
    deepResearchConfigUpdate: "bds:deep-research-config-update",
    requestConfig: "bds:request-config",
    networkState: "bds:network-state",
    markVoiceMessage: "bds:mark-voice-message",
    injectionStateSync: "bds:injection-state-sync",
    injectionStateUpdate: "bds:injection-state-update",
    quoteContext: "bds:quote-context",
    quoteContextConsumed: "bds:quote-context-consumed",
    sessionData: "bds:session-data",
    // Must match BRIDGE_EVENTS.configSyncStage in lib/constants.js. This list is
    // a duplicate of that map, so a name added on one side only fails silently:
    // the listener below registers on `undefined` and never fires.
    configSyncStage: "bds:config-sync-stage",
    // Content script asks for the pre-send paste replay (see auto.js).
    preSendPaste: "bds:pre-send-paste",
  };

  const SESSION_FETCH_URL = "/api/v0/chat_session/fetch_page";
  const HISTORY_MSGS_URL = "/api/v0/chat/history_messages";
  const TTS_TICKET_URL = "/api/v0/auth/ticket";

  const CHAT_COMPLETION_PATH = "/api/v0/chat/completion";
  // The composer converts pasted text above ~2000 chars into a file
  // attachment, so the replayed paste stays well below that limit.
  const MAX_REPLAY_PASTE_CHARS = 400;

  const injectionStore = {
    chats: [],
    chars: {},
    entries: {},
  };

  function emitInjectionStateUpdate() {
    window.dispatchEvent(
      new CustomEvent(EVENTS.injectionStateUpdate, {
        detail: JSON.stringify(injectionStore),
      })
    );
  }

  function hydrateInjectionStore(incoming) {
    if (!incoming || typeof incoming !== "object") return;
    if (Array.isArray(incoming.chats)) {
      const merged = [...incoming.chats];
      for (const id of injectionStore.chats) {
        if (!merged.includes(id)) merged.push(id);
      }
      injectionStore.chats = merged.slice(-50);
    }
    if (incoming.chars && typeof incoming.chars === "object") {
      const mergedChars = { ...incoming.chars, ...injectionStore.chars };
      const keys = Object.keys(mergedChars);
      while (keys.length > 50) {
        delete mergedChars[keys.shift()];
      }
      injectionStore.chars = mergedChars;
    }
    if (incoming.entries && typeof incoming.entries === "object") {
      const mergedEntries = { ...incoming.entries };
      for (const [convId, list] of Object.entries(injectionStore.entries)) {
        const existing = Array.isArray(mergedEntries[convId]) ? mergedEntries[convId] : [];
        const combined = [...existing];
        if (Array.isArray(list)) {
          for (const entryId of list) {
            if (!combined.includes(entryId)) combined.push(entryId);
          }
        }
        mergedEntries[convId] = combined;
      }
      const keys = Object.keys(mergedEntries);
      while (keys.length > 50) {
        delete mergedEntries[keys.shift()];
      }
      injectionStore.entries = mergedEntries;
    }
  }

  function getInjectedChats() {
    return injectionStore.chats;
  }
  function addInjectedChat(id) {
    if (!injectionStore.chats.includes(id)) {
      injectionStore.chats.push(id);
      if (injectionStore.chats.length > 50) injectionStore.chats.shift();
      emitInjectionStateUpdate();
    }
  }
  function getInjectedCharacters() {
    return injectionStore.chars;
  }
  function setInjectedCharacter(id, name) {
    injectionStore.chars[id] = name;
    const keys = Object.keys(injectionStore.chars);
    if (keys.length > 50) delete injectionStore.chars[keys[0]];
    emitInjectionStateUpdate();
  }

  function getInjectedEntries(convId) {
    return injectionStore.entries[convId] || [];
  }

  function markEntryInjected(convId, entryId) {
    if (!injectionStore.entries[convId]) injectionStore.entries[convId] = [];
    if (!injectionStore.entries[convId].includes(entryId)) {
      injectionStore.entries[convId].push(entryId);
      const keys = Object.keys(injectionStore.entries);
      if (keys.length > 50) delete injectionStore.entries[keys[0]];
      emitInjectionStateUpdate();
    }
  }

  function findAuthTokenInStorage() {
    try {
      // 1. Check localStorage keys
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key) continue;
        if (/token|auth|session/i.test(key)) {
          const val = localStorage.getItem(key);
          if (!val) continue;
          if (val.trim().startsWith("{")) {
            try {
              const parsed = JSON.parse(val);
              const rawToken =
                parsed.token ||
                parsed.accessToken ||
                parsed.access_token ||
                parsed.user_token ||
                parsed.user?.token ||
                (key === "userToken" ? parsed.value : null);
              const normalized = normalizeBearerToken(rawToken);
              if (normalized) return normalized;
            } catch {}
          } else if (typeof val === "string" && val.length > 20) {
            const normalized = normalizeBearerToken(val);
            if (normalized) return normalized;
          }
        }
      }

      // 2. Check cookies
      const cookieToken = document.cookie
        .split("; ")
        .find(row => row.startsWith("user_token=") || row.startsWith("token="))
        ?.split("=")[1];
      if (cookieToken) return decodeURIComponent(cookieToken);
    } catch (e) {
      console.warn("[BDS] Failed to search auth token in storage:", e);
    }
    return null;
  }

  const state = {
    config: {
      systemPrompt: "",
      systemPromptEntries: [],
      skills: [],
      memories: [],
      activeCharacter: null,
      mcpToolSchemas: [],
    },
    hasInjected: (id) => getInjectedChats().includes(id),
    markInjected: (id) => addInjectedChat(id),
    getInjectedEntries: (convId) => getInjectedEntries(convId),
    markEntryInjected: (convId, entryId) => markEntryInjected(convId, entryId),
    getLastChar: (id) => getInjectedCharacters()[id] || null,
    setLastChar: (id, name) => setInjectedCharacter(id, name),
    currentSessionChar: null, // memory cache for default ID transition
    activeCompletionRequests: 0,
    isNextVoiceMessage: false,
    /**
     * Excerpt picked from a previous answer. One-shot: the next mutated
     * request consumes it and clears it, exactly like `isNextVoiceMessage`.
     * @type {{ text: string } | null}
     */
    pendingQuoteContext: null,
    /**
     * Encoded settings-transfer block waiting for the next request. One-shot,
     * same contract as `pendingQuoteContext`.
     * @type {string|null}
     */
    pendingConfigSync: null,
    /** @type {string|null} Bearer token captured from API requests (raw, without "Bearer ") */
    authToken: findAuthTokenInStorage(),
    /** @type {Record<string, string>} Client/device headers mirrored from DeepSeek's own requests */
    clientHeaders: {},
    /** @type {function(string, unknown): void} */
    captureClientHeader: function(name, value) {
      captureClientHeader(name, value, this.clientHeaders);
    },
    /** @type {function(string): void} Store the raw Authorization token */
    setAuthToken: function(token) {
      const normalized = normalizeBearerToken(token);
      if (normalized && normalized !== this.authToken) {
        this.authToken = normalized;
      }
    },
  };

  // ── Guard against double-injection ──
  if (window.__bdsNetworkPatched) {
    return;
  }
  Object.defineProperty(window, "__bdsNetworkPatched", {
    value: true,
    enumerable: false,
    configurable: true,
    writable: true,
  });

  // ── Debug API: inspect/override remote config from DevTools ──
  (function() {
    if (window.__BDS_CONFIG__) return;
    let reqId = 0;
    const pending = new Map();

    window.addEventListener("bds:debug-api-response", (e) => {
      let d = e.detail;
      if (typeof d === "string") { try { d = JSON.parse(d); } catch { return; } }
      const cb = pending.get(d.id);
      if (cb) { cb(d.result); pending.delete(d.id); }
    });

    function call(method) {
      return function() {
        const args = Array.from(arguments);
        return new Promise((resolve) => {
          const id = ++reqId;
          pending.set(id, resolve);
          window.dispatchEvent(new CustomEvent("bds:debug-api-request", {
            detail: JSON.stringify({ id, method, args }),
          }));
        });
      };
    }

    Object.defineProperty(window, "__BDS_CONFIG__", {
      value: {
        raw: call("getRaw"),
        getFlag: call("getFlag"),
        getConfig: call("getConfig"),
        applyRemote: call("applyRemote"),
        replaceRemote: call("replaceRemote"),
        resetToBuiltin: call("resetToBuiltin"),
        detectModel: call("detectModel"),
        toggleDebugPanel: call("toggleDebugPanel"),
      },
      enumerable: false,
      configurable: true,
      writable: true,
    });
  })();

  // ── Listen for config updates from the content script ──
  window.addEventListener(EVENTS.configUpdate, (event) => {
    let nextConfig = event && event.detail ? event.detail : {};
    // Handle stringified detail (Firefox Xray Vision fix)
    if (typeof nextConfig === "string") {
      try {
        nextConfig = JSON.parse(nextConfig);
      } catch (e) {
        console.error("[BDS] Failed to parse configUpdate detail:", e);
      }
    }
    state.config = normalizeConfig(nextConfig || {});
  });

  window.addEventListener(EVENTS.deepResearchConfigUpdate, (event) => {
    let nextConfig = event && event.detail ? event.detail : {};
    if (typeof nextConfig === "string") {
      try {
        nextConfig = JSON.parse(nextConfig);
      } catch (e) {
        console.error("[BDS] Failed to parse deepResearchConfigUpdate detail:", e);
      }
    }
    state.config.deepResearch = normalizeDeepResearch(nextConfig || {});
  });
  
  window.addEventListener(EVENTS.markVoiceMessage, () => {
    state.isNextVoiceMessage = true;
    // Safety TTL: the flag is consumed by the very next completion request,
    // but if that request is never sent (send fails, user aborts), a latched
    // flag would silently mis-label an unrelated later message as
    // "send using voice recorder tool" in the injected payload.
    setTimeout(() => {
      state.isNextVoiceMessage = false;
    }, 30000);
  });

  // The excerpt is one-shot, so an empty detail is how the content script
  // withdraws it (card dismissed, session changed) before it is consumed.
  window.addEventListener(EVENTS.quoteContext, (event) => {
    let detail = event && event.detail ? event.detail : null;
    if (typeof detail === "string") {
      try {
        detail = JSON.parse(detail);
      } catch {
        detail = null;
      }
    }
    const text = String(detail?.text || "").trim();
    state.pendingQuoteContext = text ? { text } : null;
  });

  // Settings-transfer block. An empty detail withdraws a staged block before
  // it is consumed (send failed, user cancelled).
  window.addEventListener(EVENTS.configSyncStage, (event) => {
    let detail = event && event.detail ? event.detail : null;
    if (typeof detail === "string") {
      try {
        detail = JSON.parse(detail);
      } catch {
        detail = null;
      }
    }
    const block = String(detail?.block || "").trim();
    state.pendingConfigSync = block || null;
  });

  window.addEventListener(EVENTS.injectionStateSync, (event) => {
    let detail = event && event.detail ? event.detail : null;
    if (typeof detail === "string") {
      try {
        detail = JSON.parse(detail);
      } catch {
        detail = null;
      }
    }
    hydrateInjectionStore(detail);
  });

  // ── Capture unpatched XHR transport before patching network APIs ──
  const sendNativeXhrJson = createNativeXhrRequester();

  // ── Listen for on-demand history messages request ──
  window.addEventListener("bds:request-history-msgs", async (event) => {
    let detail = event && event.detail ? event.detail : {};
    if (typeof detail === "string") {
      try { detail = JSON.parse(detail); } catch { return; }
    }
    const sessionId = detail?.sessionId;
    if (!sessionId) return;

    const url = `${HISTORY_MSGS_URL}?chat_session_id=${encodeURIComponent(sessionId)}`;
    const headers = buildDeepSeekApiHeaders({
      authToken: state.authToken,
      capturedHeaders: state.clientHeaders,
      includeContentType: false,
    });

    try {
      const response = await sendNativeXhrJson({ method: "GET", url, headers });
      if (!response.ok || !response.data) {
        console.warn("[BDS] history_msgs request failed:", response.status);
        window.dispatchEvent(new CustomEvent("bds:history-msgs-error", {
          detail: JSON.stringify({ sessionId, error: `http ${response.status}` }),
        }));
        return;
      }
      const data = response.data;
      data.__bdsExplicit = true;
      window.dispatchEvent(new CustomEvent("bds:history-msgs", { detail: JSON.stringify(data) }));
    } catch (e) {
      console.warn("[BDS] history_msgs request error:", e);
      window.dispatchEvent(new CustomEvent("bds:history-msgs-error", {
        detail: JSON.stringify({ sessionId, error: String((e && e.message) || e) }),
      }));
    }
  });

  // ── Listen for on-demand TTS ticket requests ──
  // DeepSeek's native voice stream is authorized by a short-lived ticket
  // (`POST /api/v0/auth/ticket {scope:"tts"}`). The request carries the same
  // Bearer token the app itself sends, and that token only exists in the MAIN
  // world — so the request happens here and the ticket is handed back as an event.
  window.addEventListener("bds:request-tts-ticket", async (event) => {
    let detail = event && event.detail ? event.detail : {};
    if (typeof detail === "string") {
      try { detail = JSON.parse(detail); } catch { return; }
    }
    const id = detail?.id;
    if (!id) return;

    const headers = buildDeepSeekApiHeaders({
      authToken: state.authToken,
      capturedHeaders: state.clientHeaders,
      includeContentType: true,
    });

    let result = { ok: false, error: "request failed" };
    try {
      const response = await sendNativeXhrJson({
        method: "POST",
        url: TTS_TICKET_URL,
        headers,
        body: JSON.stringify({ scope: "tts" }),
      });
      if (!response.ok) {
        result = { ok: false, error: `http ${response.status}` };
      } else {
        const ticket = response.data?.data?.biz_data?.ticket;
        result = ticket
          ? { ok: true, ticket }
          : { ok: false, error: "no ticket in response" };
      }
    } catch (e) {
      result = { ok: false, error: String((e && e.message) || e) };
    }

    window.dispatchEvent(new CustomEvent("bds:tts-ticket", {
      detail: JSON.stringify({ id, ...result }),
    }));
  });

  // ── Pre-send paste replay ──
  // The composer reports how its text was produced (keydown / paste counts).
  // Programmatic insertion and the hidden prefix would otherwise read as text
  // that appeared with no user input, so before a send we replay the insertion
  // as a paste of the prompt text the outgoing request will carry.
  window.addEventListener(EVENTS.preSendPaste, (event) => {
    let detail = event && event.detail ? event.detail : {};
    if (typeof detail === "string") {
      try {
        detail = JSON.parse(detail);
      } catch {
        detail = {};
      }
    }
    const mode = detail && detail.mode === "auto" ? "auto" : "manual";
    try {
      const editor = findComposerEditor();
      if (!editor) return;
      const raw = typeof editor.value === "string" ? editor.value : "";
      if (!raw.trim()) return;
      const isEdit = isEditContext(editor);
      const preview = prepareMutatedPromptPreview(state, {
        rawPrompt: raw,
        sessionId: readSessionIdFromLocation(),
        doc: document,
        isEdit,
      });
      if (!preview) return;
      if (mode === "manual" && !preview.changed) return;
      const pasteText = raw.length > MAX_REPLAY_PASTE_CHARS
        ? raw.slice(0, MAX_REPLAY_PASTE_CHARS)
        : raw;
      if (!pasteText) return;
      if (typeof ClipboardEvent !== "function" || typeof DataTransfer !== "function") return;

      const selectionStart = editor.selectionStart;
      const selectionEnd = editor.selectionEnd;
      try {
        editor.focus();
      } catch {
        /* ignore focus errors */
      }
      if (typeof editor.select === "function") {
        editor.select();
      } else if (typeof editor.setSelectionRange === "function") {
        editor.setSelectionRange(0, raw.length);
      }
      const dt = new DataTransfer();
      dt.setData("text/plain", pasteText);
      editor.dispatchEvent(new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      }));
      // Restore the caret so a send that does not happen leaves no selection behind.
      try {
        if (typeof editor.setSelectionRange === "function") {
          const start = typeof selectionStart === "number" ? selectionStart : raw.length;
          const end = typeof selectionEnd === "number" ? selectionEnd : raw.length;
          editor.setSelectionRange(start, end);
        }
      } catch {
        /* ignore selection restore errors */
      }
    } catch {
      /* never break the send */
    }
  });

  // ── Request initial config ──
  requestConfigFromContentScript();

  // ── Patch network APIs ──
  installInputTracker(state);
  patchTelemetryStringify(state);
  patchSendBeacon(state);
  patchFetch(state, isChatCompletionUrl, markCompletionRequestStart, markCompletionRequestEnd);
  patchXmlHttpRequest(state, isChatCompletionUrl, markCompletionRequestStart, markCompletionRequestEnd);

  // ── Helpers ──

  const BDS_OWNED_SELECTOR =
    "#bds-root, .bds-question-panel, .bds-dr-revision-panel, .bds-attach-wrapper, .bds-rag-preview, .bds-visualizer-card, .bds-preview-panel, .bds-preview-menu";

  function isVisibleEditor(el) {
    if (!el) return false;
    if (typeof el.closest === "function" && el.closest(BDS_OWNED_SELECTOR)) return false;
    const style =
      typeof window.getComputedStyle === "function" ? window.getComputedStyle(el) : null;
    if (style && (style.display === "none" || style.visibility === "hidden")) return false;
    return true;
  }

  function getVisibleEditors() {
    return Array.from(document.querySelectorAll("textarea")).filter(isVisibleEditor);
  }

  function findComposerEditor() {
    const active = document.activeElement;
    if (active && active.tagName === "TEXTAREA" && isVisibleEditor(active)) return active;
    const editors = getVisibleEditors();
    return editors.length ? editors[editors.length - 1] : null;
  }

  function isEditContext(editor) {
    if (!editor) return false;
    if (typeof editor.closest === "function" && editor.closest(".ds-message")) return true;
    // An edit box renders next to the message while the main composer stays mounted.
    return getVisibleEditors().length > 1;
  }

  function readSessionIdFromLocation() {
    try {
      const match = String(window.location.pathname || "").match(/\/a\/chat\/s\/([a-f0-9-]+)/i);
      return match ? match[1] : "";
    } catch {
      return "";
    }
  }

  function requestConfigFromContentScript() {
    window.dispatchEvent(new CustomEvent(EVENTS.requestConfig));
  }

  function isChatCompletionUrl(url) {
    const s = String(url || "");
    return s.includes("/api/v0/chat/completion") || s.includes("/api/v0/chat/edit_message") || s.includes(SESSION_FETCH_URL) || s.includes(HISTORY_MSGS_URL);
  }

  function emitNetworkState(status, url) {
    const detail = {
      status,
      url: String(url || ""),
      activeCompletionRequests: state.activeCompletionRequests,
      timestamp: Date.now(),
    };
    
    window.dispatchEvent(
      new CustomEvent(EVENTS.networkState, {
        // Stringify detail to cross the boundary in Firefox
        detail: JSON.stringify(detail),
      })
    );
  }

  function markCompletionRequestStart(url) {
    state.activeCompletionRequests += 1;
    emitNetworkState("start", url);
  }

  function markCompletionRequestEnd(url) {
    state.activeCompletionRequests = Math.max(
      0,
      state.activeCompletionRequests - 1
    );
    emitNetworkState("end", url);
  }
})();
