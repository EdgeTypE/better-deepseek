/**
 * Process individual chat message nodes — detect tools, files, memory writes.
 */

import state, { withObserverPaused } from "./state.js";
import { simpleHash } from "../lib/utils/hash.js";
import {
  detectMessageRole,
  isLatestAssistantMessage,
  isAbsoluteLastMessage,
  scheduleScan,
  scheduleMessageScan,
  collectMessageNodes,
  findLatestAssistantMessageNode
} from "./scanner.js";
import { extractMessageRawText, extractMessageTexts } from "./dom/message-text.js";
import { injectPythonRunButtons } from "./dom/python-injector.js";
import { injectJavaScriptRunButtons } from "./dom/javascript-injector.js";
import { injectLuaRunButtons } from "./dom/lua-injector.js";
import { injectRubyRunButtons } from "./dom/ruby-injector.js";
import { injectCodeBlockCollapse } from "./dom/code-block-collapse.js";
import { injectDynamicTableFeatures } from "./dom/table-injector.js";
import { parseBdsMessage } from "./parser/index.js";
import { parseTagAttributes, scanBdsTagPairs } from "./parser/tag-parser.js";
import { cleanBdsString } from "./tags/tag-hider.js";
import { upsertMemories } from "./parser/memory-parser.js";
import { upsertCharacters } from "./parser/character-parser.js";
import { upsertSkills } from "./parser/skill-parser.js";
import { collectLongWorkFiles, finalizeLongWork } from "./files/long-work.js";
import { emitStandaloneFiles } from "./files/standalone.js";
import {
  getOrCreateHost,
  reconcileMessageHost,
  removeAllMessageHosts,
  removeMessageHost,
} from "./dom/host.js";
import { handleAutoWebFetch, handleAutoGitHubFetch, handleAutoTwitterFetch, handleAutoYouTubeFetch, handleAutoSearch, handleAutoSearchForRun, handleAutoMcpCall, handleAutoFileRead, handleAutoSearchInDirectory, handleAutoListDir, findChatEditor } from "./auto.js";
import { handleManagedAutoContinuation, isManagedRunActive, trySynthesizeReport } from "./deep-research.js";
import { handlePromptModuleRequest } from "./prompt-modules.js";
import { cleanTextForSpeech, getBestVoice, softenPunctuationForSpeech } from "./live/tts-utils.js";
import {
  isNativeVoiceSupported,
  speakNativeResponse,
  stopNativeSpeech,
} from "./live/native-tts.js";
import { loadAllHistory } from "./load-all-history.js";
import { devLog } from "../lib/dev-log.js";
import { EMBEDDED_PRICING } from "../lib/constants.js";

import {
  safeAppendChild,
  safeInsertBefore,
  safeRemove,
  safeSetTextContent,
  safeAddClass,
  safeRemoveClass,
  safeSetAttribute,
  safeRemoveAttribute,
} from "./dom/dom-safety.js";
import { mount, unmount } from "svelte";
import MessageOverlay from "./ui/MessageOverlay.svelte";
import FollowUpHost from "./ui/FollowUpHost.svelte";
import { i18n } from "../lib/i18n.svelte.js";
import { remoteConfig } from "../lib/remote-config.svelte.js";
import { makeId, buildTimestamp } from "../lib/utils/helpers.js";
import { buildZip } from "../lib/zip.js";
import { STORAGE_KEYS } from "../lib/constants.js";
import { applyAutoDirection } from '../lib/utils/bidi-direction.js';

const messageOverlays = new Map();
const nodeStates = new WeakMap();
const userMsgCleaned = new WeakSet();
const readMessages = new WeakSet();
const processedSearchResultCards = new WeakSet();
const processedFileReadResultCards = new WeakSet();
const processedDirSearchResultCards = new WeakSet();
const processedDirListResultCards = new WeakSet();
const pricingContributions = new Map();

/**
 * How long a message's text has to stay unchanged before it counts as settled.
 *
 * `isSettled` gates the final re-parse (tag force-closing) and voice mode's
 * auto-read, so this is a behavioural threshold rather than a tuning knob.
 */
const SETTLE_STALL_MS = 2500;

/**
 * Extra margin on top of SETTLE_STALL_MS before the self-armed settle re-check
 * fires, so the re-check always lands strictly past the threshold.
 */
const SETTLE_RECHECK_MARGIN_MS = 120;

/**
 * How long auto-read waits for the API message ids before settling for Web
 * Speech. Only reached when the pre-warm has not already filled the cache, so
 * it is a safety net for a slow round-trip rather than the normal path — and it
 * only applies where native synthesis is actually possible (a browser without
 * WebCodecs is filtered out earlier and never waits).
 */
const NATIVE_TARGET_GRACE_MS = 2500;

/**
 * Bumped whenever playback is cancelled — a newer reply, or leaving the
 * conversation.
 *
 * A native attempt can be cancelled from the outside: `stopNativeSpeech()`
 * settles it as `{ok: false, reason: "stopped"}`, which the fallback would
 * otherwise read as "native failed" and start Web Speech on top of whatever
 * replaced it. Remembering the epoch each attempt started with lets it tell
 * that *we* ended it, and go quiet instead.
 */
let voiceEpoch = 0;

function removePricingContribution(node) {
  const previous = pricingContributions.get(node);
  if (!previous) return;
  pricingContributions.delete(node);
  if (previous.role === "user") {
    state.pricing.sessionInputTokens -= previous.tokens;
  } else {
    state.pricing.sessionOutputTokens -= previous.tokens;
  }
  state.pricing.sessionTotals.totalCost -= previous.cost;
}

function setPricingContribution(node, stateData, role, tokens, cost) {
  removePricingContribution(node);
  pricingContributions.set(node, { role, tokens, cost });
  if (role === "user") state.pricing.sessionInputTokens += tokens;
  else state.pricing.sessionOutputTokens += tokens;
  state.pricing.sessionTotals.totalCost += cost;
  stateData.role = role;
  stateData.tokens = tokens;
  stateData.cost = cost;
  refreshSessionTotalDisplayInline();
}

export function resetMessagePricing() {
  pricingContributions.clear();
  state.pricing.sessionInputTokens = 0;
  state.pricing.sessionOutputTokens = 0;
  state.pricing.sessionTotals = { inputCost: 0, outputCost: 0, totalCost: 0 };
  document.querySelector(".bds-session-total")?.remove();
}

// Generation tracker state for isSystemGenerating()'s composer-text fallback.
// DeepSeek hides the stop button while the composer has text, so the fallback
// must only report "generating" when generation was recently observed, to avoid
// treating an idle chat with a draft as generating (e.g. a response whose action
// buttons have not mounted yet, or a stopped response).
const GENERATING_GRACE_MS = 30_000;
const STREAMING_IDLE_MS = 5_000;
let lastGeneratingSeenAt = 0;
let lastAssistantSig = null;
let lastAssistantSigAt = 0;

export function resetGeneratingTracker() {
  lastGeneratingSeenAt = 0;
  lastAssistantSig = null;
  lastAssistantSigAt = 0;
}

/**
 * Dispose a single message node: clear its timers, unmount its Svelte
 * component, remove its registry entry, and clean up all hosts.
 */
export function disposeMessageNode(node) {
  const stateData = nodeStates.get(node);
  if (stateData) {
    if (stateData.autoTimer) { clearTimeout(stateData.autoTimer); stateData.autoTimer = null; }
    if (stateData.stallTimer) { clearTimeout(stateData.stallTimer); stateData.stallTimer = null; }
    if (stateData.voiceTimer) { clearTimeout(stateData.voiceTimer); stateData.voiceTimer = null; }
    if (stateData.deepResearchTimer) { clearTimeout(stateData.deepResearchTimer); stateData.deepResearchTimer = null; }
    if (stateData.followUpComponent) {
      try { unmount(stateData.followUpComponent); } catch (e) { /* already unmounted */ }
      stateData.followUpComponent = null;
    }
  }

  const entry = messageOverlays.get(node);
  if (entry) {
    if (entry.component) {
      try { unmount(entry.component); } catch (e) { /* already unmounted */ }
    }
    messageOverlays.delete(node);
  }

  // Clear all weak-set memberships
  readMessages.delete(node);
  userMsgCleaned.delete(node);
  processedSearchResultCards.delete(node);
  nodeStates.delete(node);
  removePricingContribution(node);
  refreshSessionTotalDisplayInline();

  // Remove all associated hosts and wrapper
  removeAllMessageHosts(node);
}

/**
 * Dispose overlays whose message nodes are no longer in the document.
 * Safe to call during URL transitions — only removes truly detached nodes.
 */
export function disposeDetachedMessageOverlays() {
  for (const [node] of messageOverlays) {
    if (!document.contains(node)) {
      disposeMessageNode(node);
    }
  }
}

function normalizeSearchKeyPart(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function getSearchRequestKey(query, runId, purpose, sourceType) {
  const baseKey = runId ? `${runId}\n${normalizeSearchKeyPart(query)}` : normalizeSearchKeyPart(query);
  const normalizedPurpose = normalizeSearchKeyPart(purpose);
  const normalizedSourceType = normalizeSearchKeyPart(sourceType);
  if (!normalizedPurpose && !normalizedSourceType) {
    return baseKey;
  }
  return [baseKey, normalizedPurpose, normalizedSourceType].join("\n");
}

function getNodeState(node) {
  let s = nodeStates.get(node);
  if (!s) {
    s = {};
    nodeStates.set(node, s);
  }
  return s;
}

/**
 * Process a single message node — the main per-node logic.
 *
 * @param {Element} node
 * @param {number} [nodeIndex=-1]
 * @param {Element[]|null} [nodes=null]
 * @param {{latestAssistantNode?: Element|null, absoluteLastNode?: Element|null}} [context]
 */
export function processMessageNode(node, nodeIndex = -1, nodes = null, context = null) {
  if (!node || node.closest("#bds-root")) {
    return;
  }

  reconcileMessageHost(node);

  if (nodeIndex === -1 || !nodes) {
    const collected = collectMessageNodes();
    nodeIndex = collected.indexOf(node);
    nodes = collected;
  }

  // Resolve cached context for isMessageFinished / isLatestAssistant
  const cachedIsLatestAssistant = context ? context.latestAssistantNode === node : null;
  const cachedSystemGenerating = context ? context.systemGenerating : null;

  // Inject Run buttons into any Python/JS/Lua/Ruby code blocks in this message
  injectPythonRunButtons(node);
  injectJavaScriptRunButtons(node);
  injectLuaRunButtons(node);
  injectRubyRunButtons(node);
  injectCodeBlockCollapse(node);
  injectDynamicTableFeatures(node);
  injectSelectionCheckbox(node);
  injectBookmarkButton(node);
  handleReasoningBlockCollapse(node);

  // `plain` drives everything that measures or speaks the text (change hash, RTL
  // detection, token/price accounting, read-aloud). `rich` keeps already-rendered
  // KaTeX/mermaid markup and is fed only to the overlay, which re-renders it.
  // Flattening rich output for the overlay duplicated every formula and leaked
  // mermaid's stylesheet (#169, #170); letting that markup reach the measuring
  // consumers inflated token counts and made read-aloud recite it verbatim.
  const { plain: rawText, rich: richText } = extractMessageTexts(node);
  if (!rawText.trim()) {
    return;
  }

  const role = detectMessageRole(node);
  processMessageTimestamp(node, role, nodeIndex, nodes);
  const stateData = getNodeState(node);

  // --- USER MESSAGE: strip <BetterDeepSeek> system prompt from view ---
  if (role === "user") {
    const rawUserText = rawText;
    stripBdsTagsFromUserMessage(node);

    function mountMcpResultOverlay(node, stateData, newBlocks) {
      const existing = messageOverlays.get(node);
      if (existing) {
        existing.props.blocks = newBlocks;
      } else {
        const host = getOrCreateHost(node, "bds-overlay-host");
        removeStaleMessageOverlays(host);
        const props = $state({ text: "", blocks: newBlocks, loading: false });
        const component = mount(MessageOverlay, { target: host, props });
        messageOverlays.set(node, { component, props, host });
      }
      syncVisibilityState(node, false, stateData, true);
    }

    // --- MCP RESULT CARD (USER) — new file-based format ---
    if (rawUserText.includes("[BDS:AUTO_MCP_RESULT]")) {
      const jsonMatch = rawUserText.match(/\[BDS:AUTO_MCP_RESULT\]\s*([\s\S]*?)\s*\[\/BDS:AUTO_MCP_RESULT\]/);
      if (jsonMatch) {
        let parsedData = { serverName: "", toolName: "", args: "{}", content: "" };
        try {
          const data = JSON.parse(jsonMatch[1].trim());
          parsedData = {
            serverName: data.serverName || data.serverUrl || "",
            toolName: data.toolName || "",
            args: JSON.stringify(data.args || {}),
            content: data.content || ""
          };
        } catch (e) {
          console.error("[BDS:AUTO_MCP_RESULT] Failed to parse JSON:", e);
        }

        stateData.hasControlTags = true;
        stateData.mcpResultBlock = {
          name: "auto:mcp_result",
          attrs: { serverName: parsedData.serverName, toolName: parsedData.toolName, args: parsedData.args },
          content: parsedData.content
        };

        mountMcpResultOverlay(node, stateData, [stateData.mcpResultBlock]);
      }
    } else if (rawUserText.includes("[BDS:AUTO_MCP_ERROR]")) {
      const jsonMatch = rawUserText.match(/\[BDS:AUTO_MCP_ERROR\]\s*([\s\S]*?)\s*\[\/BDS:AUTO_MCP_ERROR\]/);
      if (jsonMatch) {
        let parsedData = { serverName: "", toolName: "", args: "{}", error: "" };
        try {
          const data = JSON.parse(jsonMatch[1].trim());
          parsedData = {
            serverName: data.serverName || data.serverUrl || "",
            toolName: data.toolName || "",
            args: JSON.stringify(data.args || {}),
            error: data.error || "",
          };
        } catch (e) {
          console.error("[BDS:AUTO_MCP_ERROR] Failed to parse JSON:", e);
        }

        stateData.hasControlTags = true;
        const errorBlock = {
          name: "auto:mcp_error",
          attrs: { serverName: parsedData.serverName, toolName: parsedData.toolName, args: parsedData.args },
          content: parsedData.error,
        };

        mountMcpResultOverlay(node, stateData, [errorBlock]);
      }
    } else {
      // --- MCP RESULT CARD (USER) — legacy format <BDS:AUTO:MCP_RESULT> ---
      const mcpResultPattern = /(?:<|&lt;)BDS:AUTO:MCP_RESULT\s+((?:[^>"']+|"[^"]*"|'[^']*')*)\s*(?:>|&gt;)([\s\S]*?)(?:<|&lt;)\/BDS:AUTO:MCP_RESULT(?:>|&gt;)/i;
      const mcpResultMatch = mcpResultPattern.test(rawUserText) ? rawUserText.match(mcpResultPattern) : null;

      if (mcpResultMatch) {
        const attrsRaw = mcpResultMatch[1];
        const mcpContent = (mcpResultMatch[2] || "").trim();
        const serverMatch = attrsRaw.match(/serverName\s*=\s*"([^"]*)"/);
        const toolMatch = attrsRaw.match(/toolName\s*=\s*"([^"]*)"/);
        const argsMatch = attrsRaw.match(/args\s*=\s*'([^']*)'/);

        const attrs = {
          serverName: serverMatch ? serverMatch[1] : "",
          toolName: toolMatch ? toolMatch[1] : "",
          args: argsMatch ? argsMatch[1] : ""
        };

        stateData.hasControlTags = true;
        stateData.mcpResultBlock = { name: "auto:mcp_result", attrs, content: mcpContent };

        mountMcpResultOverlay(node, stateData, [stateData.mcpResultBlock]);
      } else if (stateData.mcpResultBlock) {
        mountMcpResultOverlay(node, stateData, [stateData.mcpResultBlock]);
      }
    }

    // --- CODE RUNNER RESULT CARD (USER) ---
    if (rawUserText.includes("[BDS:AUTO] Code Runner Result")) {
      const match = rawUserText.match(/\[BDS:AUTO\] Code Runner Result \(([^)]+)\)\s+Status: ([^\n]+)\s+Output:\s+(?:```text\n|```)?([\s\S]*?)(?:\n```)?\s*(?:<\/BetterDeepSeek>|$)/i);
      if (match) {
        stateData.hasControlTags = true;
        const language = match[1];
        const status = match[2];
        const output = match[3];

        const existing = messageOverlays.get(node);
        const newBlocks = [{
          name: "auto_code_result",
          attrs: { language, status },
          content: output
        }];

        if (existing) {
          existing.props.blocks = newBlocks;
        } else {
          const host = getOrCreateHost(node, "bds-overlay-host");
          removeStaleMessageOverlays(host);
          const props = $state({ text: "", blocks: newBlocks, loading: false });
          const component = mount(MessageOverlay, { target: host, props });
          messageOverlays.set(node, { component, props, host });
        }
        syncVisibilityState(node, false, stateData, true);
      }
    }

    // --- SEARCH RESULT CARD (USER) ---
    if (rawUserText.includes("[BDS:AUTO] Search Result for:")) {
      const queryMatch = rawUserText.match(/\[BDS:AUTO\] Search Result for:\s*(.+?)(?:\n|$)/);
      const query = queryMatch ? queryMatch[1].trim() : "";

      const jsonMatch = rawUserText.match(/\[BDS:AUTO_SEARCH_RESULT\]\s*([\s\S]*?)\s*\[\/BDS:AUTO_SEARCH_RESULT\]/);
      if (jsonMatch) {
        let parsedCount = "0";
        let parsedDeepFetch = "0";
        let parsedProvider = "";
        let parsedLowConfidence = false;
        let parsedResults = "[]";
        try {
          const data = JSON.parse(jsonMatch[1].trim());
          parsedResults = JSON.stringify(data.results || []);
          parsedCount = String(data.count ?? data.results?.length ?? 0);
          parsedDeepFetch = String(data.deepFetch ?? 0);
          parsedProvider = String(data.provider || "");
          parsedLowConfidence = data.lowConfidence === true;
        } catch (e) {
          console.error("[BDS:AUTO_SEARCH_RESULT] Failed to parse JSON:", e);
        }

        if (query && !processedSearchResultCards.has(node)) {
          processedSearchResultCards.add(node);
          stateData.hasControlTags = true;

          const existing = messageOverlays.get(node);
          const newBlocks = [{
            name: "auto_search_result",
            attrs: { query, count: parsedCount, deepFetch: parsedDeepFetch, provider: parsedProvider, lowConfidence: parsedLowConfidence },
            content: parsedResults
          }];

          if (existing) {
            existing.props.blocks = newBlocks;
          } else {
            const host = getOrCreateHost(node, "bds-overlay-host");
            removeStaleMessageOverlays(host);
            const props = $state({ text: "", blocks: newBlocks, loading: false });
            const component = mount(MessageOverlay, { target: host, props });
            messageOverlays.set(node, { component, props, host });
          }
          syncVisibilityState(node, false, stateData, true);
        }
      }
    }

    // --- FILE READ RESULT CARD (USER) ---
    if (rawUserText.includes("[BDS:AUTO_FILE_READ_RESULT]") || rawUserText.includes("[BDS:AUTO] File Read Result for path:") || rawUserText.includes("[BDS:AUTO] File read requested for")) {
      const jsonMatch = rawUserText.match(/\[BDS:AUTO_FILE_READ_RESULT\]\s*([\s\S]*?)\s*\[\/BDS:AUTO_FILE_READ_RESULT\]/);
      let data = null;
      if (jsonMatch) {
        try {
          data = JSON.parse(jsonMatch[1].trim());
        } catch (e) {
          console.error("[BDS:AUTO_FILE_READ_RESULT] Failed to parse JSON:", e);
        }
      }

      if (!data) {
        const pathMatch = rawUserText.match(/\[BDS:AUTO\] File (?:Read Result for path|read requested for):?\s*"([^"]+)"/i);
        const path = pathMatch ? pathMatch[1] : "";
        const isError = rawUserText.includes("was not found");
        data = {
          path,
          fileName: path.split("/").pop() || path,
          linesCount: 0,
          success: !isError,
          error: isError ? "File was not found in the active codebase directory." : "",
          content: ""
        };
      }

      if (data && !processedFileReadResultCards.has(node)) {
        processedFileReadResultCards.add(node);
        stateData.hasControlTags = true;

        const existing = messageOverlays.get(node);
        const newBlocks = [{
          name: "auto_file_read_result",
          attrs: {
            path: data.path || "",
            fileName: data.fileName || data.path || "",
            linesCount: data.linesCount || 0,
            success: data.success !== false,
            error: data.error || "",
          },
          content: data.content || ""
        }];

        if (existing) {
          existing.props.blocks = newBlocks;
        } else {
          const host = getOrCreateHost(node, "bds-overlay-host");
          removeStaleMessageOverlays(host);
          const props = $state({ text: "", blocks: newBlocks, loading: false });
          const component = mount(MessageOverlay, { target: host, props });
          messageOverlays.set(node, { component, props, host });
        }
        syncVisibilityState(node, false, stateData, true);
      }
    }

    // --- DIRECTORY SEARCH RESULT CARD (USER) ---
    if (rawUserText.includes("[BDS:AUTO_DIR_SEARCH_RESULT]") || rawUserText.includes("[BDS:AUTO] Codebase Search Results for:") || rawUserText.includes("[BDS:AUTO] Directory search requested for")) {
      const jsonMatch = rawUserText.match(/\[BDS:AUTO_DIR_SEARCH_RESULT\]\s*([\s\S]*?)\s*\[\/BDS:AUTO_DIR_SEARCH_RESULT\]/);
      let data = null;
      if (jsonMatch) {
        try {
          data = JSON.parse(jsonMatch[1].trim());
        } catch (e) {
          console.error("[BDS:AUTO_DIR_SEARCH_RESULT] Failed to parse JSON:", e);
        }
      }

      if (!data) {
        const queryMatch = rawUserText.match(/\[BDS:AUTO\] (?:Codebase Search Results for|Directory search requested for):\s*"([^"]+)"/i);
        const query = queryMatch ? queryMatch[1] : "";
        const isError = rawUserText.includes("no active directory is linked");
        data = {
          query,
          count: 0,
          results: [],
          error: isError ? "No active directory is linked in DeepCode." : ""
        };
      }

      if (data && !processedDirSearchResultCards.has(node)) {
        processedDirSearchResultCards.add(node);
        stateData.hasControlTags = true;

        const existing = messageOverlays.get(node);
        const newBlocks = [{
          name: "auto_directory_search_result",
          attrs: {
            query: data.query || "",
            count: String(data.count ?? data.results?.length ?? 0),
            error: data.error || "",
          },
          content: typeof data.results === "string" ? data.results : JSON.stringify(data.results || [])
        }];

        if (existing) {
          existing.props.blocks = newBlocks;
        } else {
          const host = getOrCreateHost(node, "bds-overlay-host");
          removeStaleMessageOverlays(host);
          const props = $state({ text: "", blocks: newBlocks, loading: false });
          const component = mount(MessageOverlay, { target: host, props });
          messageOverlays.set(node, { component, props, host });
        }
        syncVisibilityState(node, false, stateData, true);
      }
    }

    // --- DIRECTORY LIST RESULT CARD (USER) ---
    if (rawUserText.includes("[BDS:AUTO_DIR_LIST_RESULT]") || rawUserText.includes("[BDS:AUTO] Directory listing requested for") || rawUserText.includes("[BDS:AUTO] Directory listing for path:")) {
      const jsonMatch = rawUserText.match(/\[BDS:AUTO_DIR_LIST_RESULT\]\s*([\s\S]*?)\s*\[\/BDS:AUTO_DIR_LIST_RESULT\]/);
      let data = null;
      if (jsonMatch) {
        try {
          data = JSON.parse(jsonMatch[1].trim());
        } catch (e) {
          console.error("[BDS:AUTO_DIR_LIST_RESULT] Failed to parse JSON:", e);
        }
      }

      if (!data) {
        const pathMatch = rawUserText.match(/\[BDS:AUTO\] Directory (?:listing requested for|listing for path):\s*"([^"]+)"/i);
        const path = pathMatch ? pathMatch[1] : "";
        const isError = rawUserText.includes("is a file, not a directory") || rawUserText.includes("was not found");
        data = {
          path,
          childCount: 0,
          entries: [],
          error: isError ? "The requested directory could not be listed." : ""
        };
      }

      if (data && !processedDirListResultCards.has(node)) {
        processedDirListResultCards.add(node);
        stateData.hasControlTags = true;

        const existing = messageOverlays.get(node);
        const newBlocks = [{
          name: "auto_dir_list_result",
          attrs: {
            path: data.path || "",
            childCount: String(data.childCount ?? data.entries?.length ?? 0),
            error: data.error || "",
          },
          content: JSON.stringify(data.entries || [])
        }];

        if (existing) {
          existing.props.blocks = newBlocks;
        } else {
          const host = getOrCreateHost(node, "bds-overlay-host");
          removeStaleMessageOverlays(host);
          const props = $state({ text: "", blocks: newBlocks, loading: false });
          const component = mount(MessageOverlay, { target: host, props });
          messageOverlays.set(node, { component, props, host });
        }
        syncVisibilityState(node, false, stateData, true);
      }
    }

    // --- VISUALIZER FEEDBACK CARD (USER) ---
    if (rawUserText.includes("[BDS:VISUALIZER_FEEDBACK]") || rawUserText.includes("<BDS:VISUALIZER_FEEDBACK")) {
      let type = "user_report";
      let reason = "Visualizer Feedback";
      let body = "";

      // Scanned rather than regex-matched: `reason` is free text and may
      // contain `>`, which a `[^>]*` capture truncates at.
      const feedbackTag = scanBdsTagPairs(rawUserText, "visualizer_feedback")
        .find((tag) => tag.paired);
      if (feedbackTag) {
        const attrs = parseTagAttributes(feedbackTag.attrsRaw);
        if (attrs.type !== undefined) type = attrs.type;
        if (attrs.reason !== undefined) reason = attrs.reason;
        body = feedbackTag.body.trim();
      } else {
        const legacyMatch = rawUserText.match(/\[BDS:VISUALIZER_FEEDBACK\]\s*([\s\S]*?)(?:\n\n|\n[A-Z]|$)/i);
        body = legacyMatch ? legacyMatch[1].trim() : rawUserText.replace(/\[BDS:VISUALIZER_FEEDBACK\]/g, "").trim();
        if (body.toLowerCase().includes("runtime error")) {
          type = "runtime_error";
          reason = "Runtime Error";
        }
      }

      stateData.hasControlTags = true;
      const existing = messageOverlays.get(node);
      const newBlocks = [{
        name: "visualizer_feedback",
        attrs: { type, reason },
        content: body
      }];

      if (existing) {
        existing.props.blocks = newBlocks;
      } else {
        const host = getOrCreateHost(node, "bds-overlay-host");
        removeStaleMessageOverlays(host);
        const props = $state({ text: "", blocks: newBlocks, loading: false });
        const component = mount(MessageOverlay, { target: host, props });
        messageOverlays.set(node, { component, props, host });
      }
      syncVisibilityState(node, false, stateData, true);
    }

    if (state.settings.tokenPriceDisplay && !stateData.priceInjected) {
      const modelName = detectModelInline(null);
      
      // Predict if we have a pending injection that isn't in the DOM yet
      let totalUserText = rawUserText;
      if (!totalUserText.includes("<BetterDeepSeek>")) {
        const convId = getCurrentConversationIdInline();
        const pending = state.pricing.pendingInjections.get(convId);
        
        // Match by text content to ensure we don't apply an old injection to a new message
        if (pending && pending.userPrompt && rawUserText.trim() === pending.userPrompt.trim()) {
          if (pending.injectedText) {
            totalUserText = pending.injectedText + "\n\n" + totalUserText;
          }
        }
      }

      const newInputTokens = estimateTokensInline(totalUserText);
      const cacheHitTokens = 0; // We will handle cache hit logic differently or just ignore for user display
      const { inputCost } = calcCostInline(newInputTokens, 0, modelName);
      
      injectPriceUser(node, newInputTokens, inputCost);
      setPricingContribution(node, stateData, "user", newInputTokens, inputCost);
      stateData.priceInjected = true;
    }
    return;
  }

  const isLatestAssistant = role === "assistant" && (
    context ? context.latestAssistantNode === node : isLatestAssistantMessage(node)
  );

  // --- VOICE MODE: DID WE WATCH THIS REPLY ARRIVE? ---
  // Auto-read used to speak whichever reply happened to be last and settled, so
  // simply opening an existing conversation read its final answer aloud. Only a
  // reply that grew — or showed the streaming cursor — while we were watching is
  // worth speaking; a reply rendered from history does neither.
  if (isLatestAssistant) {
    if (stateData.firstRawLength === undefined) {
      stateData.firstRawLength = rawText.length;
    } else if (rawText.length > stateData.firstRawLength) {
      stateData.voiceStreamed = true;
    }
    if (node.querySelector(".ds-cursor") || node.classList.contains("_streaming")) {
      stateData.voiceStreamed = true;
    }
  }

  const now = Date.now();
  if (stateData.lastRawText !== rawText) {
    stateData.lastRawText = rawText;
    stateData.lastUpdateAt = now;
  }

  const timeSinceUpdate = now - (stateData.lastUpdateAt || now);
  const isStalled = timeSinceUpdate > SETTLE_STALL_MS;

  // Fix false positives: a message cannot be completely settled if it's currently mutating
  let isSettled = isMessageFinished(node, cachedIsLatestAssistant, cachedSystemGenerating);
  if (!isStalled) {
    isSettled = false;
  }

  // --- VOICE MODE (AUTO-READ): SELF-ARMED SETTLE RE-CHECK ---
  // `isSettled` is time-based: it can only become true once the text has been
  // quiet for SETTLE_STALL_MS. Scans, however, are mutation-driven, and by
  // definition no mutation arrives once the stream stops — so the scan that
  // would observe the stall never runs, and the response is only read aloud
  // when some unrelated scan (window focus, tab visibility, a settings change)
  // happens to fire. That is why auto-read looks broken until you alt+tab.
  // Arm the re-check here instead of waiting for that accident.
  if (
    !isStalled &&
    role === "assistant" &&
    isLatestAssistant &&
    state.settings.voiceMode &&
    !state.liveMode?.active &&
    !readMessages.has(node)
  ) {
    if (stateData.voiceTimer) clearTimeout(stateData.voiceTimer);
    stateData.voiceTimer = setTimeout(() => {
      stateData.voiceTimer = null;
      // Warm the API message list *after* the stream has stopped. Asking any
      // earlier can snapshot a session that does not contain this reply yet,
      // and `loadAllHistory` caches that snapshot as complete — which would
      // leave auto-read with no id (or the wrong one) for the rest of the
      // session. The re-check below runs right after, so the request still
      // overlaps with it.
      prewarmNativeVoiceTarget(stateData);
      scheduleMessageScan(node);
    }, Math.max(0, SETTLE_STALL_MS - timeSinceUpdate) + SETTLE_RECHECK_MARGIN_MS);
  }

  // Include settlement state in hash so transition to 'finished' triggers a final re-parse
  const signature = simpleHash(rawText + (isSettled ? ":settled" : ":streaming"));
  const shouldForceCloseTags = isSettled && isStalled;

  if (stateData.hash === signature && stateData.forceClosedTags === shouldForceCloseTags) {
    if (role === "assistant") {
      if (stateData.followUpOnly) {
        hideFollowUpTagsInNativeMessage(node);
      }
      syncVisibilityState(node, isLatestAssistant, stateData, isSettled);
    }
    return;
  }
  
  stateData.hash = signature;
  stateData.forceClosedTags = shouldForceCloseTags;

  const parsed = parseBdsMessage(richText, shouldForceCloseTags);
  const preGateBlocks = parsed.renderableBlocks;

  // --- BIDI DIRECTION (issue #181) ---
  // Each block resolves its own direction; nothing is forced on the container.
  applyAutoDirectionToMessage(node);
  // --- AUTO INTERFACES (instant trigger on completion) ---
  // Triggers immediately when the global stop button disappears,
  // which signals that DeepSeek's SSE stream has fired "event: close".
  // Uses isLatestAssistantMessage instead of isAbsoluteLastMessage so a
  // user message after the AI reply doesn't silently block auto tags.
  const autoRequestsAvailable = parsed.autoRequests.webFetch.length > 0 ||
    parsed.autoRequests.githubFetch.length > 0 ||
    parsed.autoRequests.twitterFetch.length > 0 ||
    parsed.autoRequests.youtubeFetch.length > 0 ||
    parsed.autoRequests.searchQueries.length > 0 ||
    parsed.autoRequests.mcpCalls.length > 0 ||
    (parsed.autoRequests.fileRead && parsed.autoRequests.fileRead.length > 0) ||
    (parsed.autoRequests.searchInDirectory && parsed.autoRequests.searchInDirectory.length > 0) ||
    (parsed.autoRequests.dirList && parsed.autoRequests.dirList.length > 0) ||
    (parsed.autoRequests.promptModules && parsed.autoRequests.promptModules.length > 0);
  const currentConversationId = getCurrentConversationIdInline();
  const managedAutoSuppressionRun = getManagedAutoSuppressionRun(parsed, currentConversationId);
  const suppressManagedAuto = Boolean(managedAutoSuppressionRun);

  if (isLatestAssistant && autoRequestsAvailable) {
    // isSystemGenerating() checks for the stop button (square SVG icon).
    // When it's gone, the SSE stream has ended and all tokens are in the DOM.
    const isGenerationDone = !isSystemGenerating();

    if (isGenerationDone) {
      if (!stateData.autoWebFetchesHandled) stateData.autoWebFetchesHandled = new Set();
      if (!stateData.autoGitHubFetchesHandled) stateData.autoGitHubFetchesHandled = new Set();
      if (!stateData.autoTwitterFetchesHandled) stateData.autoTwitterFetchesHandled = new Set();
      if (!stateData.autoYouTubeFetchesHandled) stateData.autoYouTubeFetchesHandled = new Set();
      if (!stateData.autoSearchQueriesHandled) stateData.autoSearchQueriesHandled = new Set();
      if (!stateData.autoMcpCallsHandled) stateData.autoMcpCallsHandled = new Set();
      if (!stateData.autoFileReadsHandled) stateData.autoFileReadsHandled = new Set();
      if (!stateData.autoDirSearchesHandled) stateData.autoDirSearchesHandled = new Set();
      if (!stateData.autoDirListsHandled) stateData.autoDirListsHandled = new Set();

      // Stray AUTO tags are treated as continuation attempts and recovered below.
      for (const url of parsed.autoRequests.webFetch) {
        if (suppressManagedAuto) continue;
        if (!stateData.autoWebFetchesHandled.has(url)) {
          stateData.autoWebFetchesHandled.add(url);
          handleAutoWebFetch(url);
        }
      }

      for (const repoUrl of parsed.autoRequests.githubFetch) {
        if (suppressManagedAuto) continue;
        if (!stateData.autoGitHubFetchesHandled.has(repoUrl)) {
          stateData.autoGitHubFetchesHandled.add(repoUrl);
          handleAutoGitHubFetch(repoUrl);
        }
      }

      for (const tweetUrl of parsed.autoRequests.twitterFetch) {
        if (suppressManagedAuto) continue;
        if (!stateData.autoTwitterFetchesHandled.has(tweetUrl)) {
          stateData.autoTwitterFetchesHandled.add(tweetUrl);
          handleAutoTwitterFetch(tweetUrl);
        }
      }

      for (const videoUrl of parsed.autoRequests.youtubeFetch) {
        if (suppressManagedAuto) continue;
        if (!stateData.autoYouTubeFetchesHandled.has(videoUrl)) {
          stateData.autoYouTubeFetchesHandled.add(videoUrl);
          handleAutoYouTubeFetch(videoUrl);
        }
      }

      for (const { query, deepFetch, runId, purpose, sourceType } of parsed.autoRequests.searchQueries) {
        if (suppressManagedAuto) continue;
        const searchKey = getSearchRequestKey(query, runId, purpose, sourceType);
        if (!stateData.autoSearchQueriesHandled.has(searchKey)) {
          stateData.autoSearchQueriesHandled.add(searchKey);
          if (runId) {
            handleAutoSearchForRun(query, deepFetch, runId, { purpose, sourceType });
          } else {
            handleAutoSearch(query, deepFetch, { purpose, sourceType });
          }
        }
      }

      for (const mcp of parsed.autoRequests.mcpCalls) {
        if (suppressManagedAuto) continue;
        const mcpKey = `${mcp.serverUrl}|${mcp.toolName}|${JSON.stringify(mcp.args)}`;
        if (!stateData.autoMcpCallsHandled.has(mcpKey)) {
          stateData.autoMcpCallsHandled.add(mcpKey);
          handleAutoMcpCall(mcp.serverUrl, mcp.toolName, mcp.args);
        }
      }

      for (const filePath of (parsed.autoRequests.fileRead || [])) {
        if (suppressManagedAuto) continue;
        if (!stateData.autoFileReadsHandled.has(filePath)) {
          stateData.autoFileReadsHandled.add(filePath);
          handleAutoFileRead(filePath);
        }
      }

      for (const queries of (parsed.autoRequests.searchInDirectory || [])) {
        if (suppressManagedAuto) continue;
        if (!stateData.autoDirSearchesHandled.has(queries)) {
          stateData.autoDirSearchesHandled.add(queries);
          handleAutoSearchInDirectory(queries);
        }
      }

      for (const dirPath of (parsed.autoRequests.dirList || [])) {
        if (suppressManagedAuto) continue;
        if (!stateData.autoDirListsHandled.has(dirPath)) {
          stateData.autoDirListsHandled.add(dirPath);
          handleAutoListDir(dirPath);
        }
      }

      // Prompt modules are conversation-scoped, not managed-research scoped —
      // a research run can still ask for the MIDI reference.
      for (const moduleName of (parsed.autoRequests.promptModules || [])) {
        handlePromptModuleRequest(moduleName, currentConversationId);
      }

      if (
        suppressManagedAuto &&
        !parsed.deepResearch.stepDone.length &&
        !stateData.managedAutoContinuationHandled
      ) {
        const handled = handleManagedAutoContinuation(managedAutoSuppressionRun, parsed.visibleText);
        if (handled) {
          stateData.managedAutoContinuationHandled = true;
        }
      }
    } else if (!stateData.autoTimer) {
      stateData.autoTimer = setTimeout(() => {
        stateData.autoTimer = null;
        scheduleMessageScan(node);
      }, 3000);
    }
  }

  // If we are still streaming a tool but aren't stalled yet, schedule a check in case it gets cut off
  if (!isStalled && parsed.isStreamingTool) {
    if (stateData.stallTimer) clearTimeout(stateData.stallTimer);
    stateData.stallTimer = setTimeout(() => {
      scheduleMessageScan(node);
    }, 2600);
  }

  const hasActionableFiles = parsed.createFiles.length > 0;

  const deepResearchEventsAvailable = hasDeepResearchEvents(parsed);
  if (deepResearchEventsAvailable && role === "assistant" && isLatestAssistant) {
    if (!isSystemGenerating()) {
      if (stateData.deepResearchTimer) {
        clearTimeout(stateData.deepResearchTimer);
        stateData.deepResearchTimer = null;
      }
      dispatchDeepResearchEvents(parsed, stateData);
    } else if (!stateData.deepResearchTimer) {
      stateData.deepResearchTimer = setTimeout(() => {
        stateData.deepResearchTimer = null;
        scheduleMessageScan(node);
      }, 3000);
    }
  }
  gateManagedDeepResearchReports(parsed);
  gateSuppressedManagedAutoBlocks(parsed, suppressManagedAuto);

  // --- SYNTHESIZE REPORT for managed deep research ---
  // If we are in the reporting phase and the latest settled assistant message
  // has no report tag, synthesize a report from visible markdown.
  if (isLatestAssistant && isSettled && role === "assistant") {
    const drRuns = state.deepResearch.runs;
    for (const run of drRuns) {
      if (run.execution && run.execution.managed &&
          run.conversationId === currentConversationId &&
          run.execution.reportRequested &&
          run.status === "reporting") {
        const hasReportTag = parsed.deepResearch.reports.length > 0;
        if (!hasReportTag && parsed.visibleText && parsed.visibleText.trim()) {
          const synthesized = trySynthesizeReport(run, parsed.visibleText);
          if (synthesized) {
            // Inject a synthetic renderable block so the UI renders DeepResearchReportCard
            parsed.renderableBlocks.push({
              name: "deep_research_report",
              attrs: { runId: run.id },
              content: parsed.visibleText,
            });
            parsed.containsControlTags = true;
          }
        }
      }
    }
  }

  reindexVisibleTextMarkers(parsed, preGateBlocks);

  // IMMEDIATELY activate longWork state if tag is seen in latest assistant message
  if (isLatestAssistant && (parsed.longWorkOpen || (parsed.isStreamingTool && parsed.streamingTagName === 'long_work'))) {
    if (!state.longWork.active) {
      state.longWork.files.clear();
      state.longWork.active = true;
      state.longWork.lastActivityAt = Date.now();
    }
  }

  // Check if we already have an overlay for this node
  const existing = messageOverlays.get(node);

  if (parsed.memoryWrites.length) {
    upsertMemories(parsed.memoryWrites);
  }

  if (parsed.characterCreates.length) {
    upsertCharacters(parsed.characterCreates);
  }

  if (parsed.skillCreates && parsed.skillCreates.length) {
    upsertSkills(parsed.skillCreates);
  }

  if (role === "assistant") {
    // Store parsing result for syncVisibilityState in WeakMap
    stateData.isStreamingTool = parsed.isStreamingTool;
    stateData.isLongWorkActive = state.longWork.active && !parsed.longWorkClose;
    const followUpOnly = isFollowUpOnlyMessage(parsed);
    stateData.followUpOnly = followUpOnly;
    // Follow-up-only replies keep the native markdown (code blocks, math,
    // highlighting) and get their cards mounted below it instead of an overlay.
    stateData.hasControlTags = parsed.containsControlTags && !followUpOnly;

    syncVisibilityState(node, isLatestAssistant, stateData, isSettled);

    if (followUpOnly) {
      hideFollowUpTagsInNativeMessage(node);
      mountFollowUpHost(node, stateData, parsed.renderableBlocks);
    } else {
      cleanupFollowUpHost(node, stateData);
    }

    const isGenerating = !!node.querySelector('.ds-cursor, ._streaming') || (isLatestAssistant && isSystemGenerating());

    // --- FILE COLLECTION ---
    // During LONG_WORK: ALWAYS buffer files. NEVER emit ZIP here.
    // ZIP emission happens ONLY at finalization below.
    if (parsed.createFiles.length > 0) {
      const inLongWorkContext = state.longWork.active || parsed.longWorkOpen;

      if (inLongWorkContext) {
        if (isLatestAssistant) {
          // LIVE session: buffer files into global state for finalizeLongWork
          collectLongWorkFiles(parsed.createFiles);
          if (isGenerating) {
            state.longWork.lastActivityAt = Date.now();
          }
        }
        // Historical (non-latest) messages: files stay in parsed.createFiles
        // and will be emitted directly at finalization below.
      } else if (!stateData.filesEmitted) {
        // Standalone files (no LONG_WORK context)
        emitStandaloneFiles(node, parsed.createFiles);
        stateData.filesEmitted = true;
      }
    }

    // ZIP emission happens ONLY here, via a single controlled path.
    const shouldFinalize =
      // LIVE: explicit close tag on latest assistant
      (parsed.longWorkClose && isLatestAssistant) ||
      // HISTORICAL: complete LONG_WORK block in a finished, non-latest message
      (parsed.longWorkOpen && parsed.longWorkClose && !isLatestAssistant);

    if (shouldFinalize) {
      const filesToZip = isLatestAssistant && state.longWork.files.size > 0
        ? Array.from(state.longWork.files.entries()).map(([path, content]) => ({ path, content }))
        : parsed.createFiles.map(f => ({ path: f.fileName, content: f.content }));

      // The card is rendered by MessageOverlay at the tag's own position, so the
      // block carries the packaged files rather than a host receiving a mount.
      // The ZIP is built once per message and cached: the scan runs on every DOM
      // mutation, and re-deflating every file on each pass is pure waste.
      const longWorkBlock = parsed.renderableBlocks.find((b) => b.name === "long_work");
      if (longWorkBlock && filesToZip.length > 0) {
        if (!stateData.longWorkZip) {
          stateData.longWorkZip = {
            fileName: `better-deepseek-${buildTimestamp()}.zip`,
            blob: buildZip(filesToZip),
          };
        }
        longWorkBlock.files = filesToZip;
        longWorkBlock.fileName = stateData.longWorkZip.fileName;
        longWorkBlock.blob = stateData.longWorkZip.blob;
      }

      const needsEmit =
        !stateData.longWorkClosed ||
        stateData.lastFinalizedCount !== filesToZip.length;

      if (needsEmit && filesToZip.length > 0) {
        stateData.longWorkClosed = true;
        stateData.lastFinalizedCount = filesToZip.length;

        if (isLatestAssistant) {
          state.longWork.active = false;
          state.longWork.lastActivityAt = 0;
          // Do NOT clear state.longWork.files here! Let them persist 
          // to handle any DOM re-renders until the next LONG_WORK starts.
        }
        stateData.filesEmitted = true;
      }
    }

    const isAbsLast = context ? context.absoluteLastNode === node : isAbsoluteLastMessage(node);
    // The previous conversation's panel stays in state until the URL watcher runs.
    // Let destination questions replace it, but do not reopen the same old question.
    const questionKey = JSON.stringify(parsed.askQuestions);
    const activeQuestionsAreFromAnotherConversation =
      state.activeQuestions && state.activeQuestionsUrl && state.activeQuestionsUrl !== location.href;
    const questionBelongsToAnotherConversation =
      stateData.questionOwnerUrl && stateData.questionOwnerUrl !== location.href &&
      stateData.questionOwnerKey === questionKey;
    if ((!state.activeQuestions || activeQuestionsAreFromAnotherConversation) &&
        !questionBelongsToAnotherConversation && !isSystemGenerating() &&
        parsed.askQuestions.length > 0 && isLatestAssistant && isAbsLast) {
      stateData.questionOwnerUrl = location.href;
      stateData.questionOwnerKey = questionKey;
      state.activeQuestions = parsed.askQuestions;
      state.activeQuestionsUrl = location.href;
      window.dispatchEvent(new CustomEvent('bds-ask-questions', { 
        detail: { 
          questions: parsed.askQuestions,
          messageNode: node
        } 
      }));
    }

    // TAG-DRIVEN INTERFACE LOCK
    const isCurrentlyLoading = parsed.isStreamingTool || stateData.isLongWorkActive;
    const hasTags = !followUpOnly && (parsed.containsControlTags || isCurrentlyLoading);

    if (hasTags) {
      // Ensure a stable loading index for this message
      if (!stateData.loadingIndex) {
        stateData.loadingIndex = Math.floor(Math.random() * 4) + 1;
      }
      const loadingIndex = stateData.loadingIndex;
      
      const newText = isCurrentlyLoading ? (parsed.visibleText || "") : parsed.visibleText;
      const newBlocks = isCurrentlyLoading ? [] : parsed.renderableBlocks;
      const isLoading = isCurrentlyLoading;

      if (existing) {
        // Update reactive props instead of remounting
        existing.props.text = newText;
        existing.props.blocks = newBlocks;
        existing.props.loading = isLoading;
        existing.props.loadingIndex = loadingIndex;
      } else {
        const host = getOrCreateHost(node, "bds-overlay-host");
        removeStaleMessageOverlays(host);
        
        // Copy DeepSeek's markdown computed styles so the overlay matches
        matchNativeStyles(node, host);
        
        // Create reactive props object
        const props = $state({
          text: newText,
          blocks: newBlocks,
          loading: isLoading,
          loadingIndex: loadingIndex,
        });

        const component = mount(MessageOverlay, {
          target: host,
          props
        });
        
        messageOverlays.set(node, { component, props });
      }

      // Visibility is managed by syncVisibilityState so native thinking UI can
      // stay mounted while the sanitized overlay handles tagged content.
      stateData.overlayActive = true;
    } else if (stateData.overlayActive) {
      // Cleanup if tags were removed
      if (existing) {
        unmount(existing.component);
        messageOverlays.delete(node);
      }
      
      stateData.overlayActive = false;
      
      // Remove only the overlay host; preserve file/tool hosts (ZIP cards, etc.)
      removeMessageHost(node, "bds-overlay-host");
    }
  }
}

function hasAnyAutoRequest(parsed) {
  return Boolean(
    parsed?.autoRequests?.webFetch?.length ||
    parsed?.autoRequests?.githubFetch?.length ||
    parsed?.autoRequests?.twitterFetch?.length ||
    parsed?.autoRequests?.youtubeFetch?.length ||
    parsed?.autoRequests?.searchQueries?.length ||
    parsed?.autoRequests?.mcpCalls?.length
  );
}

function isActiveManagedRun(run) {
  return Boolean(
    run?.execution?.managed &&
    run.status !== "complete" &&
    run.status !== "cancelled"
  );
}

function getManagedAutoSuppressionRun(parsed, conversationId) {
  if (!hasAnyAutoRequest(parsed)) return null;

  const activeConversationRun = state.deepResearch.runs.find(
    (run) => run.conversationId === conversationId && isActiveManagedRun(run),
  );
  if (activeConversationRun) return activeConversationRun;

  for (const { runId } of parsed.autoRequests.searchQueries || []) {
    if (!runId || !isManagedRunActive(runId)) continue;
    const run = state.deepResearch.runs.find((item) => item.id === runId);
    if (run && isActiveManagedRun(run)) return run;
  }

  return null;
}

function gateSuppressedManagedAutoBlocks(parsed, shouldSuppress) {
  if (!shouldSuppress || !parsed?.renderableBlocks?.length) return;

  parsed.renderableBlocks = parsed.renderableBlocks.filter((block) =>
    block.name !== "auto:search" &&
    block.name !== "auto:request_web_fetch" &&
    block.name !== "auto:request_github_fetch"
  );
}

function reindexVisibleTextMarkers(parsed, preGateBlocks) {
  if (!parsed.visibleText || !/\x00BLOCK:\d+\x00/.test(parsed.visibleText)) return;
  // WARNING: preGateBlocks must be captured before any gating/synthesis mutates
  // parsed.renderableBlocks. Do NOT shallow-clone blocks between capture and
  // this call — preGateBlocks.indexOf(block) relies on object identity.
  const indexMap = new Map();
  for (let newIdx = 0; newIdx < parsed.renderableBlocks.length; newIdx++) {
    const block = parsed.renderableBlocks[newIdx];
    const oldIdx = preGateBlocks.indexOf(block);
    if (oldIdx !== -1) indexMap.set(oldIdx, newIdx);
  }
  parsed.visibleText = parsed.visibleText.replace(
    /\x00BLOCK:(\d+)\x00/g,
    (_, idxStr) => {
      const newIdx = indexMap.get(parseInt(idxStr, 10));
      return newIdx !== undefined ? `\x00BLOCK:${newIdx}\x00` : '';
    }
  );
}

function gateManagedDeepResearchReports(parsed) {
  if (!parsed?.renderableBlocks?.length) return;

  parsed.renderableBlocks = parsed.renderableBlocks.filter((block) => {
    if (block.name !== "deep_research_report") return true;

    const runId = block.attrs?.runId || block.attrs?.runid || "";
    const run = state.deepResearch.runs.find((item) => item.id === runId);
    if (!run?.execution?.managed) return true;
    if (run.status === "complete") return true;

    const steps = run.execution.steps || [];
    const stepsComplete = steps.every((step) => step.status === "complete");
    return Boolean(run.execution.reportRequested && stepsComplete);
  });
}

function hasDeepResearchEvents(parsed) {
  const data = parsed && parsed.deepResearch;
  if (!data) return false;

  return (
    data.plans.length > 0 ||
    data.statuses.length > 0 ||
    data.reports.length > 0 ||
    data.stepDone.length > 0
  );
}

/**
 * Read computed font/color styles from DeepSeek's native .ds-markdown
 * and apply them as inline styles on the overlay host so the overlay
 * visually matches the surrounding message text.
 */
function matchNativeStyles(node, host) {
  const allMd = node.querySelectorAll('.ds-markdown, [class*="markdown"]');
  let md = null;
  for (const el of allMd) {
    if (!el.closest('.bds-host-wrapper') && !el.closest('#bds-root')) {
      md = el;
      break;
    }
  }
  if (!md) return;
  const cs = getComputedStyle(md);
  host.style.fontFamily = cs.fontFamily;
  host.style.fontSize = cs.fontSize;
  host.style.lineHeight = cs.lineHeight;
  host.style.fontWeight = cs.fontWeight;
  host.style.letterSpacing = cs.letterSpacing;
  host.style.color = cs.color;
}

function removeStaleMessageOverlays(host) {
  for (const overlay of host.querySelectorAll(".bds-message-overlay")) {
    overlay.remove();
  }
}

const FOLLOW_UP_TAG_RE = /(?:<|&lt;)BDS:follow_?up\b[\s\S]*?(?:\/>|(?:<|&lt;)\/BDS:follow_?up(?:>|&gt;))/gi;
const FOLLOW_UP_TAG_START_RE = /BDS:follow_?up/i;

/**
 * True when the only BDS markup in a reply is follow-up suggestion tag(s):
 * the body needs no re-render, so the native markdown can stay visible and
 * only the suggestion cards are mounted below it.
 */
function isFollowUpOnlyMessage(parsed) {
  if (!parsed || !parsed.containsControlTags) return false;
  if (parsed.hasNonFollowUpControlTags) return false;
  if (parsed.isStreamingTool || parsed.longWorkOpen || parsed.longWorkClose) return false;

  const blocks = Array.isArray(parsed.renderableBlocks) ? parsed.renderableBlocks : [];
  if (blocks.length === 0 || blocks.some((block) => block?.name !== "follow_up")) return false;

  if (
    parsed.createFiles?.length ||
    parsed.memoryWrites?.length ||
    parsed.characterCreates?.length ||
    parsed.skillCreates?.length ||
    parsed.askQuestions?.length
  ) {
    return false;
  }
  const dr = parsed.deepResearch;
  if (dr && (dr.plans?.length || dr.statuses?.length || dr.reports?.length || dr.stepDone?.length)) {
    return false;
  }
  const auto = parsed.autoRequests;
  if (auto && Object.values(auto).some((list) => Array.isArray(list) && list.length > 0)) {
    return false;
  }
  return true;
}

/**
 * Wrap the tag portions of a container's text nodes in hidden spans. Text
 * content is preserved (only the DOM shape changes) so message hashing and
 * parsing stay stable across rescans.
 */
function hideFollowUpTagRanges(container) {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, null, false);
  const nodes = [];
  let full = "";
  while (walker.nextNode()) {
    const node = walker.currentNode;
    const value = node.nodeValue || "";
    nodes.push({ node, start: full.length, end: full.length + value.length });
    full += value;
  }
  if (!FOLLOW_UP_TAG_START_RE.test(full)) return false;

  const ranges = [];
  FOLLOW_UP_TAG_RE.lastIndex = 0;
  let match;
  while ((match = FOLLOW_UP_TAG_RE.exec(full)) !== null) {
    ranges.push([match.index, match.index + match[0].length]);
  }
  if (ranges.length === 0) {
    const start = full.search(/<BDS:follow_?up/i);
    if (start !== -1) ranges.push([start, full.length]);
  }
  if (ranges.length === 0) return false;

  let changed = false;
  for (const { node, start, end } of nodes) {
    if (node.parentElement?.closest?.(".bds-followup-tag-hidden")) continue;
    const localRanges = [];
    for (const [rangeStart, rangeEnd] of ranges) {
      const from = Math.max(rangeStart, start) - start;
      const to = Math.min(rangeEnd, end) - start;
      if (to > from) localRanges.push([from, to]);
    }
    if (localRanges.length === 0) continue;
    localRanges.sort((a, b) => a[0] - b[0]);

    const value = node.nodeValue || "";
    const fragment = document.createDocumentFragment();
    let cursor = 0;
    for (const [from, to] of localRanges) {
      if (from > cursor) {
        fragment.appendChild(document.createTextNode(value.slice(cursor, from)));
      }
      const span = document.createElement("span");
      span.className = "bds-followup-tag-hidden";
      span.textContent = value.slice(from, to);
      fragment.appendChild(span);
      cursor = to;
    }
    if (cursor < value.length) {
      fragment.appendChild(document.createTextNode(value.slice(cursor)));
    }
    if (node.parentNode) {
      node.parentNode.replaceChild(fragment, node);
      changed = true;
    }
  }
  return changed;
}

/**
 * Keep the native markdown visible for follow-up-only replies and hide the raw
 * tag text in it without removing the characters from the DOM.
 */
function hideFollowUpTagsInNativeMessage(node) {
  const containers = [];
  for (const el of node.querySelectorAll(".ds-markdown")) {
    if (el.closest(".bds-host-wrapper") || el.closest("#bds-root") || el.closest(".bds-message-overlay")) {
      continue;
    }
    if (el.closest(".ds-think-content") || el.closest('div[class*="think"]')) continue;
    containers.push(el);
  }
  if (containers.length === 0) return;

  withObserverPaused(() => {
    for (const container of containers) {
      if (!FOLLOW_UP_TAG_START_RE.test(container.textContent || "")) continue;
      let touched = false;
      const blocks = container.querySelectorAll(
        "p, li, h1, h2, h3, h4, h5, h6, blockquote, td, th"
      );
      for (const block of blocks) {
        if (block.classList.contains("bds-followup-tag-hidden")) continue;
        if (!FOLLOW_UP_TAG_START_RE.test(block.textContent || "")) continue;
        if (!cleanBdsString(block.textContent || "")) {
          block.classList.add("bds-followup-tag-hidden");
          touched = true;
        } else if (hideFollowUpTagRanges(block)) {
          touched = true;
        }
      }
      if (!touched && !container.querySelector(".bds-followup-tag-hidden")) {
        hideFollowUpTagRanges(container);
      }
    }
  });
}

function mountFollowUpHost(node, stateData, blocks) {
  const followUps = (blocks || []).filter((block) => block && block.name === "follow_up");
  if (followUps.length === 0) {
    cleanupFollowUpHost(node, stateData);
    return;
  }
  const signature = simpleHash(JSON.stringify(followUps.map((block) => ({
    attrs: block.attrs || null,
    content: block.content || "",
  }))));
  if (
    stateData.followUpComponent &&
    stateData.followUpSignature === signature &&
    stateData.followUpHost?.isConnected
  ) {
    return;
  }

  const host = getOrCreateHost(node, "bds-followup-host");
  if (stateData.followUpComponent) {
    try { unmount(stateData.followUpComponent); } catch (e) { /* already unmounted */ }
    stateData.followUpComponent = null;
  }
  matchNativeStyles(node, host);
  const props = $state({
    blocks: followUps.map((block) => ({
      name: block.name,
      attrs: block.attrs,
      content: block.content,
    })),
  });
  const component = mount(FollowUpHost, { target: host, props });
  stateData.followUpComponent = component;
  stateData.followUpHost = host;
  stateData.followUpSignature = signature;
}

function cleanupFollowUpHost(node, stateData) {
  if (stateData?.followUpComponent) {
    try { unmount(stateData.followUpComponent); } catch (e) { /* already unmounted */ }
    stateData.followUpComponent = null;
  }
  if (stateData) {
    stateData.followUpHost = null;
    stateData.followUpSignature = null;
  }
  removeMessageHost(node, "bds-followup-host");
}

function dispatchDeepResearchEvents(parsed, stateData) {
  const data = parsed && parsed.deepResearch;
  if (!data) return;

  if (!hasDeepResearchEvents(parsed)) return;

  const signature = simpleHash(JSON.stringify(data));
  if (stateData.deepResearchSignature === signature) return;
  stateData.deepResearchSignature = signature;

  const conversationId = getCurrentConversationIdInline();

  for (const item of data.plans) {
    window.dispatchEvent(new CustomEvent("bds:deep-research-plan-received", {
      detail: {
        conversationId,
        runId: item.runId,
        plan: item.plan,
        raw: item.raw || "",
        error: item.error || "",
      },
    }));
  }

  for (const item of data.statuses) {
    window.dispatchEvent(new CustomEvent("bds:deep-research-status-received", {
      detail: {
        conversationId,
        runId: item.runId,
        status: item.status,
        raw: item.raw || "",
        error: item.error || "",
      },
    }));
  }

  for (const item of data.reports) {
    window.dispatchEvent(new CustomEvent("bds:deep-research-report-received", {
      detail: {
        conversationId,
        runId: item.runId,
        markdown: item.markdown,
      },
    }));
  }

  for (const item of data.stepDone) {
    window.dispatchEvent(new CustomEvent("bds:deep-research-step-done", {
      detail: {
        conversationId,
        runId: item.runId,
        stepId: item.stepId,
        analysis: item.analysis,
        raw: item.raw || "",
        error: item.error || "",
      },
    }));
  }
}

/**
 * Checks if DeepSeek is currently generating ANY response on the page.
 * Uses the presence of the 'Stop Generation' button as a global indicator.
 *
 * DeepSeek (Aug 2026) hides the stop button while the composer has text even
 * during generation (the send button is shown instead). When the stop button
 * is missing but the composer is non-empty, fall back to the message-level
 * streaming signal — but only within a grace period after generation was
 * actually observed, and only while the latest assistant message is still
 * growing or lacks action buttons.
 */
export function isSystemGenerating() {
  if (typeof document === "undefined") return false;
  const selectors = remoteConfig.getConfig("selectors.stopButton.selectors") || [
    ".ds-icon-stop-circle",
    ".ds-icon-stop",
    'div[role="button"] svg path[d*="M3 3h10v10H3z"]',
    'div[role="button"] svg path[d*="M6 6h12v12H6z"]',
    'div[role="button"] svg path[d*="M2 4.88"]',
  ]
  const selectorStr = (Array.isArray(selectors) ? selectors : [selectors]).join(", ")
  if (document.querySelector(selectorStr)) {
    lastGeneratingSeenAt = Date.now()
    return true
  }

  const editor = findChatEditor()
  if (!editor) return false
  const tagName = String(editor.tagName || "").toLowerCase()
  const editorText = (tagName === "textarea" || tagName === "input") ? (editor.value || "") : (editor.textContent || "")
  if (!editorText.trim()) return false

  // The stop button is hidden while the composer has text. Only trust the
  // message-level signal when generation was observed recently.
  if (Date.now() - lastGeneratingSeenAt > GENERATING_GRACE_MS) return false

  const latestAssistant = findLatestAssistantMessageNode()
  if (!latestAssistant) return false
  if (latestAssistant.querySelector(".ds-cursor") || latestAssistant.classList.contains("_streaming")) {
    lastGeneratingSeenAt = Date.now()
    return true
  }
  if (latestAssistant.querySelector('div[role="button"] svg, .ds-icon-copy, .ds-icon-regenerate, .ds-icon-share')) return false

  // No action buttons yet: treat the response as streaming while its text
  // keeps growing, and for a short idle window after the last growth. The
  // first evaluation only records the signature (conservative) so a stale
  // message (e.g. a stopped response) is never mistaken for active streaming.
  const text = latestAssistant.textContent || ""
  const sig = text.length + ":" + text.slice(-64)
  if (lastAssistantSig === null) {
    lastAssistantSig = sig
    return false
  }
  if (sig !== lastAssistantSig) {
    lastAssistantSig = sig
    lastAssistantSigAt = Date.now()
    lastGeneratingSeenAt = Date.now()
    return true
  }
  return Date.now() - lastAssistantSigAt <= STREAMING_IDLE_MS
}

/**
 * Checks if a specific message has finished and settled.
 * Settled messages have action buttons (Copy, Regenerate, etc.).
 *
 * @param {Element} node
 * @param {boolean|null} cachedIsLatest - pre-computed latest-assistant result, or null to query
 * @param {boolean|null} cachedGenerating - pre-computed systemGenerating result, or null to query
 */
function isMessageFinished(node, cachedIsLatest = null, cachedGenerating = null) {
  const hasCursor = !!node.querySelector('.ds-cursor');
  const isCurrentlyStreamingClass = node.classList.contains('_streaming');

  // If we see a cursor or the active streaming class, it's NOT finished, regardless of buttons.
  if (hasCursor || isCurrentlyStreamingClass) {
    return false;
  }

  const generating = cachedGenerating ?? isSystemGenerating();

  // If the system is no longer generating globally, it's definitely done.
  if (!generating) {
    return true;
  }

  // If the system IS generating, this specific message might still be finished
  // (e.g. it's an earlier message in the session).
  // We look for action buttons as a sign of completion.
  const hasFooterButtons = !!node.querySelector('div[role="button"] svg, .ds-icon-copy, .ds-icon-regenerate, .ds-icon-share');

  // Backup check: if it's the latest message and the system is generating, it's usually NOT finished.
  const isLatest = cachedIsLatest ?? isLatestAssistantMessage(node);
  if (isLatest && generating) {
    return false;
  }

  return hasFooterButtons;
}

/**
 * Sync the visibility of the message node based on stored state.
 * Called on every scan to ensure DeepSeek doesn't strip the hidden class.
 */
function syncVisibilityState(node, isLatestAssistant, stateData, isSettled) {
  // IF IT HAS ANY BDS CONTENT, HIDE THE ORIGINAL MARKDOWN PERMANENTLY.
  // The overlay will display the sanitized content. 
  // We hide regardless of whether it is currently generating to prevent leakage in history.
  if (stateData.isStreamingTool || stateData.isLongWorkActive || stateData.hasControlTags) {
    hideMessageNode(node, true);
  } else {
    hideMessageNode(node, false);
  }

  // --- VOICE OUTPUT (TTS) ---
  if (
    isLatestAssistant &&
    isSettled &&
    state.settings.voiceMode &&
    !state.liveMode?.active &&
    !readMessages.has(node)
  ) {
    if (stateData.voiceStreamed) {
      readMessages.add(node);
      devLog("Voice", "auto-read fired", {
        chars: (stateData.lastRawText || "").length,
        nativeVoice: state.settings.nativeVoice,
        support: describeNativeVoiceSupport(),
        sessionId: getCurrentConversationIdInline(),
        href: location.href,
      });
      playVoiceResponse(stateData.lastRawText);
    } else if (!stateData.voiceSkipLogged) {
      // Already complete when we first saw it, so it came from history rather
      // than from a generation in this page. Logged once so a read that never
      // happens is not a mystery.
      stateData.voiceSkipLogged = true;
      devLog("Voice", "auto-read skipped: reply was already complete when first seen");
    }
  }

  // --- TOKEN PRICE DISPLAY (assistant messages) ---
  if (isSettled && state.settings.tokenPriceDisplay && !stateData.priceInjected) {
    stateData.priceInjected = true;
    const modelName = detectModelInline(null);
    const visibleText = stateData.lastRawText || "";
    const thinkingText = extractThinkingTextInline(node);
    const totalText = visibleText + thinkingText;
    const outputTokens = estimateTokensInline(totalText);
    const { outputCost } = calcCostInline(0, outputTokens, modelName);
    
    injectPriceAssistant(node, outputTokens, outputCost);
    setPricingContribution(node, stateData, "assistant", outputTokens, outputCost);
  }
}

/**
 * Give every block of a native message its own direction (issue #181).
 *
 * Covers the markdown container of the message itself and of its thinking
 * block, so a Persian reply is right-aligned even when no overlay is mounted.
 * Containers rendered by the extension are skipped — the overlay applies the
 * same pass to its own markdown.
 */
function applyAutoDirectionToMessage(node) {
  const containers = node.querySelectorAll('.ds-markdown, [class*="markdown"]');

  for (const container of containers) {
    if (container.closest('.ds-cursor')) continue;
    if (container.closest('.bds-host-wrapper') || container.closest('#bds-root')) continue;

    applyAutoDirection(container);
  }
}
/**
 * Read a reply aloud, preferring DeepSeek's own voice.
 *
 * The native path is tried first when enabled and supported, and any failure
 * (no ticket, unsupported language, stream error, no WebCodecs) falls back to
 * the Web Speech API — so auto-read always speaks, just with a worse voice.
 */
function playVoiceResponse(text) {
  // Supersedes whatever is speaking. Bumping the epoch first also invalidates
  // any native attempt still negotiating: its own teardown settles it as
  // `{ok: false, reason: "stopped"}`, which must not be read as a failure and
  // answered with Web Speech on top of the read that just started.
  const epoch = cancelVoicePlayback();

  const blocked = nativeVoiceBlockReason(text);
  if (blocked) {
    devLog("Voice", `auto-read: Web Speech — native unavailable (${blocked})`);
    playVoiceResponseWithWebSpeech(text, epoch);
    return;
  }

  const target = resolveNativeVoiceTarget();
  if (target) {
    devLog("Voice", "auto-read: native", target);
    speakNativeWithFallback(target, text, epoch);
    return;
  }

  // No API message id (yet). The pre-warm normally beat us here; give a slow
  // round-trip a short grace, then settle for Web Speech rather than staying
  // silent any longer.
  devLog("Voice", `auto-read: no message id yet (${describeCachedMessages()}), waiting ${NATIVE_TARGET_GRACE_MS}ms`);
  withGrace(loadAllHistory(), NATIVE_TARGET_GRACE_MS)
    .then(() => {
      if (epoch !== voiceEpoch) return;
      const late = resolveNativeVoiceTarget();
      if (late) {
        devLog("Voice", "auto-read: native (id arrived late)", late);
        speakNativeWithFallback(late, text, epoch);
      } else {
        devLog("Voice", "auto-read: Web Speech — no message id arrived");
        playVoiceResponseWithWebSpeech(text, epoch);
      }
    })
    .catch((error) => {
      if (epoch !== voiceEpoch) return;
      devLog("Voice", "auto-read: Web Speech — id lookup failed:", error);
      playVoiceResponseWithWebSpeech(text, epoch);
    });
}

/**
 * Silence whatever is speaking — DeepSeek's own stream and Web Speech alike —
 * and invalidate every attempt still in flight.
 *
 * @returns {number} the new epoch, for callers that must re-check it later.
 */
function cancelVoicePlayback() {
  voiceEpoch += 1;
  stopNativeSpeech();
  try { window.speechSynthesis?.cancel(); } catch { /* no Web Speech here */ }
  return voiceEpoch;
}

/**
 * Stop auto-read playback because the user left the conversation.
 *
 * A reply being read aloud belongs to the chat it came from; carrying it into
 * the next chat is never what the reader wanted.
 */
export function stopVoicePlayback() {
  cancelVoicePlayback();
  if (state.settings.voiceMode) {
    devLog("Voice", "stopVoicePlayback: the conversation changed");
  }
}

/**
 * Why native synthesis is not an option for this reply, or `null` when it is.
 * One function so the reason can be logged verbatim instead of guessed at.
 */
function nativeVoiceBlockReason(text) {
  if (state.settings.nativeVoice === false) return "setting turned off";
  if (hasBdsTags(text)) return "reply contains BDS tags";
  if (!isNativeVoiceSupported()) {
    return `browser cannot decode opus (${describeNativeVoiceSupport()})`;
  }
  return null;
}

/** Name the WebCodecs pieces this browser is missing, for the log. */
function describeNativeVoiceSupport() {
  const missing = [];
  if (typeof window.AudioDecoder !== "function") missing.push("AudioDecoder");
  if (typeof window.AudioContext !== "function") missing.push("AudioContext");
  if (typeof window.WebSocket !== "function") missing.push("WebSocket");
  return missing.length ? `missing ${missing.join(", ")}` : "all present";
}

/** Summarise what the API message cache holds for the current session. */
function describeCachedMessages() {
  const sessionId = getCurrentConversationIdInline();
  const fromStream = state.assistantMessageIds?.get(sessionId);
  if (fromStream) return `stream id: ${fromStream}`;
  const cached = state.chatMessagesBySession?.get(sessionId);
  if (!Array.isArray(cached)) return `cache: none for ${sessionId}`;
  const assistants = cached.filter(
    (message) => String(message?.role || "").toUpperCase() === "ASSISTANT",
  ).length;
  return `cache: ${cached.length} messages, ${assistants} assistant`;
}

/**
 * Try DeepSeek's own voice, and hand the reply to Web Speech if it does not
 * actually produce audio.
 *
 * @param {{sessionId: string, messageId: string}} target
 * @param {string} text
 * @param {number} epoch the playback this attempt belongs to.
 */
function speakNativeWithFallback(target, text, epoch) {
  speakNativeResponse(target)
    .then((result) => {
      if (result.ok) return;
      if (epoch !== voiceEpoch) {
        // Cancelled by us — either a newer reply started or the user left the
        // conversation. Web Speech here would talk over the replacement.
        devLog("Voice", "native cancelled before it played:", result.reason);
        return;
      }
      devLog("Voice", "falling back to Web Speech:", result.reason);
      playVoiceResponseWithWebSpeech(text, epoch);
    })
    .catch((error) => {
      if (epoch !== voiceEpoch) return;
      devLog("Voice", "unexpected failure:", error);
      playVoiceResponseWithWebSpeech(text, epoch);
    });
}

/** Resolve once `promise` settles or `ms` elapses, whichever comes first. */
function withGrace(promise, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    promise.then(done, done);
  });
}

/**
 * Warm the API message list ahead of the read, once per message node.
 *
 * Without this the native path never fires on a fresh session: nothing else in
 * the default configuration asks DeepSeek for the session's messages, so
 * `chatMessagesBySession` stays empty and there is no `message_id` to
 * synthesize. `loadAllHistory` caches its result per session.
 */
function prewarmNativeVoiceTarget(stateData) {
  if (stateData.nativePrewarmed) return;
  if (!shouldPrepareNativeVoice()) return;
  if (resolveNativeVoiceTarget()) return;

  stateData.nativePrewarmed = true;
  devLog("Voice", "prewarming API message ids");
  loadAllHistory().catch((error) => {
    devLog("Voice", "history prewarm failed:", error);
  });
}

function shouldPrepareNativeVoice() {
  return state.settings.nativeVoice !== false && isNativeVoiceSupported();
}

/**
 * Native TTS speaks the message DeepSeek has stored, so a reply carrying BDS
 * tags would have the tags read out verbatim. Those replies stay on Web Speech,
 * which speaks the cleaned visible text instead.
 */
function hasBdsTags(text) {
  return /(?:<|\[)\/?(?:BDS|BetterDeepSeek):/i.test(String(text || ""));
}

/**
 * Resolve the DeepSeek message id to synthesize.
 *
 * Two sources, freshest first:
 *
 *   1. `state.assistantMessageIds` — the id the completion stream reported for
 *      the reply it just generated. Costs nothing and cannot be stale, so it is
 *      the normal path.
 *   2. `state.chatMessagesBySession` — the session's API message list, last
 *      assistant entry. Only populated by export / select-all / the voice
 *      pre-warm, so it is the fallback for a stream that yielded no id.
 *
 * With neither, the caller falls back to Web Speech.
 */
function resolveNativeVoiceTarget() {
  const sessionId = getCurrentConversationIdInline();
  if (!sessionId) return null;

  // Freshest source first: the completion stream reported the id of the reply it
  // just generated. No request, and it cannot be a stale snapshot.
  const fromStream = state.assistantMessageIds?.get(sessionId);
  if (fromStream) return { sessionId, messageId: String(fromStream) };

  const messages = state.chatMessagesBySession?.get(sessionId);
  if (!Array.isArray(messages)) return null;

  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (
      String(message?.role || "").toUpperCase() === "ASSISTANT" &&
      message.message_id
    ) {
      return { sessionId, messageId: String(message.message_id) };
    }
  }
  return null;
}

/**
 * Play voice response using Web Speech Synthesis.
 *
 * @param {string} text
 * @param {number} [epoch] the playback epoch this call belongs to; a call that
 *   lost the race to a newer read (or to a navigation away) stays silent.
 */
function playVoiceResponseWithWebSpeech(text, epoch = voiceEpoch) {
  if (epoch !== voiceEpoch) {
    devLog("Voice", "Web Speech skipped: playback was cancelled");
    return;
  }
  if (typeof window === 'undefined' || !window.speechSynthesis) {
    devLog("Voice", "Web Speech unavailable: no speechSynthesis");
    return;
  }

  const cleanText = cleanTextForSpeech(text);
  if (!cleanText) {
    devLog("Voice", "Web Speech skipped: nothing left to say");
    return;
  }

  const utterance = new SpeechSynthesisUtterance(softenPunctuationForSpeech(cleanText));
  utterance.lang = state.settings.voiceLanguage || navigator.language || 'en-US';
  utterance.rate = 1.05;
  utterance.pitch = 1.0;
  
  // Find best high-quality voice for the language
  const voice = getBestVoice(utterance.lang, state.settings.voiceURI || "");
  if (voice) utterance.voice = voice;

  devLog("Voice", "Web Speech speaking", { lang: utterance.lang, chars: cleanText.length });
  window.speechSynthesis.speak(utterance);
}


/**
 * Show or hide a message node's content area using CSS classes.
 * We specifically target .ds-markdown to keep the "Thinking" block visible.
 */
function hideMessageNode(node, hidden) {
  // DeepSeek uses .ds-markdown for content. 
  // We also try broader selectors to capture everything that might contain tags.
  const contentSelectors = [
    '.ds-markdown',
    '.ds-message-content',
    'div[class*="markdown"]',
    'div[class*="content"]'
  ];

  let foundElements = [];
  for (const selector of contentSelectors) {
    const elements = node.querySelectorAll(selector);
    elements.forEach(el => {
      // NEVER touch elements that belong to BDS overlays or hosts
      if (el.closest('.bds-host-wrapper') || el.closest('#bds-root') || el.closest('.bds-message-overlay')) {
        return;
      }
      // Ignore components that are inside think segments
      if (!el.closest('.ds-think-content') && !el.closest('div[class*="think"]')) {
        foundElements.push(el);
      }
    });
  }

  if (foundElements.length === 0) {
    return;
  }

  // Ensure main node is visible (so Thoughts and Overlay show up)
  toggleNodeHidden(node, false);
  
  // Hide all content blocks that belong to the actual answer
  const uniqueElements = Array.from(new Set(foundElements));
  uniqueElements.forEach(el => toggleNodeHidden(el, hidden));
}

function toggleNodeHidden(el, hidden) {
  if (hidden) {
    el.classList.add("bds-hidden-message");
  } else {
    el.classList.remove("bds-hidden-message");
  }
}

/**
 * Strip <BetterDeepSeek>...</BetterDeepSeek> blocks from user message DOM.
 * Operates on the actual DOM text so the user never sees the injected system prompt.
 * Uses non-destructive in-place TextNode updates so React reconciler node references remain intact.
 */
function stripBdsTagsFromUserMessage(node) {
  if (userMsgCleaned.has(node)) return;

  // Find the text container inside the user message bubble
  const textContainer =
    node.querySelector(".fbb737a4") ||
    node.querySelector(".ds-markdown") ||
    node.querySelector(".ds-collapsible-text") ||
    node;
  if (!textContainer) return;

  // Use textContent for detection
  const plainText = textContainer.textContent || "";
  if (!/BetterDeepSeek|BDS:/i.test(plainText)) return;

  // Mark as processed before modifying to prevent re-entry
  userMsgCleaned.add(node);

  // Collect all text nodes inside textContainer
  const textNodes = [];
  const walk = document.createTreeWalker(textContainer, NodeFilter.SHOW_TEXT, null, false);
  while (walk.nextNode()) {
    textNodes.push(walk.currentNode);
  }

  if (textNodes.length === 0) {
    const cleaned = cleanBdsString(plainText);
    if (cleaned) {
      safeSetTextContent(textContainer, cleaned);
    } else {
      toggleNodeHidden(node, true);
    }
    return;
  }

  // First attempt: clean each TextNode individually to preserve DOM and paragraph structure
  withObserverPaused(() => {
    for (const tNode of textNodes) {
      if (/BetterDeepSeek|BDS:/i.test(tNode.nodeValue || "")) {
        tNode.nodeValue = cleanBdsString(tNode.nodeValue || "");
      }
    }
  });

  // If tags spanned across text node boundaries, fall back to combined cleaning
  const remainingText = textContainer.textContent || "";
  if (/BetterDeepSeek|BDS:/i.test(remainingText)) {
    const fullText = textNodes.map((t) => t.nodeValue || "").join("");
    const cleanedText = cleanBdsString(fullText);
    withObserverPaused(() => {
      textNodes[0].nodeValue = cleanedText;
      for (let i = 1; i < textNodes.length; i++) {
        textNodes[i].nodeValue = "";
      }
    });
  }

  // If the entire message was the system prompt (now empty), safely hide the whole bubble
  if (!(textContainer.textContent || "").trim()) {
    toggleNodeHidden(node, true);
  }
}

// ── Inline Price Display Helpers ──

function estimateTokensInline(text) {
  if (!text) return 0;
  return Math.max(1, Math.round(String(text).length / state.charsPerToken));
}

function calcCostInline(inputTokens, outputTokens, modelName) {
  // Simple flat-rate cost (no cache split)
  return calcCostInlineWithCache(inputTokens, 0, outputTokens, modelName);
}

// Last resort when neither the live table nor the embedded table has the key.
const FALLBACK_MODEL_PRICING = EMBEDDED_PRICING.models["deepseek-flash"];

/**
 * Look up a pricing entry without ever returning undefined.
 *
 * The cached table can come from a remote payload that predates a model rename
 * (e.g. it still only carries `deepseek-v4-flash`), so a missing key must
 * degrade to the embedded rate rather than throw mid-render.
 */
function resolvePricingEntry(modelName) {
  const models = state.embeddedPricing?.models || {};
  return (
    models[modelName] ||
    models["deepseek-flash"] ||
    models["deepseek-v4-flash"] ||
    models["deepseek-chat"] ||
    FALLBACK_MODEL_PRICING
  );
}

function calcCostInlineWithCache(inputNewTokens, inputCachedTokens, outputTokens, modelName) {
  const m = resolvePricingEntry(detectModelInline(modelName));
  const newCost = (inputNewTokens / 1e6) * (m.inputPrice || 0.15);
  const cachedCost = (inputCachedTokens / 1e6) * (m.inputCacheHitPrice || 0.003);
  const outputCost = (outputTokens / 1e6) * (m.outputPrice || 0.6);
  return { inputCost: newCost + cachedCost, outputCost, totalCost: newCost + cachedCost + outputCost };
}

function detectModelInline(hint) {
  if (hint) {
    const lo = String(hint).toLowerCase();
    if (lo.includes("pro") || lo.includes("reasoner") || lo === "expert") return "deepseek-v4-pro";
    if (lo.includes("flash") || lo.includes("chat") || lo === "instant") return "deepseek-flash";
  }
  const modelSpan = document.querySelector("._46a12ab");
  if (modelSpan) {
    const text = (modelSpan.textContent || "").toLowerCase();
    if (text === "expert") return "deepseek-v4-pro";
    if (text === "instant") return "deepseek-flash";
  }
  return state.pricing.modelName || "deepseek-flash";
}

function extractThinkingTextInline(node) {
  let text = "";
  const blocks = node.querySelectorAll('.ds-think-content, [class*="think"]');
  for (const b of blocks) text += (b.textContent || "") + "\n";
  return text;
}

function getCurrentConversationIdInline() {
  // Must stop at `?`/`#` exactly like bridge.js does, otherwise a session URL
  // carrying a query or hash yields an id that never matches the keys in
  // `chatMessagesBySession`.
  const match = location.href.match(/\/chat\/s\/([^/?#]+)/);
  return match ? match[1] : "default";
}
const nodeTimeMap = new WeakMap();

function getMessageTimestamp(node, role, nodeIndex, messages) {
  if (nodeTimeMap.has(node)) {
    return nodeTimeMap.get(node);
  }
  if (messages && nodeIndex >= 0 && messages[nodeIndex]) {
    const apiMsg = messages[nodeIndex];
    const apiRole = String(apiMsg.role || "").toLowerCase();
    if (apiRole === role) {
      let ts = apiMsg.inserted_at || apiMsg.created_at || apiMsg.updated_at;
      if (ts) {
        if (ts < 1e11) {
          ts = ts * 1000;
        }
        nodeTimeMap.set(node, ts);
        return ts;
      }
    }
  }
  // If we have API data but this specific message isn't in it (e.g. a new
  // message sent after loadAllHistory completed), Date.now() is close enough.
  if (messages && messages.length > 0) {
    return Date.now();
  }
  // No API data loaded yet — don't show a misleading timestamp; wait for rescan.
  return 0;
}

function formatTimestamp(ts) {
  const date = new Date(ts);
  const now = new Date();
  const isToday = date.toDateString() === now.toDateString();
  
  if (isToday) {
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } else {
    return date.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' + 
           date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
}

function processMessageTimestamp(node, role, nodeIndex, nodes) {
  const container = (role === "assistant") 
    ? (node.closest("._4f9bf79._43c05b5") || node.parentElement || node)
    : (node.parentElement || node);
    
  const existingEl = container.querySelector(".bds-message-timestamp");
  
  if (!state.settings.showTimestamps) {
    if (existingEl) {
      existingEl.remove();
    }
    return;
  }
  
  const sessionId = getCurrentConversationIdInline();
  const messages = state.chatMessagesBySession.get(sessionId) || [];
  const ts = getMessageTimestamp(node, role, nodeIndex, messages);
  
  if (ts === 0) {
    if (existingEl) {
      existingEl.remove();
    }
    return;
  }
  
  const formatted = formatTimestamp(ts);
  
  if (existingEl) {
    // If it's already there, check if we need to update it from a fallback to an API timestamp
    const isFallback = existingEl.getAttribute("data-bds-ts-type") === "fallback";
    const hasRealTs = nodeTimeMap.has(node);
    if (isFallback && hasRealTs) {
      existingEl.textContent = formatted;
      existingEl.title = new Date(ts).toLocaleString();
      existingEl.setAttribute("data-bds-ts-type", "api");
    }
    return;
  }
  
  let target;
  if (role === "user") {
    target = container.querySelector("._11d6b3a .ds-flex") ||
      container.querySelector(".ds-flex._78e0558") || container.querySelector("[class*='_78e0558']");
  } else {
    const modelBadge = container.querySelector("._46a12ab")?.parentElement;
    if (modelBadge) {
      target = modelBadge;
    } else {
      target = container.querySelector("._0a3d93b") || container.querySelector(".ds-flex._0a3d93b");
      if (!target) {
        const bars = container.querySelectorAll(".ds-flex");
        for (const bar of bars) {
          if (bar.querySelector(".ds-icon-button") || bar.querySelector("[role='button']")) {
            target = bar;
            break;
          }
        }
      }
    }
  }
  
  if (!target) return;
  
  const el = document.createElement("span");
  el.className = "bds-message-timestamp";
  el.textContent = formatted;
  el.title = new Date(ts).toLocaleString();
  
  const hasRealTs = nodeTimeMap.has(node);
  el.setAttribute("data-bds-ts-type", hasRealTs ? "api" : "fallback");
  
  target.appendChild(el);
}

function injectPriceUser(node, tokens, cost) {
  const container = node.parentElement || node;
  if (container.querySelector(".bds-message-price")) return;
  const priceText = formatCostDisplay(cost);
  const target = container.querySelector("._11d6b3a .ds-flex") ||
    container.querySelector(".ds-flex._78e0558") || container.querySelector("[class*='_78e0558']");
  if (!target) return;
  const el = document.createElement("span");
  el.className = "bds-message-price bds-price-user";
  el.innerHTML = `<span class="bds-price-label">${i18n.t('messageProcessor.userPrice', { price: priceText })}</span><span class="bds-token-count">${i18n.t('messageProcessor.tokenCount', { count: fmtTok(tokens) })}</span>`;
  target.appendChild(el);
}

function injectPriceAssistant(node, tokens, cost) {
  const container = node.closest("._4f9bf79._43c05b5") || node.parentElement || node;
  if (container.querySelector(".bds-message-price")) return;
  const priceText = formatCostDisplay(cost);
  
  // Try to find a model badge in this message first
  const modelBadge = container.querySelector("._46a12ab")?.parentElement;
  if (modelBadge) {
    const el = document.createElement("span");
    el.className = "bds-message-price bds-price-assistant-inline";
    el.innerHTML = `<span class="bds-price-label">${i18n.t('messageProcessor.userPrice', { price: priceText })}</span>`;
    modelBadge.appendChild(el);
    return;
  }

  const target = container.querySelector("._0a3d93b") || container.querySelector(".ds-flex._0a3d93b");
  if (!target) {
    const bars = container.querySelectorAll(".ds-flex");
    for (const bar of bars) {
      if (bar.querySelector(".ds-icon-button") || bar.querySelector("[role='button']")) {
        const el = document.createElement("span");
        el.className = "bds-message-price bds-price-assistant";
        el.innerHTML = `<span class="bds-price-label">${i18n.t('messageProcessor.userPrice', { price: priceText })}</span><span class="bds-token-count">${i18n.t('messageProcessor.tokenCount', { count: fmtTok(tokens) })}</span>`;
        bar.appendChild(el);
        return;
      }
    }
    return;
  }
  const el = document.createElement("span");
  el.className = "bds-message-price bds-price-assistant";
  el.innerHTML = `<span class="bds-price-label">${i18n.t('messageProcessor.userPrice', { price: priceText })}</span><span class="bds-token-count">${i18n.t('messageProcessor.tokenCount', { count: fmtTok(tokens) })}</span>`;
  target.appendChild(el);
}

function fmtTok(n) {
  return n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1000 ? (n / 1000).toFixed(1) + "K" : String(n);
}

function formatCostDisplay(cost) {
  if (cost <= 0 || cost < 1e-6) return i18n.t('messageProcessor.minCost');
  if (cost < 1e-3) return "$" + cost.toFixed(6);
  if (cost < 0.01) return "$" + cost.toFixed(4);
  return "$" + cost.toFixed(3);
}

function refreshSessionTotalDisplayInline() {
  if (!state.settings.tokenPriceDisplay) return;

  const totalInputTokens = state.pricing.sessionInputTokens;
  const totalOutputTokens = state.pricing.sessionOutputTokens;
  const totalCost = state.pricing.sessionTotals.totalCost;

  let el = document.querySelector(".bds-session-total");
  if (!el) {
    const header = document.querySelector("._2be88ba .f8d1e4c0 ._9fcbeda._7ee190f");
    // Look for the model badge pill container
    const modelBadge = header?.querySelector("._46a12ab")?.parentElement;
    const target = modelBadge || header;
    
    if (!target) return;
    
    el = document.createElement("div");
    el.className = "bds-session-total";
    target.appendChild(el);
  }
  
  const allTok = totalInputTokens + totalOutputTokens;
  const totalFmt = formatCostDisplay(totalCost);
  
  // Context Usage Calculation
  const modelName = detectModelInline(null);
  const m = resolvePricingEntry(modelName);
  const contextLimit = m.contextLength || 1000000;
  const usagePercent = Math.min(1, allTok / contextLimit);
  
  // SVG Ring Parameters (Radius 7, Circumference ~44)
  const radius = 7;
  const circ = 2 * Math.PI * radius;
  const offset = circ * (1 - usagePercent);
  const ringClass = usagePercent > 0.9 ? "danger" : usagePercent > 0.7 ? "warning" : "";
  const usageText = i18n.t('messageProcessor.contextTemplate', { used: fmtTok(allTok), total: fmtTok(contextLimit), percent: (usagePercent * 100).toFixed(1) });

  el.innerHTML = `
    <span class="bds-price-badge">${i18n.t('messageProcessor.userPrice', { price: totalFmt })}</span>
    <span class="bds-token-badge">${i18n.t('messageProcessor.tokenCount', { count: fmtTok(allTok) })}</span>
    <div class="bds-context-ring-container" data-tooltip="${i18n.t('messageProcessor.contextTooltip', { text: usageText })}">
      <svg class="bds-context-ring ${ringClass}" width="18" height="18" viewBox="0 0 18 18">
        <circle class="bg" cx="9" cy="9" r="${radius}" />
        <circle class="progress" cx="9" cy="9" r="${radius}" 
                stroke-dasharray="${circ}" 
                stroke-dashoffset="${offset}" />
      </svg>
    </div>
  `;
}

function injectSelectionCheckbox(node) {
  if (node.querySelector(".bds-selection-checkbox-container")) return;

  const container = document.createElement("div");
  container.className = "bds-selection-checkbox-container";
  
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.className = "bds-selection-checkbox";
  
  // Use a stable random ID for this session
  let id = node.getAttribute("data-bds-msg-id");
  if (!id) {
    id = "msg-" + Math.random().toString(36).substring(2, 11);
    safeSetAttribute(node, "data-bds-msg-id", id);
  }
  checkbox.setAttribute("data-bds-message-id", id);

  checkbox.addEventListener("change", (e) => {
    if (e.target.checked) {
      state.selectedMessageIds.add(id);
    } else {
      state.selectedMessageIds.delete(id);
    }
    window.dispatchEvent(new CustomEvent("bds:selectionChanged"));
  });

  container.appendChild(checkbox);
  
  // Safe append inside message node (Child-Host pattern)
  safeAppendChild(node, container);
}

function injectBookmarkButton(node) {
  const stateData = getNodeState(node);
  if (stateData.bookmarkInjected) return;

  const role = detectMessageRole(node);
  if (role !== "user" && role !== "assistant") return;

  let msgId = node.getAttribute("data-bds-msg-id");
  if (!msgId) {
    msgId = "msg-" + Math.random().toString(36).substring(2, 11);
    safeSetAttribute(node, "data-bds-msg-id", msgId);
  }

  const isBookmarked = state.savedItems.some(item => item.messageNodeId === msgId && item.type === "bookmark");

  let container;
  if (role === "user") {
    const wrapper = node.parentElement || node;
    container = wrapper.querySelector("._11d6b3a .ds-flex") ||
      wrapper.querySelector(".ds-flex._78e0558") || wrapper.querySelector("[class*='_78e0558']");
  } else {
    const wrapper = node.closest("._4f9bf79._43c05b5") || node.parentElement || node;
    const actionRow = wrapper.querySelector("._0a3d93b") || wrapper.querySelector(".ds-flex._0a3d93b");
    if (actionRow) {
      container = actionRow.querySelector("._965abe9") || actionRow.querySelector(".ds-flex._965abe9._54866f7");
    }
  }

  if (!container) return;

  const siblingBtn = container.querySelector('[class*="ds-button"]');
  const baseClass = siblingBtn ? siblingBtn.className.replace(/bds-bookmark-btn[^\s]*/g, "").trim() : "ds-button ds-button--iconLabelTertiary ds-button--icon ds-button--capsule ds-button--xs";

  const btn = document.createElement("div");
  btn.className = baseClass + " bds-bookmark-btn" + (isBookmarked ? " bds-bookmark-btn--active" : "");
  btn.setAttribute("tabindex", "0");
  btn.setAttribute("role", "button");
  btn.setAttribute("aria-disabled", "false");
  btn.title = isBookmarked ? i18n.t('savedItems.removeBookmark') : i18n.t('savedItems.bookmarkThis');

  btn.innerHTML = [
    '<div class="ds-button__background"></div>',
    '<div class="ds-button__icon ds-button__icon--last-child">',
    '<div class="ds-icon">',
    '<svg width="16" height="16" viewBox="0 0 24 24" fill="' + (isBookmarked ? 'currentColor' : 'none') + '" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">',
    '<path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"></path>',
    '</svg>',
    '</div>',
    '</div>',
  ].join("");

  btn.addEventListener("click", async (e) => {
    e.stopPropagation();
    const already = state.savedItems.some(item => item.messageNodeId === msgId && item.type === "bookmark");

    if (already) {
      state.savedItems = state.savedItems.filter(item => !(item.messageNodeId === msgId && item.type === "bookmark"));
      await chrome.storage.local.set({ [STORAGE_KEYS.savedItems]: state.savedItems });
      safeRemoveClass(btn, "bds-bookmark-btn--active");
      const svg = btn.querySelector("svg");
      if (svg) svg.setAttribute("fill", "none");
      btn.title = i18n.t('savedItems.bookmarkThis');
      if (state.ui) state.ui.showToast(i18n.t('savedItems.bookmarkRemoved'));
    } else {
      const conversationUrl = location.href;
      const match = location.href.match(/\/chat\/s\/([^\/]+)/);
      const conversationId = match ? match[1] : "";
      let conversationTitle = "";
      if (conversationId) {
        const session = state.chatSessions.find(s => s.id === conversationId);
        if (session && session.title) conversationTitle = session.title;
      }
      if (!conversationTitle) {
        const t = document.title.replace(/\s*[-·]\s*DeepSeek\s*$/i, "").trim();
        if (t && t.toLowerCase() !== "chat") conversationTitle = t;
      }

      const text = extractMessageRawText(node).slice(0, 2000);
      const snippet = text.length > 200 ? text.slice(0, 200) + "..." : text;

      state.savedItems.push({
        id: makeId(),
        type: "bookmark",
        title: snippet,
        content: text,
        messageType: role,
        messageNodeId: msgId,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        conversationTitle: conversationTitle,
        conversationUrl: conversationUrl,
      });
      await chrome.storage.local.set({ [STORAGE_KEYS.savedItems]: state.savedItems });
      safeAddClass(btn, "bds-bookmark-btn--active");
      const svg = btn.querySelector("svg");
      if (svg) svg.setAttribute("fill", "currentColor");
      btn.title = i18n.t('savedItems.removeBookmark');
      if (state.ui) state.ui.showToast(i18n.t('savedItems.bookmarked'));
    }
  });

  safeAppendChild(container, btn);
  stateData.bookmarkInjected = true;
}

/**
 * Auto-collapse reasoning / thinking block for a message node if keepReasoningBlocksOpen is disabled.
 * Once collapsed, stateData.reasoningCollapsed prevents re-collapsing so user manual expansion is honored.
 */
export function handleReasoningBlockCollapse(node) {
  if (state.settings.keepReasoningBlocksOpen) {
    return;
  }

  const thinkContent = node.querySelector('.ds-think-content, [class*="think-content"]');
  if (!thinkContent) return;

  const stateData = getNodeState(node);
  if (stateData.reasoningCollapsed) return;

  const container = thinkContent.closest('div[style*="--collapsible-area-title-height"]') ||
                    thinkContent.closest('._74c0879') ||
                    thinkContent.parentElement;
  if (!container) return;

  const header = container.querySelector('._245c867, ._5ab5d64') || container.firstElementChild;
  if (!header || typeof header.click !== 'function') return;

  stateData.reasoningCollapsed = true;
  header.click();
}

/**
 * Collapses all currently open reasoning blocks on the page.
 */
export function collapseAllOpenReasoningBlocks() {
  const thinkBlocks = document.querySelectorAll('.ds-think-content, [class*="think-content"]');
  for (const think of thinkBlocks) {
    const container = think.closest('div[style*="--collapsible-area-title-height"]') ||
                      think.closest('._74c0879') ||
                      think.parentElement;
    const header = container?.querySelector('._245c867, ._5ab5d64') || container?.firstElementChild;
    const messageNode = think.closest('.ds-message') || think.closest('[data-bds-msg-id]') || think.closest('div[class*="message"]');
    if (messageNode) {
      const stateData = getNodeState(messageNode);
      stateData.reasoningCollapsed = true;
    }
    if (header && typeof header.click === 'function') {
      header.click();
    }
  }
}

/**
 * Expands all currently collapsed reasoning blocks on the page.
 */
export function expandAllCollapsedReasoningBlocks() {
  const containers = document.querySelectorAll('div[style*="--collapsible-area-title-height"], ._74c0879');
  for (const container of containers) {
    const isReasoning = container.querySelector('._5255ff8, ._970ac5e') || container.querySelector('svg path[d*="M8.00192"]');
    const hasThink = Boolean(container.querySelector('.ds-think-content, [class*="think-content"]'));
    if (isReasoning && !hasThink) {
      const header = container.querySelector('._245c867, ._5ab5d64') || container.firstElementChild;
      const messageNode = container.closest('.ds-message') || container.closest('[data-bds-msg-id]') || container.closest('div[class*="message"]');
      if (messageNode) {
        const stateData = getNodeState(messageNode);
        stateData.reasoningCollapsed = false;
      }
      if (header && typeof header.click === 'function') {
        header.click();
      }
    }
  }
}
