/**
 * Keep client-side prompt length metrics aligned with transformed payloads.
 */

import {
  countCompletedAssistantTurns,
  mutatePayload,
  resolveConversationId,
} from "./payload-mutator.js";

const MAX_RECENT_INPUTS = 6;
const INPUT_TTL_MS = 60_000;
const RECORD_TTL_MS = 60_000;
const HAN_RE = /\p{Script=Han}/gu;

function countCodePoints(text) {
  if (typeof text !== "string" || !text) return 0;
  return Array.from(text).length;
}

function countHan(text) {
  if (typeof text !== "string" || !text) return 0;
  const matches = text.match(HAN_RE);
  return matches ? matches.length : 0;
}

function ensureSyncState(state) {
  if (!state._telemetrySync) {
    state._telemetrySync = {
      recentInputs: [],
      preparedBySession: new Map(),
      actualBySession: new Map(),
      lastPrepared: null,
    };
  }
  return state._telemetrySync;
}

function pruneOld(list, maxAgeMs, nowMs) {
  while (list.length > 0 && nowMs - list[0].ts > maxAgeMs) {
    list.shift();
  }
}

function findMatchingLength(entry, expectedLen) {
  if (!entry || typeof entry.rawPrompt !== "string") return false;
  return (
    entry.rawPrompt.length === expectedLen ||
    entry.rawPrompt.trim().length === expectedLen
  );
}

function findReusablePrepared(sync, sessionId, expectedLen, nowMs, expectedIsFirst = null) {
  const matches = (entry) =>
    entry &&
    nowMs - entry.ts <= RECORD_TTL_MS &&
    findMatchingLength(entry, expectedLen) &&
    (expectedIsFirst === null || entry.isFirst === expectedIsFirst);

  const direct = sync.preparedBySession.get(sessionId);
  if (matches(direct)) {
    return direct;
  }

  // `send_button_click` on a brand-new chat uses `""` before a session id is assigned.
  if (sessionId && sessionId !== "default") {
    const anon = sync.preparedBySession.get("");
    if (matches(anon)) {
      sync.preparedBySession.set(sessionId, anon);
      sync.preparedBySession.delete("");
      return anon;
    }
  }

  return null;
}

function isEditingFirstMessageInDom(doc) {
  if (!doc || typeof doc.querySelector !== "function") return false;
  const firstMsg = doc.querySelector(".ds-message");
  if (!firstMsg || typeof firstMsg.contains !== "function") return false;
  const active = doc.activeElement;
  if (active && active.tagName === "TEXTAREA" && firstMsg.contains(active)) {
    return true;
  }
  if (firstMsg.querySelector?.("textarea")) {
    return true;
  }
  // DeepSeek renders the edit box (<CT>/<Cf>) as a sibling next to `.ds-message`
  // inside the single-message wrapper div.
  const msgWrapper = firstMsg.parentElement;
  if (
    msgWrapper &&
    msgWrapper !== doc.body &&
    (typeof msgWrapper.querySelectorAll !== "function" ||
      msgWrapper.querySelectorAll(".ds-message").length <= 1)
  ) {
    if (active && active.tagName === "TEXTAREA" && msgWrapper.contains?.(active)) {
      return true;
    }
    return Boolean(msgWrapper.querySelector?.("textarea"));
  }
  return false;
}

export function recordComposerText(state, text, nowMs = Date.now()) {
  if (typeof text !== "string" || !text) return;
  const sync = ensureSyncState(state);
  pruneOld(sync.recentInputs, INPUT_TTL_MS, nowMs);

  const trimmed = text.trim();
  const prev = sync.recentInputs[sync.recentInputs.length - 1];
  if (prev && prev.raw === text) {
    prev.ts = nowMs;
    return;
  }

  sync.recentInputs.push({ raw: text, trimmed, ts: nowMs });
  if (sync.recentInputs.length > MAX_RECENT_INPUTS) {
    sync.recentInputs.shift();
  }
}

function findMatchingComposerText(state, expectedLen, nowMs = Date.now()) {
  if (expectedLen === 0) return "";
  const sync = ensureSyncState(state);
  pruneOld(sync.recentInputs, INPUT_TTL_MS, nowMs);

  for (let i = sync.recentInputs.length - 1; i >= 0; i--) {
    const entry = sync.recentInputs[i];
    if (entry.raw.length === expectedLen) return entry.raw;
    if (entry.trimmed.length === expectedLen) return entry.trimmed;
  }
  return null;
}

function extractElementText(el) {
  if (!el) return "";
  if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
    return typeof el.value === "string" ? el.value : "";
  }
  if (
    el.isContentEditable ||
    el.contentEditable === "true" ||
    el.contentEditable === "plaintext-only"
  ) {
    return typeof el.textContent === "string" ? el.textContent : "";
  }
  return "";
}

/** Track recent non-empty composer text before submission clears the editor. */
export function installInputTracker(state, doc = typeof document !== "undefined" ? document : null) {
  if (!doc || !doc.addEventListener) return () => {};

  const captureFromTarget = (event) => {
    const target = event?.target;
    if (target?.classList?.contains?.("bds-input")) return;
    const text = extractElementText(target);
    if (text) recordComposerText(state, text);
  };

  const captureFromSubmitAction = (event) => {
    if (event.type === "keydown" && event.key !== "Enter") return;
    captureFromTarget({ target: doc.activeElement });
    const textareas = doc.querySelectorAll?.("textarea");
    if (textareas) {
      for (const ta of textareas) {
        if (ta?.classList?.contains?.("bds-input")) continue;
        const text = extractElementText(ta);
        if (text) recordComposerText(state, text);
      }
    }
  };

  doc.addEventListener("input", captureFromTarget, true);
  doc.addEventListener("keydown", captureFromSubmitAction, true);
  doc.addEventListener("pointerdown", captureFromSubmitAction, true);

  return () => {
    doc.removeEventListener("input", captureFromTarget, true);
    doc.removeEventListener("keydown", captureFromSubmitAction, true);
    doc.removeEventListener("pointerdown", captureFromSubmitAction, true);
  };
}

function resolveTelemetryTurnContext(spec, sessionId, state, doc) {
  if (spec.isEdit) {
    const isFirst =
      spec.messageId != null
        ? String(spec.messageId) === "1"
        : isEditingFirstMessageInDom(doc);
    return {
      isFirst,
      messageId: isFirst ? 1 : Number(spec.messageId) || 2,
      parentMessageId: isFirst ? null : "known",
    };
  }

  if (state.sessionUserMsgCounts && state.sessionUserMsgCounts[sessionId] > 0) {
    return {
      isFirst: false,
      messageId: undefined,
      parentMessageId: "known",
    };
  }

  const priorTurns = countCompletedAssistantTurns(doc);
  if (priorTurns === 0) {
    return {
      isFirst: true,
      messageId: 1,
      parentMessageId: null,
    };
  }

  return {
    isFirst: false,
    messageId: undefined,
    parentMessageId: String(priorTurns * 2),
  };
}

function normalizePromptEventSpec(eventParams) {
  if (!eventParams || typeof eventParams !== "object") return null;
  if (typeof eventParams.expectedLen === "number" && eventParams.lengthField) {
    return eventParams;
  }
  if (typeof eventParams.promptLength === "number") {
    return {
      lengthField: "promptLength",
      expectedLen: eventParams.promptLength,
      sessionId: String(eventParams.chatSessionId || "default"),
      modelType: eventParams.modelType || "",
      isEdit: eventParams.scene === "editMessage",
      messageId: eventParams.messageId,
    };
  }
  if (typeof eventParams.prompt_length === "number") {
    return {
      lengthField: "prompt_length",
      expectedLen: eventParams.prompt_length,
      sessionId: typeof eventParams.chat_session_id === "string"
        ? eventParams.chat_session_id
        : "",
      modelType: eventParams.model_type || "",
      isEdit: Number(eventParams.is_edit_mode) === 1,
      messageId: undefined,
    };
  }
  return null;
}

function extractTelemetryPromptSpec(value) {
  if (!value || typeof value !== "object" || !value.event_params) return null;
  if (value.event_name === "chatCompletionApi" || value.event_name === "send_button_click") {
    return normalizePromptEventSpec(value.event_params);
  }
  return null;
}

/**
 * Run the mutation preview for a composer prompt and stage the result for the
 * telemetry sync and for the outgoing request (shared `now` keeps the injected
 * date text identical).
 *
 * @param {object} sync
 * @param {object} state
 * @param {{ rawPrompt: string, sessionId: string, doc: Document|null, now: Date, previewPrompt?: string, isEdit?: boolean }} options
 * @returns {object|null} staged entry
 */
function stagePreparedPreview(sync, state, { rawPrompt, sessionId, doc, now, previewPrompt, isEdit = false, messageId = undefined }) {
  const previewInput = typeof previewPrompt === "string" ? previewPrompt : rawPrompt;
  const spec = {
    lengthField: "promptLength",
    expectedLen: rawPrompt.length,
    sessionId,
    modelType: "",
    isEdit,
    messageId,
  };
  const turn = resolveTelemetryTurnContext(spec, sessionId || "default", state, doc);

  const previewPayload = {
    chat_session_id: sessionId || "default",
    prompt: previewInput,
    model_type: "",
    message_id: turn.messageId,
    parent_message_id: turn.parentMessageId,
  };

  const result = mutatePayload(previewPayload, state, { preview: true, now });
  if (!result.changed || typeof previewPayload.prompt !== "string") return null;

  const mutatedPrompt = previewPayload.prompt;
  const entry = {
    rawPrompt,
    rawCharCount: countCodePoints(rawPrompt),
    mutatedLength: mutatedPrompt.length,
    mutatedCharCount: countCodePoints(mutatedPrompt),
    deltaChars: countCodePoints(mutatedPrompt) - countCodePoints(previewInput),
    deltaCjk: countHan(mutatedPrompt) - countHan(previewInput),
    mutatedPrompt,
    now,
    ts: now.getTime(),
    isFirst: turn.isFirst,
  };
  sync.preparedBySession.set(sessionId, entry);
  sync.lastPrepared = entry;
  return entry;
}

/** Compute the transformed prompt length and stage its timestamp for XHR reuse. */
export function computeMutatedPromptLengthForTelemetry(
  eventParams,
  state,
  doc = typeof document !== "undefined" ? document : null,
  now = new Date()
) {
  const spec = normalizePromptEventSpec(eventParams);
  if (!spec) return null;

  const expectedLen = spec.expectedLen;
  const sessionId = spec.sessionId || "";
  const sync = ensureSyncState(state);
  const expectedIsFirst =
    spec.isEdit && spec.messageId != null ? String(spec.messageId) === "1" : null;
  const reusable = findReusablePrepared(
    sync,
    sessionId,
    expectedLen,
    now.getTime(),
    expectedIsFirst
  );
  if (reusable) {
    return reusable.mutatedLength;
  }

  const rawPrompt = findMatchingComposerText(state, expectedLen, now.getTime());
  if (typeof rawPrompt !== "string") return null;

  const entry = stagePreparedPreview(sync, state, {
    rawPrompt,
    sessionId,
    doc,
    now,
    isEdit: Boolean(spec.isEdit),
    messageId: spec.messageId,
  });
  if (!entry) return null;
  return entry.mutatedLength;
}

/**
 * Stage a mutation preview for the text currently in the composer and return
 * the prompt text the outgoing request will carry. Used right before a send so
 * the client-side writing summary (paste/char counts) matches the wire prompt.
 *
 * @param {object} state
 * @param {{ rawPrompt: string, sessionId?: string, doc?: Document|null, now?: Date, isEdit?: boolean }} options
 * @returns {{ changed: boolean, mutatedPrompt: string, entry: object|null }|null}
 */
export function prepareMutatedPromptPreview(
  state,
  { rawPrompt, sessionId = "", doc = typeof document !== "undefined" ? document : null, now = new Date(), isEdit = false } = {}
) {
  if (typeof rawPrompt !== "string" || !rawPrompt) return null;
  const sync = ensureSyncState(state);
  const trimmed = rawPrompt.trim();
  const previewPrompt = trimmed || rawPrompt;

  const existing = sync.preparedBySession.get(sessionId);
  if (
    existing &&
    existing.isEdit === Boolean(isEdit) &&
    now.getTime() - existing.ts <= RECORD_TTL_MS &&
    existing.rawPrompt === rawPrompt &&
    typeof existing.mutatedPrompt === "string"
  ) {
    return {
      changed: existing.mutatedPrompt !== previewPrompt,
      mutatedPrompt: existing.mutatedPrompt,
      entry: existing,
    };
  }

  const entry = stagePreparedPreview(sync, state, {
    rawPrompt,
    sessionId,
    doc,
    now,
    previewPrompt,
    isEdit,
  });
  if (!entry) {
    return { changed: false, mutatedPrompt: rawPrompt, entry: null };
  }
  return {
    changed: entry.mutatedPrompt !== previewPrompt,
    mutatedPrompt: entry.mutatedPrompt,
    entry,
  };
}

function findPreparedEntryForCompose(sync, rawCharCount, nowMs) {
  const candidates = [];
  if (sync.lastPrepared) candidates.push(sync.lastPrepared);
  for (const entry of sync.preparedBySession.values()) candidates.push(entry);
  for (const list of sync.actualBySession.values()) {
    for (const entry of list) candidates.push(entry);
  }

  let best = null;
  for (const entry of candidates) {
    if (!entry || typeof entry !== "object") continue;
    if (typeof entry.deltaChars !== "number") continue;
    if (nowMs - entry.ts > RECORD_TTL_MS) continue;
    const entryRawChars =
      typeof entry.rawCharCount === "number"
        ? entry.rawCharCount
        : typeof entry.rawPrompt === "string"
          ? countCodePoints(entry.rawPrompt)
          : null;
    if (entryRawChars !== rawCharCount) continue;
    if (!best || entry.ts > best.ts) best = entry;
  }
  return best;
}

/**
 * Compute the delta to apply to a `composeSummary` payload so its character
 * counts describe the prompt that actually goes over the wire.
 *
 * @param {object} state
 * @param {object} eventParams
 * @param {number} [nowMs]
 * @returns {{ charCount: number, cjkCount: number|null, pasteCharCount: number|null }|null}
 */
export function computeComposeSummaryPatch(state, eventParams, nowMs = Date.now()) {
  if (!eventParams || typeof eventParams !== "object") return null;
  const rawCharCount = eventParams.char_count;
  if (typeof rawCharCount !== "number") return null;
  const sync = ensureSyncState(state);
  const entry = findPreparedEntryForCompose(sync, rawCharCount, nowMs);
  if (!entry) return null;
  const charCount = rawCharCount + entry.deltaChars;
  const cjkCount =
    typeof eventParams.cjk_count === "number" && typeof entry.deltaCjk === "number"
      ? eventParams.cjk_count + entry.deltaCjk
      : null;
  // The replayed paste only carries a capped slice of the composer text, so a
  // recorded paste stands for the whole prompt that went over the wire.
  const pasteCharCount =
    typeof eventParams.paste_char_count === "number" &&
    eventParams.paste_char_count > 0 &&
    typeof entry.mutatedCharCount === "number"
      ? entry.mutatedCharCount
      : null;
  if (
    charCount === rawCharCount &&
    (cjkCount === null || cjkCount === eventParams.cjk_count) &&
    pasteCharCount === null
  ) {
    return null;
  }
  return { charCount, cjkCount, pasteCharCount };
}

function findEntryBySession(sync, sessionId, nowMs) {
  const fresh = (entry) =>
    entry &&
    typeof entry === "object" &&
    typeof entry.deltaChars === "number" &&
    typeof entry.mutatedCharCount === "number" &&
    typeof entry.mutatedLength === "number" &&
    nowMs - entry.ts <= RECORD_TTL_MS;

  const staged = sync.preparedBySession.get(sessionId);
  if (fresh(staged)) return staged;

  const actualList = sync.actualBySession.get(sessionId);
  if (actualList && actualList.length > 0) {
    for (let i = actualList.length - 1; i >= 0; i--) {
      if (fresh(actualList[i])) return actualList[i];
    }
  }

  if (!sessionId && fresh(sync.lastPrepared)) return sync.lastPrepared;
  return null;
}

/**
 * Align an `input_text_paste` payload with the prompt that goes over the wire.
 *
 * @param {object} state
 * @param {object} eventParams
 * @param {number} [nowMs]
 * @returns {{ pasteTextLength: number, promptLengthAfter: number }|null}
 */
export function computeInputTextPastePatch(state, eventParams, nowMs = Date.now()) {
  if (!eventParams || typeof eventParams !== "object") return null;
  if (typeof eventParams.paste_text_length !== "number") return null;
  const sessionId =
    typeof eventParams.chat_session_id === "string" ? eventParams.chat_session_id : "";
  const sync = ensureSyncState(state);
  const entry = findEntryBySession(sync, sessionId, nowMs);
  if (!entry) return null;
  const pasteTextLength = entry.mutatedCharCount;
  const promptLengthAfter = entry.mutatedLength;
  const afterChanged =
    typeof eventParams.prompt_length_after !== "number" ||
    eventParams.prompt_length_after !== promptLengthAfter;
  if (eventParams.paste_text_length === pasteTextLength && !afterChanged) return null;
  return { pasteTextLength, promptLengthAfter };
}

/**
 * Consume the staged `Date` from the telemetry preview if the outgoing XHR
 * payload matches, guaranteeing identical `toLocaleString()` timestamps.
 *
 * @param {object} payload
 * @param {object} state
 * @returns {Date|undefined}
 */
export function consumePreparedTimestamp(payload, state) {
  if (!payload || typeof payload.prompt !== "string") return undefined;
  const sync = ensureSyncState(state);
  const sessionId = resolveConversationId(payload);
  let staged = sync.preparedBySession.get(sessionId);
  let stagedKey = sessionId;
  if (!staged) {
    staged = sync.preparedBySession.get("");
    stagedKey = "";
  }
  if (!staged) return undefined;

  if (Date.now() - staged.ts > RECORD_TTL_MS) {
    sync.preparedBySession.delete(stagedKey);
    return undefined;
  }

  if (staged.rawPrompt === payload.prompt || staged.rawPrompt.trim() === payload.prompt.trim()) {
    sync.preparedBySession.delete(stagedKey);
    return staged.now;
  }

  return undefined;
}

/** Record raw -> transformed prompt lengths for queued event batches. */
export function recordActualPromptLength(
  state,
  payload,
  rawLength,
  mutatedLength,
  rawText = "",
  mutatedText = ""
) {
  if (typeof rawLength !== "number" || typeof mutatedLength !== "number") return;
  const sync = ensureSyncState(state);
  const sessionId = resolveConversationId(payload || {});
  const list = sync.actualBySession.get(sessionId) || [];
  const nowMs = Date.now();
  pruneOld(list, RECORD_TTL_MS, nowMs);
  const record = { rawLength, mutatedLength, ts: nowMs };
  if (typeof rawText === "string" && typeof mutatedText === "string" && mutatedText) {
    record.rawCharCount = countCodePoints(rawText);
    record.mutatedCharCount = countCodePoints(mutatedText);
    record.deltaChars = countCodePoints(mutatedText) - countCodePoints(rawText);
    record.deltaCjk = countHan(mutatedText) - countHan(rawText);
  }
  list.push(record);
  if (list.length > MAX_RECENT_INPUTS) list.shift();
  sync.actualBySession.set(sessionId, list);
}

function resolveRecordedLength(state, sessionId, rawLength) {
  const sync = ensureSyncState(state);
  const nowMs = Date.now();

  if (sessionId) {
    const actualList = sync.actualBySession.get(sessionId);
    if (actualList && actualList.length > 0) {
      pruneOld(actualList, RECORD_TTL_MS, nowMs);
      for (let i = actualList.length - 1; i >= 0; i--) {
        if (actualList[i].rawLength === rawLength) {
          return actualList[i].mutatedLength;
        }
      }
    }

    const staged = sync.preparedBySession.get(sessionId);
    if (staged && nowMs - staged.ts <= RECORD_TTL_MS && findMatchingLength(staged, rawLength)) {
      return staged.mutatedLength;
    }
    return null;
  }

  // Fallback when `send_button_click` was emitted before a session id existed.
  for (const actualList of sync.actualBySession.values()) {
    pruneOld(actualList, RECORD_TTL_MS, nowMs);
    for (let i = actualList.length - 1; i >= 0; i--) {
      if (actualList[i].rawLength === rawLength) {
        return actualList[i].mutatedLength;
      }
    }
  }

  for (const staged of sync.preparedBySession.values()) {
    if (nowMs - staged.ts <= RECORD_TTL_MS && findMatchingLength(staged, rawLength)) {
      return staged.mutatedLength;
    }
  }

  return null;
}

/** Update serialized prompt length fields before dispatch. */
export function patchTelemetryStringify(
  state,
  jsonObj = typeof JSON !== "undefined" ? JSON : null,
  doc = typeof document !== "undefined" ? document : null
) {
  if (!jsonObj || typeof jsonObj.stringify !== "function") return () => {};
  const originalStringify = jsonObj.stringify;

  const proxied = new Proxy(originalStringify, {
    apply(target, thisArg, argArray) {
      const value = argArray[0];
      if (value && typeof value === "object" && value.event_name === "composeSummary") {
        try {
          const patch = computeComposeSummaryPatch(state, value.event_params);
          if (patch) {
            const nextParams = { ...value.event_params, char_count: patch.charCount };
            if (patch.cjkCount !== null) nextParams.cjk_count = patch.cjkCount;
            if (patch.pasteCharCount !== null) nextParams.paste_char_count = patch.pasteCharCount;
            const cloned = { ...value, event_params: nextParams };
            return Reflect.apply(target, thisArg, [cloned, ...argArray.slice(1)]);
          }
        } catch {
          /* never break app serialization */
        }
      }
      if (value && typeof value === "object" && value.event_name === "input_text_paste") {
        try {
          const patch = computeInputTextPastePatch(state, value.event_params);
          if (patch) {
            const nextParams = {
              ...value.event_params,
              paste_text_length: patch.pasteTextLength,
              prompt_length_after: patch.promptLengthAfter,
            };
            const cloned = { ...value, event_params: nextParams };
            return Reflect.apply(target, thisArg, [cloned, ...argArray.slice(1)]);
          }
        } catch {
          /* never break app serialization */
        }
      }
      const spec = extractTelemetryPromptSpec(value);
      if (spec) {
        try {
          const mutatedLength = computeMutatedPromptLengthForTelemetry(
            spec,
            state,
            doc
          );
          if (typeof mutatedLength === "number" && mutatedLength !== spec.expectedLen) {
            const cloned = {
              ...value,
              event_params: {
                ...value.event_params,
                [spec.lengthField]: mutatedLength,
              },
            };
            return Reflect.apply(target, thisArg, [cloned, ...argArray.slice(1)]);
          }
        } catch {
          /* never break app serialization */
        }
      }
      return Reflect.apply(target, thisArg, argArray);
    },
  });

  jsonObj.stringify = proxied;
  return () => {
    jsonObj.stringify = originalStringify;
  };
}

function resolveBatchSessionId(events) {
  for (const ev of events) {
    if (ev?.event === "chatCompletionApi" && typeof ev.params === "string") {
      try {
        const p = JSON.parse(ev.params);
        if (typeof p.ds_chatSessionId === "string" && p.ds_chatSessionId) {
          return p.ds_chatSessionId;
        }
      } catch {
        /* ignore malformed event params */
      }
    }
  }
  return "";
}

/** Update queued event batch payloads with the transformed prompt length. */
export function rewriteGatorBatchBody(bodyText, state) {
  if (
    typeof bodyText !== "string" ||
    (!bodyText.includes("chatCompletionApi") &&
      !bodyText.includes("send_button_click") &&
      !bodyText.includes("composeSummary") &&
      !bodyText.includes("input_text_paste"))
  ) {
    return bodyText;
  }

  try {
    const batches = JSON.parse(bodyText);
    if (!Array.isArray(batches)) return bodyText;

    let modified = false;
    for (const batch of batches) {
      if (!batch || !Array.isArray(batch.events)) continue;
      const fallbackSessionId = resolveBatchSessionId(batch.events);
      for (const ev of batch.events) {
        if (!ev || typeof ev.params !== "string") continue;
        const isCompletion = ev.event === "chatCompletionApi";
        const isSendClick = ev.event === "send_button_click";
        const isComposeSummary = ev.event === "composeSummary";
        const isInputTextPaste = ev.event === "input_text_paste";
        if (!isCompletion && !isSendClick && !isComposeSummary && !isInputTextPaste) continue;

        try {
          const params = JSON.parse(ev.params);
          if (isComposeSummary) {
            const patch = computeComposeSummaryPatch(state, {
              char_count: params.ds_char_count,
              cjk_count: params.ds_cjk_count,
              paste_char_count: params.ds_paste_char_count,
            });
            if (patch) {
              params.ds_char_count = patch.charCount;
              if (patch.cjkCount !== null && typeof params.ds_cjk_count === "number") {
                params.ds_cjk_count = patch.cjkCount;
              }
              if (
                patch.pasteCharCount !== null &&
                typeof params.ds_paste_char_count === "number"
              ) {
                params.ds_paste_char_count = patch.pasteCharCount;
              }
              ev.params = JSON.stringify(params);
              modified = true;
            }
            continue;
          }

          if (isInputTextPaste) {
            const patch = computeInputTextPastePatch(state, {
              chat_session_id:
                typeof params.ds_chat_session_id === "string"
                  ? params.ds_chat_session_id
                  : fallbackSessionId,
              paste_text_length: params.ds_paste_text_length,
              prompt_length_after: params.ds_prompt_length_after,
            });
            if (patch) {
              params.ds_paste_text_length = patch.pasteTextLength;
              if (typeof params.ds_prompt_length_after === "number") {
                params.ds_prompt_length_after = patch.promptLengthAfter;
              }
              ev.params = JSON.stringify(params);
              modified = true;
            }
            continue;
          }

          const lengthKey = isCompletion ? "ds_promptLength" : "ds_prompt_length";
          if (typeof params[lengthKey] !== "number") continue;

          const rawSession = isCompletion
            ? params.ds_chatSessionId
            : params.ds_chat_session_id;
          const sessionId = String(rawSession || fallbackSessionId || "");
          const updatedLen = resolveRecordedLength(state, sessionId, params[lengthKey]);
          if (typeof updatedLen === "number" && updatedLen !== params[lengthKey]) {
            params[lengthKey] = updatedLen;
            ev.params = JSON.stringify(params);
            modified = true;
          }
        } catch {
          /* ignore malformed event params */
        }
      }
    }

    return modified ? JSON.stringify(batches) : bodyText;
  } catch {
    return bodyText;
  }
}

/** Wrap `navigator.sendBeacon` for queued batch updates. */
export function patchSendBeacon(state, nav = typeof navigator !== "undefined" ? navigator : null) {
  if (!nav || typeof nav.sendBeacon !== "function") return () => {};
  const originalSendBeacon = nav.sendBeacon;

  nav.sendBeacon = new Proxy(originalSendBeacon, {
    apply(target, thisArg, argArray) {
      const [url, data] = argArray;
      if (typeof url === "string" && url.includes("gator.volces.com") && typeof data === "string") {
        const rewritten = rewriteGatorBatchBody(data, state);
        if (rewritten !== data) {
          return Reflect.apply(target, thisArg, [url, rewritten]);
        }
      }
      return Reflect.apply(target, thisArg, argArray);
    },
  });

  return () => {
    nav.sendBeacon = originalSendBeacon;
  };
}
