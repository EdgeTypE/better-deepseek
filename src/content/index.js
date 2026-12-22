/**
 * Content script entry point.
 *
 * Orchestrates initialization of all subsystems:
 * - Wait for document.body
 * - Load state from chrome.storage
 * - Inject the MAIN-world hook script
 * - Set up bridge events
 * - Mount Svelte UI
 * - Bind storage change listener
 * - Start URL watcher
 * - Observe chat DOM
 * - Schedule initial scan
 * - Push config to injected script
 */

import "bds-platform-globals";
import "../styles/content.css";

import state from "./state.js";
import { setDevLogging } from "../lib/dev-log.js";
import { loadStateFromStorage, bindStorageChangeListener } from "./storage.js";
import { injectHookScript, setupBridgeEvents, pushConfigToPage } from "./bridge.js";
import { mountUi } from "./ui/mount.js";
import { observeChatDom, scheduleScan, startUrlWatcher } from "./scanner.js";
import { initSidebarMenuInjector } from "./ui/SidebarMenuInjector.js";
import { initSidebarSearch } from "./ui/SidebarSearch.js";
import { checkPendingExport } from "./tools/pending-export.js";
import { checkPendingContextPrompt } from "./tools/pending-context-prompt.js";
import { initPricing } from "../lib/pricing.js";
import { startStatusMonitor } from "./status-monitor.js";
import { startThemeWatcher } from "./theme.js";
import { initDeepResearchRuntime } from "./deep-research.js";
import { loadDeepCodeState } from "./deep-code.js";
import { i18n } from "../lib/i18n.svelte.js";
import { remoteConfig, REMOTE_CONFIG_EVENT, detectModelType } from "../lib/remote-config.svelte.js";
import { refreshRemoteConfigIfDue, DEFAULT_FETCH_INTERVAL_MS } from "../lib/remote-config-refresh.js";
import { STORAGE_KEYS, CSS_PRESETS, EMBEDDED_PRICING } from "../lib/constants.js";
import { retainOnlyHistorySession } from "./load-all-history.js";
import { stopVoicePlayback } from "./message-processor.svelte.js";
import { installSendPasteHooks } from "./auto.js";
import { installRiskGate } from "./risk-gate.js";
// keep-awake only depends on message-processor, so importing it here leaves the
// module evaluation order of everything above untouched.
import { startKeepAwakeWatcher } from "./keep-awake.js";

const CONTENT_BOOTSTRAP_KEY = "__bdsContentBootstrapped";

if (!window[CONTENT_BOOTSTRAP_KEY]) {
  window[CONTENT_BOOTSTRAP_KEY] = true;
  init().catch((error) => {
    console.error("[BetterDeepSeek] Init error:", error);
  });
}

/**
 * Pull remote config on the Android build.
 *
 * Chrome/Firefox get it from the background service worker, which the Android
 * target does not build (see `build.js`), so without this the app would run on
 * the built-in defaults forever and remote-config changes — including the
 * `targets.android` composer-button set — would never arrive. Fire-and-forget:
 * the first paint uses whatever was stored last session, and the mounted UI
 * re-evaluates on `bds:remote-config-updated`.
 */
async function refreshRemoteConfigOnAndroid() {
  if (process.env.BDS_TARGET !== "android") return;
  if (!chrome?.runtime?.sendMessage || !chrome?.storage?.local) return;

  const configured = Number(remoteConfig.getConfig("remoteConfig.fetchIntervalMs"));
  const intervalMs = configured > 0 ? configured : DEFAULT_FETCH_INTERVAL_MS;

  const { fetched, config, reason } = await refreshRemoteConfigIfDue({
    storage: chrome.storage.local,
    sendMessage: (message) => chrome.runtime.sendMessage(message),
    intervalMs,
  });
  if (fetched && config) {
    remoteConfig.syncFromStorage(config);
    state.remoteConfig = remoteConfig.raw;
  } else if (reason && reason !== "fresh") {
    console.warn("[BDS] Android remote-config refresh skipped:", reason);
  }
}

/**
 * Read the dev-logging switch from extension storage. The legacy
 * `localStorage["bds:devlog"]` flag is migrated once and removed so the page
 * never keeps an extension marker behind.
 */
async function initDevLogging() {
  let enabled = false;
  try {
    if (typeof localStorage !== "undefined" && localStorage.getItem("bds:devlog") !== null) {
      enabled = true;
      localStorage.removeItem("bds:devlog");
      try {
        chrome?.storage?.local?.set?.({ bds_devlog: true });
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore storage errors */
  }
  try {
    if (typeof chrome !== "undefined" && chrome.storage?.local?.get) {
      const data = await new Promise((resolve) => {
        let settled = false;
        const finish = (result) => {
          if (settled) return;
          settled = true;
          resolve(result || {});
        };
        try {
          // Chrome/Firefox call the callback; the Android polyfill is
          // promise-only and ignores it. Support both so init() never stalls.
          const maybePromise = chrome.storage.local.get("bds_devlog", finish);
          if (maybePromise && typeof maybePromise.then === "function") {
            maybePromise.then(finish, () => finish({}));
          }
        } catch {
          finish({});
        }
      });
      if (data && Object.prototype.hasOwnProperty.call(data, "bds_devlog")) {
        enabled = Boolean(data.bds_devlog);
      }
    }
  } catch {
    /* ignore storage errors */
  }
  setDevLogging(enabled);
}

async function init() {
  await waitForBody();
  await loadStateFromStorage();
  refreshRemoteConfigOnAndroid().catch((error) => {
    console.warn("[BDS] Android remote-config refresh failed:", error);
  });

  await initDevLogging();

  applyCustomCSS(state.settings.customCSS, state.cssSnippets);

  // Initialize localization locale
  i18n.init(state.settings.syncLocale ? null : state.settings.locale);

  // Silently check for language updates on startup
  const languageUpdatePromise =
    typeof chrome !== "undefined" && chrome.runtime?.sendMessage
      ? chrome.runtime
          .sendMessage({ type: "BDS_UPDATE_LANGUAGES" })
          .catch((error) => ({ success: false, error: error.message }))
      : Promise.resolve({ success: true });

  injectHookScript();
  setupBridgeEvents();
  installSendPasteHooks();
  installRiskGate();
  mountUi();
  initDeepResearchRuntime();
  await loadDeepCodeState();
  bindStorageChangeListener();
  startUrlWatcher();
  observeChatDom();
  initSidebarMenuInjector();
  initSidebarSearch();
  scheduleScan();
  checkPendingExport();
  checkPendingMemoryImport();
  checkPendingContextPrompt();
  pushConfigToPage();
  import("./bridge.js").then(async (m) => {
    await m.discoverMcpToolSchemas();
    pushConfigToPage();
  });
  startStatusMonitor();
  startThemeWatcher();
  startKeepAwakeWatcher();

  // Keep state.remoteConfig in sync when the RemoteConfigManager updates
  window.addEventListener(REMOTE_CONFIG_EVENT, () => {
    state.remoteConfig = remoteConfig.raw;
  });

  // Live-update custom CSS when settings change
  window.addEventListener("bds:settingsChanged", () => {
    applyCustomCSS(state.settings.customCSS, state.cssSnippets);
  });

  // Live-update custom CSS when snippets change
  window.addEventListener("bds:cssSnippetsChanged", () => {
    applyCustomCSS(state.settings.customCSS, state.cssSnippets);
  });

  window.addEventListener("bds:deep-research-config-changed", () => {
    pushConfigToPage();
  });

  // ── Storage probe state (#108 contract verification) ──
  let storageProbeListener = null;
  let storageProbeState = null;

  function sanitizeStorageValue(value) {
    if (value === undefined) return undefined;
    try { return JSON.parse(JSON.stringify(value)); } catch { return undefined; }
  }

  function startStorageProbe() {
    if (storageProbeListener) return; // already started — idempotent
    storageProbeState = { total: 0, remoteConfig: 0, events: [] };
    storageProbeListener = (changes, area) => {
      if (area !== "local") return;
      storageProbeState.total += 1;
      const sanitized = {};
      for (const [key, change] of Object.entries(changes)) {
        sanitized[key] = {
          oldValue: sanitizeStorageValue(change.oldValue),
          newValue: sanitizeStorageValue(change.newValue),
        };
      }
      if (changes[STORAGE_KEYS.remoteConfig]) {
        storageProbeState.remoteConfig += 1;
      }
      storageProbeState.events.push(sanitized);
    };
    chrome.storage.onChanged.addListener(storageProbeListener);
  }

  function getStorageProbe() {
    if (!storageProbeState) return null;
    return {
      total: storageProbeState.total,
      remoteConfig: storageProbeState.remoteConfig,
      events: storageProbeState.events.slice(),
    };
  }

  function stopStorageProbe() {
    if (storageProbeListener) {
      chrome.storage.onChanged.removeListener(storageProbeListener);
      storageProbeListener = null;
    }
    storageProbeState = null;
  }

  // Debug API — listen for requests from MAIN-world injected script
  window.addEventListener("bds:debug-api-request", async (e) => {
    let detail = e.detail;
    if (typeof detail === "string") { try { detail = JSON.parse(detail); } catch { return; } }
    const { id, method, args } = detail || {};
    let result;
    try {
      switch (method) {
        case "getRaw":   result = remoteConfig.raw; break;
        case "getFlag":  result = remoteConfig.getFlag(args?.[0]); break;
        case "getConfig": result = remoteConfig.getConfig(args?.[0]); break;
        case "applyRemote":   await remoteConfig.applyRemote(args?.[0]); result = remoteConfig.raw; break;
        case "replaceRemote": await remoteConfig.replaceRemote(args?.[0]); result = remoteConfig.raw; break;
        case "resetToBuiltin": await remoteConfig.resetToBuiltin(); result = remoteConfig.raw; break;
        case "detectModel": result = detectModelType() || "instant"; break;
        case "toggleDebugPanel":
          window.dispatchEvent(new CustomEvent("bds:toggle-debug-panel"));
          result = true;
          break;
        case "startStorageProbe":
          startStorageProbe();
          result = true;
          break;
        case "getStorageProbe":
          result = getStorageProbe();
          break;
        case "stopStorageProbe":
          stopStorageProbe();
          result = true;
          break;
        case "waitForStartup": {
          const [background, locales] = await Promise.all([
            chrome.runtime.sendMessage({ type: "BDS_WAIT_FOR_STARTUP" }),
            languageUpdatePromise,
          ]);
          result = {
            success: Boolean(background?.success && locales?.success),
            background,
            locales,
          };
          break;
        }
      }
    } catch (err) { result = { __error: err.message }; }
    window.dispatchEvent(new CustomEvent("bds:debug-api-response", {
      detail: JSON.stringify({ id, result }),
    }));
  });

  // Dynamically fetch pricing and update embedded fallback.
  // Merge over the embedded table instead of replacing it: the remote copy
  // (official page or GitHub) can lag behind a model rename shipped in this
  // build, and a renamed key going missing would blank out pricing entirely.
  initPricing().then((pricing) => {
    if (pricing && pricing.models) {
      state.embeddedPricing = {
        ...pricing,
        models: { ...EMBEDDED_PRICING.models, ...pricing.models },
      };
      scheduleScan();
    }
  }).catch(() => {});

  // The conversation the current read-aloud belongs to. Comparing session ids
  // (rather than the raw href) keeps a query-string change from cutting a read
  // short while still catching every real switch between chats.
  let voiceSessionId = (location.href.match(/\/chat\/s\/([^/?#]+)/) || [])[1] || null;

  window.addEventListener("bds:urlChanged", () => {
    // Evict every session's cached messages except the current one
    const newId = (location.href.match(/\/chat\/s\/([^/?#]+)/) || [])[1] || null;
    retainOnlyHistorySession(newId);

    // A reply being read aloud belongs to the chat it came from — navigating to
    // another conversation has to stop it instead of leaving it talking in the
    // background.
    if (newId !== voiceSessionId) {
      voiceSessionId = newId;
      stopVoicePlayback();
    }

    if (!newId && state.settings.resetSkillsOnNewChat && Array.isArray(state.skills)) {
      let changed = false;
      for (const skill of state.skills) {
        if (skill.active) {
          skill.active = false;
          changed = true;
        }
      }
      if (changed) {
        chrome.storage?.local?.set?.({ [STORAGE_KEYS.skills]: state.skills });
        pushConfigToPage();
        window.dispatchEvent(new CustomEvent("bds:skillsChanged"));
      }
    }
  });
}

/**
 * Check for a pending memory import and dispatch it as a user message.
 */
async function checkPendingMemoryImport() {
  try {
    const result = await chrome.storage.local.get(STORAGE_KEYS.pendingMemoryImport);
    const pending = result[STORAGE_KEYS.pendingMemoryImport];
    if (!pending) return;

    // Clear the pending import immediately to prevent re-trigger
    await chrome.storage.local.remove(STORAGE_KEYS.pendingMemoryImport);

    // Wait for the chat UI to be fully rendered
    await waitForChatReady();

    // Find the textarea input
    const inputSelectors = remoteConfig.getConfig("selectors.chatInput.textarea");
    const textarea = findVisibleElement(inputSelectors);
    if (!textarea) return;

    // Set value via the native input setter so React/Svelte frameworks detect it
    const nativeInput = textarea.querySelector("textarea") || textarea;
    const nativeTag = nativeInput.tagName === "TEXTAREA";

    if (nativeTag) {
      nativeInput.value = pending;
      nativeInput.dispatchEvent(new Event("input", { bubbles: true }));
      nativeInput.dispatchEvent(new Event("change", { bubbles: true }));
    } else if (nativeInput.isContentEditable) {
      nativeInput.textContent = pending;
      nativeInput.dispatchEvent(new InputEvent("input", { bubbles: true }));
    }

    // Find and click the send button
    const sendBtnSelectors = remoteConfig.getConfig("selectors.sendButton.selectors");
    const sendSvgPaths = remoteConfig.getConfig("selectors.sendButton.svgPaths");
    const disabledClass = remoteConfig.getConfig("selectors.sendButton.disabledClass");

    const sendBtn = findSendButton(sendBtnSelectors, sendSvgPaths, disabledClass);
    if (sendBtn) {
      setTimeout(() => {
        sendBtn.click();
      }, 300);
    }
  } catch (e) {
    console.warn("[BDS] Pending memory import failed:", e);
  }
}

function findVisibleElement(selectors) {
  if (typeof selectors === "string") selectors = [selectors];
  for (const sel of selectors) {
    const els = document.querySelectorAll(sel);
    for (const el of els) {
      if (el.offsetParent !== null || (el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0)) {
        return el;
      }
    }
  }
  return null;
}

function findSendButton(selectors, svgPaths, disabledClass) {
  if (typeof selectors === "string") selectors = [selectors];
  if (typeof svgPaths === "string") svgPaths = [svgPaths];

  // First try to find a non-disabled button with the right SVG icon
  for (const sel of selectors) {
    const buttons = document.querySelectorAll(sel);
    for (const btn of buttons) {
      if (disabledClass && btn.classList.contains(disabledClass)) continue;
      const svg = btn.querySelector("svg path");
      if (svg && svgPaths) {
        const d = svg.getAttribute("d") || "";
        if (svgPaths.some(p => d.startsWith(p))) {
          return btn;
        }
      }
    }
  }

  // Fallback: find the last non-disabled button in the input area
  const wrapperSelectors = remoteConfig.getConfig("selectors.chatInput.wrapper");
  const wrappers = typeof wrapperSelectors === "string" ? [wrapperSelectors] : wrapperSelectors;
  for (const ws of wrappers) {
    const wrapper = document.querySelector(ws);
    if (!wrapper) continue;
    const btns = wrapper.querySelectorAll('div[role="button"], button');
    for (const btn of btns) {
      if (disabledClass && btn.classList.contains(disabledClass)) continue;
      if (btn.offsetParent !== null) return btn;
    }
  }

  return null;
}

async function waitForChatReady() {
  const inputSelectors = remoteConfig.getConfig("selectors.chatInput.textarea");
  const maxAttempts = 50; // ~10 seconds
  for (let i = 0; i < maxAttempts; i++) {
    const el = findVisibleElement(inputSelectors);
    if (el) return;
    await new Promise(r => setTimeout(r, 200));
  }
  console.warn("[BDS] Chat UI not ready within timeout");
}

async function waitForBody() {
  if (document.body) {
    return;
  }

  await new Promise((resolve) => {
    const observer = new MutationObserver(() => {
      if (document.body) {
        observer.disconnect();
        resolve();
      }
    });
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
    });
  });
}

function applyCustomCSS(customCSS, snippets) {
  const id = "bds-custom-css";
  let style = document.getElementById(id);
  if (!style) {
    style = document.createElement("style");
    style.id = id;
    document.head.appendChild(style);
  }
  
  let compiled = customCSS || "";
  if (Array.isArray(snippets)) {
    const activeSnippetsCss = snippets
      .filter((s) => s.active)
      .map((s) => `/* Snippet: ${s.name} */\n${s.css}`)
      .join("\n\n");
    if (activeSnippetsCss) {
      compiled = `${activeSnippetsCss}\n\n/* Raw Custom CSS */\n${compiled}`;
    }
  }
  
  style.textContent = compiled;
}
