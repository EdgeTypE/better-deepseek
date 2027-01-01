/**
 * Bridge between content script (ISOLATED world) and injected script (MAIN world).
 */

import state from "./state.js";
import { BRIDGE_EVENTS, DEFAULT_SYSTEM_PROMPT, STORAGE_KEYS } from "../lib/constants.js";
import { isBuiltinSystemPromptEntry } from "../lib/system-prompt-entries.js";
import { findLatestAssistantMessageNode, collectMessageNodes, scheduleScan } from "./scanner.js";
import { finalizeLongWork } from "./files/long-work.js";
import { getActiveProject, getActiveFiles, getFilesForProject } from "./project-manager.js";
import { getDirectoryFiles } from "../lib/local-directory-source.js";
import { getDeepCodeFiles, buildDeepCodeFileTree } from "./deep-code.js";
import { discoverTags } from "./tags/tag-manager.js";
import { recordOutgoingContext, recordServerUsage } from "./context-budget.js";
import { retainOnlyHistorySession } from "./load-all-history.js";
import { devLog } from "../lib/dev-log.js";
import {
  coalesceMcpDiscovery,
  evictMcpDiscovery,
  mcpDiscoveryKey,
} from "./mcp-discovery-cache.js";

/**
 * Extract the current conversation ID from the URL for budget tracking.
 * Mirrors deep-research.js getCurrentConversationId() to avoid circular imports.
 */
function getCurrentConversationIdForBudget() {
  const match = String(location.href || "").match(/\/chat\/s\/([^/?#]+)/);
  return match ? match[1] : null;
}

let _bridgeCleanup = null;
let _bridgeGen = 0;

/**
 * Set up listeners for bridge events from the injected script.
 * Idempotent — subsequent calls return the same cleanup handle.
 * Returns a cleanup function that removes all registered listeners
 * and permits a later fresh setup via another `setupBridgeEvents()` call.
 * A stale cleanup from a prior generation does not clear the current one.
 *
 * @returns {() => void}
 */
export function setupBridgeEvents() {
  if (_bridgeCleanup) return _bridgeCleanup;

  const handlers = {};

  handlers[BRIDGE_EVENTS.requestConfig] = () => {
    pushConfigToPage();
    syncInjectionStateToPage();
  };
  window.addEventListener(BRIDGE_EVENTS.requestConfig, handlers[BRIDGE_EVENTS.requestConfig]);

  handlers[BRIDGE_EVENTS.injectionStateUpdate] = (event) => {
    let detail = event && event.detail ? event.detail : null;
    if (typeof detail === "string") {
      try { detail = JSON.parse(detail); } catch { return; }
    }
    if (!detail || typeof detail !== "object") return;
    persistInjectionState(normalizeInjectionState(detail));
  };
  window.addEventListener(
    BRIDGE_EVENTS.injectionStateUpdate,
    handlers[BRIDGE_EVENTS.injectionStateUpdate]
  );

  syncInjectionStateToPage();

  handlers["bds:deep-code-toggle-state"] = () => {
    pushConfigToPage();
  };
  window.addEventListener("bds:deep-code-toggle-state", handlers["bds:deep-code-toggle-state"]);

  handlers["bds:request-config-push"] = () => {
    pushConfigToPage();
  };
  window.addEventListener("bds:request-config-push", handlers["bds:request-config-push"]);

  handlers["bds:clear-harness-report"] = () => {
    state.deepCode.pendingReport = null;
  };
  window.addEventListener("bds:clear-harness-report", handlers["bds:clear-harness-report"]);

  handlers[BRIDGE_EVENTS.networkState] = (event) => {
    let detail = event && event.detail ? event.detail : {};
    if (typeof detail === "string") {
      try { detail = JSON.parse(detail); } catch (e) {
        console.error("[BDS] Failed to parse networkState detail:", e);
      }
    }
    handleNetworkState(detail);
  };
  window.addEventListener(BRIDGE_EVENTS.networkState, handlers[BRIDGE_EVENTS.networkState]);

  handlers["bds:session-data"] = (event) => {
    let data = event.detail;
    if (typeof data === "string") {
      try { data = JSON.parse(data); } catch (e) { return; }
    }
    handleSessionData(data);
  };
  window.addEventListener("bds:session-data", handlers["bds:session-data"]);

  handlers["bds:history-msgs"] = (event) => {
    let data = event.detail;
    if (typeof data === "string") {
      try { data = JSON.parse(data); } catch (e) { return; }
    }
    handleHistoryMessages(data);
  };
  window.addEventListener("bds:history-msgs", handlers["bds:history-msgs"]);

  // The completion stream reported which message the reply it just generated
  // became. Native synthesis addresses messages by exactly that id, so keep the
  // freshest one per session.
  handlers["bds:assistant-message-id"] = (event) => {
    let detail = event.detail;
    if (typeof detail === "string") {
      try { detail = JSON.parse(detail); } catch (e) { return; }
    }
    const messageId = detail?.messageId;
    const sessionId = detail?.sessionId;
    if (!messageId || !sessionId) return;

    state.assistantMessageIds.set(sessionId, String(messageId));
    // Only the current session is ever consulted; keep the map from growing.
    while (state.assistantMessageIds.size > 5) {
      const oldest = state.assistantMessageIds.keys().next().value;
      state.assistantMessageIds.delete(oldest);
    }
    devLog("Voice", `stream reported assistant message id ${messageId} for ${sessionId}`);
  };
  window.addEventListener("bds:assistant-message-id", handlers["bds:assistant-message-id"]);

  // The MAIN world could not fetch the history at all (no token, http error,
  // network failure). Surface it where the voice diagnostics can see it.
  handlers["bds:history-msgs-error"] = (event) => {
    let detail = event.detail;
    if (typeof detail === "string") {
      try { detail = JSON.parse(detail); } catch (e) { return; }
    }
    devLog("Voice", `history: request failed (${detail?.error || "unknown"})`);
  };
  window.addEventListener("bds:history-msgs-error", handlers["bds:history-msgs-error"]);

  handlers["bds:token-usage"] = (event) => {
    let data = event.detail;
    if (typeof data === "string") {
      try { data = JSON.parse(data); } catch (e) { return; }
    }
    if (data && data.modelName) {
      state.pricing.modelName = data.modelName;
    }
    if (data && state.settings.deepResearchContextGuardEnabled) {
      const conversationId = getCurrentConversationIdForBudget();
      if (conversationId) {
        recordServerUsage({
          conversationId,
          inputTokens: Number(data.inputTokens) || 0,
          outputTokens: Number(data.outputTokens) || 0,
          modelName: data.modelName || null,
        });
      }
    }
  };
  window.addEventListener("bds:token-usage", handlers["bds:token-usage"]);

  handlers["bds:mutation-applied"] = (event) => {
    let data = event.detail;
    if (typeof data === "string") {
      try { data = JSON.parse(data); } catch (e) { return; }
    }
    if (data && data.conversationId && data.userPrompt !== undefined) {
      state.pricing.pendingInjections.set(data.conversationId, {
        injectedText: data.injectedText || "",
        userPrompt: data.userPrompt
      });
      if (state.settings.deepResearchContextGuardEnabled && data.injectedText) {
        recordOutgoingContext({
          conversationId: data.conversationId,
          text: [data.injectedText, data.userPrompt || ""].filter(Boolean).join("\n\n"),
          label: "Hidden prompt injection",
        });
      }
    }
  };
  window.addEventListener("bds:mutation-applied", handlers["bds:mutation-applied"]);

  handlers["bds:network-error"] = (event) => {
    let detail = event.detail;
    if (typeof detail === "string") {
      try { detail = JSON.parse(detail); } catch (e) { return; }
    }
    console.warn("[BDS] Network error detected:", detail);
    import("./status-monitor.js").then(m => m.fetchServerStatus());
  };
  window.addEventListener("bds:network-error", handlers["bds:network-error"]);

  _bridgeGen += 1;
  const gen = _bridgeGen;

  _bridgeCleanup = () => {
    // Only clear if this is still the current generation.
    // A stale cleanup from a prior install must not null the current one.
    if (_bridgeGen !== gen) return;
    for (const [event, handler] of Object.entries(handlers)) {
      window.removeEventListener(event, handler);
    }
    _bridgeCleanup = null;
  };

  return _bridgeCleanup;
}

/**
 * Update global state with session data from API.
 */
const MAX_CHAT_SESSIONS_FLOOR = 10;
let MAX_CHAT_SESSIONS = 500;

/**
 * Update the session-list cap. Called by the storage layer on initial load
 * and when the user saves a new value via the Settings panel.
 */
export function setMaxChatSessions(value) {
  const raw = Number(value);
  if (!Number.isFinite(raw) || raw <= 0) return;
  MAX_CHAT_SESSIONS = Math.max(MAX_CHAT_SESSIONS_FLOOR, Math.floor(raw));
}

function handleSessionData(data) {
  const sessions = data?.data?.biz_data?.chat_sessions;
  if (!Array.isArray(sessions)) return;

  const currentIds = new Set(state.chatSessions.map(s => s.id));
  for (const session of sessions) {
    if (session.id && session.title) {
      discoverTags(session.id, session.title);
    }
    if (!currentIds.has(session.id)) {
      state.chatSessions.push({
        id: session.id,
        title: session.title,
        updatedAt: session.updated_at
      });
    }
  }
  // Simple FIFO eviction to prevent unbounded growth - keep most recent MAX_CHAT_SESSIONS sessions
  if (state.chatSessions.length > MAX_CHAT_SESSIONS) {
    state.chatSessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    state.chatSessions.length = MAX_CHAT_SESSIONS;
  }

  // Trigger UI update if needed
  window.dispatchEvent(new CustomEvent("bds:sessions-updated"));
}

/**
 * Handle history messages data from the API.
 * Stores messages in state keyed by session ID and notifies waiters.
 */
function handleHistoryMessages(data) {
  const bizData = data?.data?.biz_data;
  if (!bizData) {
    devLog("Voice", "history: payload has no biz_data");
    return;
  }

  const sessionId = bizData.chat_session?.id;
  if (!sessionId) {
    devLog("Voice", "history: payload has no chat_session.id");
    return;
  }

  // Require exact match with current URL session — ignore stale responses
  const match = String(location.href || "").match(/\/chat\/s\/([^/?#]+)/);
  const currentSessionId = match ? match[1] : null;
  if (!currentSessionId || sessionId !== currentSessionId) {
    devLog("Voice", `history: session mismatch (payload ${sessionId} vs url ${currentSessionId})`);
    return;
  }

  // Reject malformed payloads — only arrays (including empty) are valid.
  // Non-array chat_messages cannot complete a request; a later valid
  // response must still be accepted.
  const incomingMessages = bizData.chat_messages;
  if (!Array.isArray(incomingMessages)) {
    devLog("Voice", "history: chat_messages is not an array");
    return;
  }

  // Validate every entry before mutating cache state.
  // Reject the entire payload if any entry is not a non-null object with a
  // usable message_id. A later valid response remains accepted.
  for (const msg of incomingMessages) {
    const reason = describeInvalidMessage(msg);
    if (reason) {
      devLog("Voice", `history: rejected payload (${reason})`);
      return;
    }
  }

  // Enforce current-session-only invariant before storing
  retainOnlyHistorySession(currentSessionId);

  const cacheControl = bizData.cache_control || "APPEND";

  if (!state.chatMessagesBySession.has(sessionId) || cacheControl === "REPLACE") {
    state.chatMessagesBySession.set(sessionId, []);
  }

  const existing = state.chatMessagesBySession.get(sessionId);
  const existingIds = new Set(existing.map(m => m.message_id));

  for (const msg of incomingMessages) {
    // The live API sends `message_id` as a number. Normalise on the way in so
    // dedupe and every downstream consumer see one type.
    const id = String(msg.message_id);
    if (!existingIds.has(id)) {
      msg.message_id = id;
      existing.push(msg);
      existingIds.add(id);
    }
  }

  // Notify explicit full-history requests — including empty arrays so
  // waiters resolve promptly without hitting the 10 s timeout.
  if (data.__bdsExplicit) {
    window.dispatchEvent(new CustomEvent("bds:history-msgs-loaded", {
      detail: JSON.stringify({ sessionId, count: existing.length })
    }));
  }

  // Trigger page rescan to inject precise timestamps from API — only when
  // timestamp rendering is enabled, since that is the primary consumer.
  // Explicit export/select waiters still resolve via the event above.
  if (state.settings.showTimestamps) {
    scheduleScan();
  }

  devLog("Voice", `history: stored ${existing.length} messages for ${sessionId}`);
}

/**
 * Why an API message entry is unusable, or `null` when it is fine.
 *
 * The same checks as before, but naming the failure — this validation rejects
 * the *whole* payload, so a silent `return` used to leave callers with no idea
 * why the history never arrived.
 *
 * `message_id` is accepted as a string **or** a number: the live API sends
 * numbers, and demanding a string rejected every real payload.
 */
function describeInvalidMessage(msg) {
  if (!msg) return "entry is null";
  if (typeof msg !== "object") return `entry is ${typeof msg}`;
  if (Array.isArray(msg)) return "entry is an array";
  if (Object.getPrototypeOf(msg) !== Object.prototype) return "entry has a custom prototype";

  const id = msg.message_id;
  if (typeof id === "number") {
    if (!Number.isFinite(id)) return "message_id is not a finite number";
  } else if (typeof id !== "string") {
    return `message_id is ${id === null ? "null" : typeof id}`;
  }
  if (!String(id).trim()) return "message_id is blank";
  return null;
}

/**
 * Push current config (system prompt, skills, memories) to the MAIN world.
 */
export async function pushConfigToPage() {
  try {
    const activeProject = getActiveProject();
    let activeSystemPrompt;
    if (!state.settings.activeSystemPromptId || state.settings.activeSystemPromptId === "default") {
      activeSystemPrompt = DEFAULT_SYSTEM_PROMPT;
    } else if (Array.isArray(state.settings.customSystemPrompts)) {
      const custom = state.settings.customSystemPrompts.find(p => p.id === state.settings.activeSystemPromptId);
      activeSystemPrompt = custom ? custom.content : DEFAULT_SYSTEM_PROMPT;
    } else {
      activeSystemPrompt = DEFAULT_SYSTEM_PROMPT;
    }

    const projectRagEnabled = Boolean(state.settings.projectRagEnabled);
    const activeProjectFiles = activeProject
      ? (projectRagEnabled ? getFilesForProject(activeProject.id) : getActiveFiles())
      : [];

    let localDirFiles = [];
    if (activeProject && activeProject.linkedDirId) {
      try {
        const dirFiles = await getDirectoryFiles(activeProject.id);
        if (dirFiles) {
          localDirFiles = dirFiles;
        }
      } catch (e) {
        console.warn("[BDS] Failed to read linked directory:", e);
      }
    }

    const allFiles = [...activeProjectFiles, ...localDirFiles];

    const mcpSchemas = state.liveMode?.active ? [] : await discoverMcpToolSchemas();

    const detail = {
      mcpToolSchemas: mcpSchemas,
      systemPrompt: String(activeSystemPrompt),
      systemPromptEntries: state.settings.systemPromptMultiMode
        ? (Array.isArray(state.settings.systemPromptEntries) ? state.settings.systemPromptEntries : [])
            .filter(e => e.enabled && e.content && e.content.trim())
            .map(e => ({
              id: e.id,
              // The built-in slot is a live reference to this build's core
              // prompt; never send a stale frozen copy to the page (#235).
              content: isBuiltinSystemPromptEntry(e) ? DEFAULT_SYSTEM_PROMPT : e.content,
              schedule: e.schedule || { type: "first", everyNTurns: 1 },
            }))
        : [],
      // Every skill travels to the page world, not only the active ones: the
      // payload mutator resolves `@name` mentions there, and a mentioned skill
      // has to work while its checkbox is off. The mutator filters on `active`
      // for the standing injection.
      skills: state.skills.map((skill) => ({
        name: skill.name,
        content: skill.content,
        active: Boolean(skill.active),
      })),
      memories: Object.entries(state.memories).map(([key, item]) => ({
        key,
        value: item.value,
        importance: item.importance,
      })),
      activeCharacter: state.characters.find(c => c.active) || null,
      preferredLang: String(state.settings.preferredLang || ""),
      voiceLanguage: String(state.settings.voiceLanguage || ""),
      disableSystemPrompt: Boolean(state.settings.disableSystemPrompt),
      disableMemory: Boolean(state.settings.disableMemory),
      systemPromptInjectionFrequency: String(state.settings.systemPromptInjectionFrequency || "first"),
      systemPromptInjectionInterval: Number(state.settings.systemPromptInjectionInterval || 3),
      projectRagEnabled,
      projectRagLimit: Number(state.settings.projectRagLimit || 5),
      injectSystemDateTime: Boolean(state.settings.injectSystemDateTime),
      followUpSuggestions: state.settings.followUpSuggestions !== false,
      isLiveMode: Boolean(state.liveMode?.active),
      deepResearch: {
        enabled: Boolean(state.deepResearch.enabled && state.deepResearch.pendingRun),
        runId: state.deepResearch.pendingRun?.id || "",
      },
      deepCode: {
        enabled: Boolean(state.deepCode.enabled),
        activeDirectory: state.deepCode.activeDirectory || "",
        manualPath: state.deepCode.manualPath || "",
        pendingReport: state.deepCode.pendingReport || null,
        fileTree: buildDeepCodeFileTree(
          state.deepCode.paths && state.deepCode.paths.length
            ? state.deepCode.paths
            : getDeepCodeFiles(),
          { rootName: state.deepCode.activeDirectory || "" },
        ),
      },
      activeProject: activeProject
        ? {
          name: activeProject.name,
          instructions: activeProject.customInstructions,
          files: allFiles.map((f) => ({ name: f.name, content: f.content })),
        }
        : null,
      mcpInlineMaxChars: Number(state.settings.mcpInlineMaxChars) || 8000,
      modelInputLimits: state.remoteConfig?.modelInputLimits || {},
    };

    window.dispatchEvent(
      new CustomEvent(BRIDGE_EVENTS.configUpdate, {
        detail: JSON.stringify(detail)
      })
    );
  } catch (e) {
    console.warn("[BDS] pushConfigToPage failed:", e);
  }
}

/**
 * Handle network state updates from the injected script.
 */
export function handleNetworkState(detail) {
  const activeCompletionRequests = Math.max(
    0,
    Number(
      detail && detail.activeCompletionRequests
        ? detail.activeCompletionRequests
        : 0
    )
  );

  state.network.activeCompletionRequests = activeCompletionRequests;
  state.network.lastEventAt = Date.now();

  if (activeCompletionRequests > 0) {
    if (state.longWork.active) {
      state.longWork.lastActivityAt = Date.now();
    }
    return;
  }

  if (state.ui) {
    state.ui.showLongWorkOverlay(false);
  }

  if (!state.longWork.active) {
    return;
  }

  const pendingFiles = state.longWork.files.size;
  if (pendingFiles > 0) {
    const latestAssistant = findLatestAssistantMessageNode();
    if (
      latestAssistant &&
      latestAssistant.dataset.bdsLongWorkClosed !== "1"
    ) {
      latestAssistant.dataset.bdsLongWorkClosed = "1";
      finalizeLongWork(latestAssistant);
      return;
    }
  }

  state.longWork.active = false;
  state.longWork.lastActivityAt = 0;
  state.longWork.files.clear();
  if (state.ui) {
    state.ui.showToast("LONG_WORK closed because API response ended.");
  }
}

/**
 * Discover MCP tool schemas by querying all enabled servers in parallel.
 * Populates state.mcpToolSchemas for use by payload-mutator.js.
 *
 * Concurrent and closely-spaced calls are coalesced and cached — see
 * mcp-discovery-cache.js for why. Callers that represent an explicit user
 * intent (the "Test" button on a server entry) pass `{ force: true }` so the
 * result really reflects a fresh round trip.
 *
 * @param {{ force?: boolean }} [options]
 * @returns {Promise<Array<object>>}
 */
export async function discoverMcpToolSchemas({ force = false } = {}) {
  const enabledServers = state.mcpServers.filter(s => s.enabled);
  if (!enabledServers.length) {
    state.mcpToolSchemas = [];
    return [];
  }

  const key = mcpDiscoveryKey(enabledServers);
  let allServersAnswered = true;

  const schemas = await coalesceMcpDiscovery(key, async () => {
    const results = await Promise.allSettled(
      enabledServers.map(server =>
        new Promise((resolve, reject) => {
          chrome.runtime.sendMessage(
            { type: "bds-mcp-list-tools", serverUrl: server.serverUrl, apiKey: server.apiKey || "" },
            (response) => {
              if (response?.ok) resolve({ serverName: server.name, serverUrl: server.serverUrl, tools: response.tools });
              else reject(new Error(response?.error || "Failed to list tools"));
            }
          );
        })
      )
    );

    const collected = [];
    for (const result of results) {
      if (result.status === "fulfilled") {
        const { serverName, serverUrl, tools } = result.value;
        const toolList = Array.isArray(tools) ? tools : (tools?.tools || []);
        for (const tool of toolList) {
          collected.push({
            serverName,
            serverUrl,
            toolName: tool.name,
            description: tool.description || "",
            inputSchema: tool.inputSchema || {},
          });
        }
      } else {
        allServersAnswered = false;
        console.warn(`[BDS] MCP discovery failed: ${result.reason?.message || "unknown error"}`);
      }
    }
    return collected;
  }, { force });

  // A partial result (some server unreachable) must not be reused for the full
  // TTL, or a server that just came back would stay invisible. Drop it so the
  // next call retries instead of serving an incomplete tool list.
  if (!allServersAnswered) evictMcpDiscovery(key);

  state.mcpToolSchemas = schemas;
  return schemas;
}

const LEGACY_INJECTION_LS_KEYS = {
  chats: "bds_injected_chats",
  chars: "bds_injected_chars",
  entries: "bds_injected_entries",
};

function normalizeInjectionState(raw) {
  const chats = Array.isArray(raw?.chats)
    ? [...new Set(raw.chats.map(String))].slice(-50)
    : [];
  const chars = {};
  if (raw?.chars && typeof raw.chars === "object") {
    const entries = Object.entries(raw.chars).slice(-50);
    for (const [k, v] of entries) {
      if (k && typeof v === "string") chars[k] = v;
    }
  }
  const entriesMap = {};
  if (raw?.entries && typeof raw.entries === "object") {
    const pairs = Object.entries(raw.entries).slice(-50);
    for (const [k, list] of pairs) {
      if (k && Array.isArray(list)) {
        entriesMap[k] = [...new Set(list.map(String))];
      }
    }
  }
  return { chats, chars, entries: entriesMap };
}

function mergeInjectionStates(base, extra) {
  const mergedChats = [...base.chats];
  for (const id of extra.chats) {
    if (!mergedChats.includes(id)) mergedChats.push(id);
  }
  const mergedChars = { ...base.chars, ...extra.chars };
  const mergedEntries = { ...base.entries };
  for (const [convId, list] of Object.entries(extra.entries)) {
    const existing = Array.isArray(mergedEntries[convId]) ? mergedEntries[convId] : [];
    const combined = [...existing];
    for (const entryId of list) {
      if (!combined.includes(entryId)) combined.push(entryId);
    }
    mergedEntries[convId] = combined;
  }
  return normalizeInjectionState({
    chats: mergedChats,
    chars: mergedChars,
    entries: mergedEntries,
  });
}

function consumeLegacyLocalStorageInjectionState() {
  if (typeof localStorage === "undefined") return null;
  let found = false;
  const legacy = { chats: [], chars: {}, entries: {} };
  try {
    const rawChats = localStorage.getItem(LEGACY_INJECTION_LS_KEYS.chats);
    if (rawChats !== null) {
      found = true;
      try { legacy.chats = JSON.parse(rawChats) || []; } catch { /* ignore */ }
      localStorage.removeItem(LEGACY_INJECTION_LS_KEYS.chats);
    }
    const rawChars = localStorage.getItem(LEGACY_INJECTION_LS_KEYS.chars);
    if (rawChars !== null) {
      found = true;
      try { legacy.chars = JSON.parse(rawChars) || {}; } catch { /* ignore */ }
      localStorage.removeItem(LEGACY_INJECTION_LS_KEYS.chars);
    }
    const rawEntries = localStorage.getItem(LEGACY_INJECTION_LS_KEYS.entries);
    if (rawEntries !== null) {
      found = true;
      try { legacy.entries = JSON.parse(rawEntries) || {}; } catch { /* ignore */ }
      localStorage.removeItem(LEGACY_INJECTION_LS_KEYS.entries);
    }
  } catch {
    return null;
  }
  return found ? normalizeInjectionState(legacy) : null;
}

function persistInjectionState(nextState) {
  try {
    if (typeof chrome !== "undefined" && chrome.storage?.local?.set) {
      chrome.storage.local.set({ [STORAGE_KEYS.injectionState]: nextState });
    }
  } catch {
    /* ignore storage errors */
  }
}

function dispatchInjectionState(nextState) {
  window.dispatchEvent(
    new CustomEvent(BRIDGE_EVENTS.injectionStateSync, {
      detail: JSON.stringify(nextState),
    })
  );
}

/**
 * Load persisted injection state from chrome.storage.local, migrate and clean
 * up any legacy page localStorage keys, and push the state to the MAIN world.
 */
export function syncInjectionStateToPage() {
  const legacy = consumeLegacyLocalStorageInjectionState();
  let settled = false;

  const finish = (storedRaw) => {
    if (settled) return;
    settled = true;
    const stored = normalizeInjectionState(storedRaw);
    const merged = legacy ? mergeInjectionStates(stored, legacy) : stored;
    if (legacy) {
      persistInjectionState(merged);
    }
    dispatchInjectionState(merged);
  };

  try {
    if (typeof chrome !== "undefined" && chrome.storage?.local?.get) {
      const maybePromise = chrome.storage.local.get(
        [STORAGE_KEYS.injectionState],
        (res) => finish(res?.[STORAGE_KEYS.injectionState])
      );
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise.then((res) => finish(res?.[STORAGE_KEYS.injectionState])).catch(() => finish(null));
      }
      return;
    }
  } catch {
    /* fall through */
  }
  finish(null);
}

/**
 * Inject the MAIN-world hook script.
 */
export function injectHookScript() {
  if (document.getElementById("bds-injected-hook")) {
    return;
  }

  const script = document.createElement("script");
  script.id = "bds-injected-hook";
  script.src = chrome.runtime.getURL("injected.js");
  script.async = false;
  script.onload = () => {
    script.remove();
  };

  (document.head || document.documentElement).appendChild(script);
}
