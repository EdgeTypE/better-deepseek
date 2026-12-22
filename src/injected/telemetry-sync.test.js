// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  consumePreparedTimestamp,
  installInputTracker,
  patchSendBeacon,
  patchTelemetryStringify,
  prepareMutatedPromptPreview,
  recordActualPromptLength,
  recordComposerText,
  rewriteGatorBatchBody,
} from "./telemetry-sync.js";
import { mutatePayload } from "./payload-mutator.js";

function makeState(overrides = {}) {
  return {
    config: {
      systemPrompt: "SYSTEM_INSTRUCTIONS",
      systemPromptEntries: [],
      skills: [],
      memories: [],
      activeCharacter: null,
      mcpToolSchemas: [],
      injectSystemDateTime: false,
      ...overrides,
    },
    hasInjected: vi.fn(() => false),
    markInjected: vi.fn(),
    pendingQuoteContext: { text: "quoted snippet" },
  };
}

describe("telemetry-sync", () => {
  const originalStringify = JSON.stringify;

  afterEach(() => {
    JSON.stringify = originalStringify;
    document.body.innerHTML = "";
  });

  it("updates chatCompletionApi promptLength in JSON.stringify without consuming one-shot state", () => {
    const state = makeState();
    const restore = patchTelemetryStringify(state, JSON, document);

    expect(Function.prototype.toString.call(JSON.stringify)).toContain("[native code]");

    const rawPrompt = "Hello world";
    recordComposerText(state, rawPrompt);

    const serialized = JSON.stringify({
      event_name: "chatCompletionApi",
      event_params: {
        scene: "completion",
        chatSessionId: "sess-1",
        modelType: "default",
        promptLength: rawPrompt.length,
      },
    });

    const parsed = JSON.parse(serialized);
    // One-shot quote context and markInjected must NOT be consumed during preview
    expect(state.pendingQuoteContext).toEqual({ text: "quoted snippet" });
    expect(state.markInjected).not.toHaveBeenCalled();

    // Now run the real mutation with the staged timestamp and confirm exact length match
    const realPayload = {
      chat_session_id: "sess-1",
      parent_message_id: null,
      model_type: "default",
      prompt: rawPrompt,
    };
    const now = consumePreparedTimestamp(realPayload, state);
    mutatePayload(realPayload, state, { now });

    expect(parsed.event_params.promptLength).toBe(realPayload.prompt.length);
    expect(state.pendingQuoteContext).toBeNull();
    expect(state.markInjected).toHaveBeenCalledWith("sess-1");

    restore();
  });

  it("captures textarea input via installInputTracker and matches trimmed lengths", () => {
    const state = makeState();
    const ta = document.createElement("textarea");
    document.body.appendChild(ta);
    const cleanup = installInputTracker(state, document);

    ta.value = "  hi there  ";
    ta.dispatchEvent(new Event("input", { bubbles: true }));

    const restore = patchTelemetryStringify(state, JSON, document);
    const serialized = JSON.stringify({
      event_name: "chatCompletionApi",
      event_params: {
        scene: "completion",
        chatSessionId: "sess-2",
        modelType: "default",
        promptLength: "hi there".length,
      },
    });

    const parsed = JSON.parse(serialized);
    expect(parsed.event_params.promptLength).toBeGreaterThan("hi there".length);

    restore();
    cleanup();
    ta.remove();
  });

  it("rewrites ds_promptLength in gator.volces.com/list batches and sendBeacon", () => {
    const state = makeState();
    const payload = { chat_session_id: "sess-3", prompt: "test" };
    recordActualPromptLength(state, payload, 4, 512);

    const gatorBody = JSON.stringify([
      {
        events: [
          {
            event: "chatCompletionApi",
            params: JSON.stringify({
              ds_chatSessionId: "sess-3",
              ds_promptLength: 4,
              ds_scene: "completion",
            }),
          },
          {
            event: "SSENetReady",
            params: JSON.stringify({ ds_chat_session_id: "sess-3" }),
          },
        ],
      },
    ]);

    const rewritten = rewriteGatorBatchBody(gatorBody, state);
    const batches = JSON.parse(rewritten);
    const params = JSON.parse(batches[0].events[0].params);
    expect(params.ds_promptLength).toBe(512);

    const spy = vi.fn(() => true);
    const fakeNav = { sendBeacon: spy };
    const restoreBeacon = patchSendBeacon(state, fakeNav);
    expect(Function.prototype.toString.call(fakeNav.sendBeacon)).toContain("[native code]");

    fakeNav.sendBeacon("https://gator.volces.com/list", gatorBody);
    expect(spy).toHaveBeenCalledWith("https://gator.volces.com/list", rewritten);
    restoreBeacon();
  });

  it("treats brand-new chat with optimistic user + empty assistant placeholder as first turn", () => {
    const user = document.createElement("div");
    user.className = "ds-message d29f3d7d";
    user.textContent = "Hello";
    const placeholder = document.createElement("div");
    placeholder.className = "ds-message";
    document.body.append(user, placeholder);

    const state = makeState();
    const restore = patchTelemetryStringify(state, JSON, document);
    recordComposerText(state, "Hello");

    const serialized = JSON.stringify({
      event_name: "chatCompletionApi",
      event_params: {
        scene: "completion",
        chatSessionId: "new-sess",
        modelType: "default",
        promptLength: "Hello".length,
      },
    });
    const parsed = JSON.parse(serialized);

    const realPayload = {
      chat_session_id: "new-sess",
      parent_message_id: null,
      model_type: "default",
      prompt: "Hello",
    };
    const now = consumePreparedTimestamp(realPayload, state);
    mutatePayload(realPayload, state, { now });

    expect(parsed.event_params.promptLength).toBe(realPayload.prompt.length);
    expect(realPayload.prompt).toContain("SYSTEM_INSTRUCTIONS");
    restore();
  });

  it("matches multi-prompt schedule lengths after F5 reload on an existing chat", () => {
    for (let i = 0; i < 2; i++) {
      const u = document.createElement("div");
      u.className = "ds-message d29f3d7d";
      u.textContent = `U${i}`;
      const a = document.createElement("div");
      a.className = "ds-message";
      const md = document.createElement("div");
      md.className = "ds-markdown";
      md.textContent = `A${i}`;
      a.appendChild(md);
      document.body.append(u, a);
    }

    const state = makeState({
      systemPrompt: "",
      systemPromptEntries: [
        { id: "e1", content: "FIRST_ENTRY", enabled: true, schedule: { type: "first", everyNTurns: 1 } },
        { id: "e2", content: "ALWAYS_ENTRY", enabled: true, schedule: { type: "always", everyNTurns: 1 } },
        { id: "e3", content: "INTERVAL_3", enabled: true, schedule: { type: "interval", everyNTurns: 3 } },
      ],
    });
    state.getInjectedEntries = () => [];
    state.markEntryInjected = vi.fn();

    const restore = patchTelemetryStringify(state, JSON, document);
    recordComposerText(state, "Turn 3");

    const serialized = JSON.stringify({
      event_name: "chatCompletionApi",
      event_params: {
        scene: "completion",
        chatSessionId: "existing-sess",
        modelType: "default",
        promptLength: "Turn 3".length,
      },
    });
    const parsed = JSON.parse(serialized);

    const realPayload = {
      chat_session_id: "existing-sess",
      parent_message_id: 4,
      model_type: "default",
      prompt: "Turn 3",
    };
    const now = consumePreparedTimestamp(realPayload, state);
    mutatePayload(realPayload, state, { now });

    expect(parsed.event_params.promptLength).toBe(realPayload.prompt.length);
    expect(realPayload.prompt).toContain("ALWAYS_ENTRY");
    expect(realPayload.prompt).not.toContain("FIRST_ENTRY");
    expect(realPayload.prompt).not.toContain("INTERVAL_3");
    restore();
  });

  it("handles file-only zero-length prompts", () => {
    const state = makeState();
    const restore = patchTelemetryStringify(state, JSON, document);

    const serialized = JSON.stringify({
      event_name: "chatCompletionApi",
      event_params: {
        scene: "completion",
        chatSessionId: "file-only-sess",
        modelType: "default",
        promptLength: 0,
      },
    });
    const parsed = JSON.parse(serialized);
    const realPayload = {
      chat_session_id: "file-only-sess",
      parent_message_id: null,
      model_type: "default",
      prompt: "",
    };
    const now = consumePreparedTimestamp(realPayload, state);
    mutatePayload(realPayload, state, { now });

    expect(parsed.event_params.promptLength).toBe(realPayload.prompt.length);
    restore();
  });

  it("keeps send_button_click and chatCompletionApi aligned across JSON.stringify, XHR, and gator batches", () => {
    const state = makeState();
    const restore = patchTelemetryStringify(state, JSON, document);

    const rawPrompt = 'Merhaba, sadece tek kelimeyle "Tamam" yaz.';
    recordComposerText(state, rawPrompt);

    const sendClickJson = JSON.stringify({
      event_name: "send_button_click",
      event_params: {
        chat_session_id: "sess-align",
        model_type: "default",
        is_edit_mode: 0,
        prompt_length: rawPrompt.length,
      },
    });
    const completionJson = JSON.stringify({
      event_name: "chatCompletionApi",
      event_params: {
        scene: "completion",
        chatSessionId: "sess-align",
        modelType: "default",
        promptLength: rawPrompt.length,
      },
    });

    const sendClickParsed = JSON.parse(sendClickJson);
    const completionParsed = JSON.parse(completionJson);

    expect(state.pendingQuoteContext).toEqual({ text: "quoted snippet" });
    expect(state.markInjected).not.toHaveBeenCalled();

    const realPayload = {
      chat_session_id: "sess-align",
      parent_message_id: null,
      model_type: "default",
      prompt: rawPrompt,
    };
    const now = consumePreparedTimestamp(realPayload, state);
    mutatePayload(realPayload, state, { now });
    recordActualPromptLength(state, realPayload, rawPrompt.length, realPayload.prompt.length);

    expect(sendClickParsed.event_params.prompt_length).toBe(realPayload.prompt.length);
    expect(completionParsed.event_params.promptLength).toBe(realPayload.prompt.length);

    const gatorBody = JSON.stringify([
      {
        events: [
          {
            event: "chatCompletionApi",
            params: JSON.stringify({
              ds_chatSessionId: "sess-align",
              ds_promptLength: rawPrompt.length,
            }),
          },
          {
            event: "send_button_click",
            params: JSON.stringify({
              ds_chat_session_id: "sess-align",
              ds_prompt_length: rawPrompt.length,
            }),
          },
        ],
      },
    ]);

    const rewritten = JSON.parse(rewriteGatorBatchBody(gatorBody, state));
    const compParams = JSON.parse(rewritten[0].events[0].params);
    const clickParams = JSON.parse(rewritten[0].events[1].params);
    expect(compParams.ds_promptLength).toBe(realPayload.prompt.length);
    expect(clickParams.ds_prompt_length).toBe(realPayload.prompt.length);

    restore();
  });

  it("aligns send_button_click on a brand-new chat before chat_session_id is assigned", () => {
    const state = makeState();
    const restore = patchTelemetryStringify(state, JSON, document);

    const rawPrompt = "First message";
    recordComposerText(state, rawPrompt);

    const sendClickParsed = JSON.parse(
      JSON.stringify({
        event_name: "send_button_click",
        event_params: {
          chat_session_id: "",
          model_type: "default",
          is_edit_mode: 0,
          prompt_length: rawPrompt.length,
        },
      })
    );
    const completionParsed = JSON.parse(
      JSON.stringify({
        event_name: "chatCompletionApi",
        event_params: {
          scene: "completion",
          chatSessionId: "created-uuid-123",
          modelType: "default",
          promptLength: rawPrompt.length,
        },
      })
    );

    const realPayload = {
      chat_session_id: "created-uuid-123",
      parent_message_id: null,
      model_type: "default",
      prompt: rawPrompt,
    };
    const now = consumePreparedTimestamp(realPayload, state);
    mutatePayload(realPayload, state, { now });
    recordActualPromptLength(state, realPayload, rawPrompt.length, realPayload.prompt.length);

    expect(sendClickParsed.event_params.prompt_length).toBe(realPayload.prompt.length);
    expect(completionParsed.event_params.promptLength).toBe(realPayload.prompt.length);

    const gatorBody = JSON.stringify([
      {
        events: [
          {
            event: "chatCompletionApi",
            params: JSON.stringify({
              ds_chatSessionId: "created-uuid-123",
              ds_promptLength: rawPrompt.length,
            }),
          },
          {
            event: "send_button_click",
            params: JSON.stringify({
              ds_chat_session_id: "",
              ds_prompt_length: rawPrompt.length,
            }),
          },
        ],
      },
    ]);

    const rewritten = JSON.parse(rewriteGatorBatchBody(gatorBody, state));
    const clickParams = JSON.parse(rewritten[0].events[1].params);
    expect(clickParams.ds_prompt_length).toBe(realPayload.prompt.length);

    restore();
  });

  it("keeps send_button_click, chatCompletionApi, and XHR aligned when editing message 1", () => {
    const firstMsg = document.createElement("div");
    firstMsg.className = "ds-message";
    const editTa = document.createElement("textarea");
    editTa.value = "Edited first message";
    firstMsg.appendChild(editTa);

    const replyMsg = document.createElement("div");
    replyMsg.className = "ds-message";
    const md = document.createElement("div");
    md.className = "ds-markdown";
    md.textContent = "Previous reply";
    replyMsg.appendChild(md);
    document.body.append(firstMsg, replyMsg);

    const state = makeState();
    const restore = patchTelemetryStringify(state, JSON, document);
    recordComposerText(state, editTa.value);

    const sendClickParsed = JSON.parse(
      JSON.stringify({
        event_name: "send_button_click",
        event_params: {
          chat_session_id: "edit-sess-1",
          model_type: "default",
          is_edit_mode: 1,
          prompt_length: editTa.value.length,
        },
      })
    );
    const completionParsed = JSON.parse(
      JSON.stringify({
        event_name: "chatCompletionApi",
        event_params: {
          scene: "editMessage",
          chatSessionId: "edit-sess-1",
          modelType: "default",
          messageId: "1",
          promptLength: editTa.value.length,
        },
      })
    );

    const realPayload = {
      chat_session_id: "edit-sess-1",
      message_id: 1,
      prompt: editTa.value,
    };
    const now = consumePreparedTimestamp(realPayload, state);
    mutatePayload(realPayload, state, { now });

    expect(realPayload.prompt).toContain("SYSTEM_INSTRUCTIONS");
    expect(sendClickParsed.event_params.prompt_length).toBe(realPayload.prompt.length);
    expect(completionParsed.event_params.promptLength).toBe(realPayload.prompt.length);

    restore();
  });

  it("detects editing message 1 when the edit textarea is rendered as a sibling next to .ds-message", () => {
    const firstWrapper = document.createElement("div");
    const firstMsg = document.createElement("div");
    firstMsg.className = "ds-message";
    const editBox = document.createElement("div");
    const editTa = document.createElement("textarea");
    editTa.value = "Edited sibling first message";
    editBox.appendChild(editTa);
    firstWrapper.append(firstMsg, editBox);

    const replyWrapper = document.createElement("div");
    const replyMsg = document.createElement("div");
    replyMsg.className = "ds-message";
    const md = document.createElement("div");
    md.className = "ds-markdown";
    md.textContent = "Previous reply";
    replyMsg.appendChild(md);
    replyWrapper.appendChild(replyMsg);

    const composerWrapper = document.createElement("div");
    const composerTa = document.createElement("textarea");
    composerWrapper.appendChild(composerTa);

    document.body.append(firstWrapper, replyWrapper, composerWrapper);

    const state = makeState();
    const restore = patchTelemetryStringify(state, JSON, document);
    recordComposerText(state, editTa.value);

    const sendClickParsed = JSON.parse(
      JSON.stringify({
        event_name: "send_button_click",
        event_params: {
          chat_session_id: "edit-sibling-1",
          model_type: "default",
          is_edit_mode: 1,
          prompt_length: editTa.value.length,
        },
      })
    );
    const completionParsed = JSON.parse(
      JSON.stringify({
        event_name: "chatCompletionApi",
        event_params: {
          scene: "editMessage",
          chatSessionId: "edit-sibling-1",
          modelType: "default",
          messageId: "1",
          promptLength: editTa.value.length,
        },
      })
    );

    const realPayload = {
      chat_session_id: "edit-sibling-1",
      message_id: 1,
      prompt: editTa.value,
    };
    const now = consumePreparedTimestamp(realPayload, state);
    mutatePayload(realPayload, state, { now });

    expect(realPayload.prompt).toContain("SYSTEM_INSTRUCTIONS");
    expect(sendClickParsed.event_params.prompt_length).toBe(realPayload.prompt.length);
    expect(completionParsed.event_params.promptLength).toBe(realPayload.prompt.length);

    restore();
  });

  it("does not treat editing message 3 as editing message 1 when wrapper siblings exist", () => {
    const firstWrapper = document.createElement("div");
    const firstMsg = document.createElement("div");
    firstMsg.className = "ds-message";
    firstMsg.textContent = "First user prompt";
    firstWrapper.appendChild(firstMsg);

    const thirdWrapper = document.createElement("div");
    const thirdMsg = document.createElement("div");
    thirdMsg.className = "ds-message";
    const editBox = document.createElement("div");
    const editTa = document.createElement("textarea");
    editTa.value = "Edited later user message";
    editBox.appendChild(editTa);
    thirdWrapper.append(thirdMsg, editBox);

    document.body.append(firstWrapper, thirdWrapper);

    const state = makeState({ injectSystemDateTime: false });
    const restore = patchTelemetryStringify(state, JSON, document);
    recordComposerText(state, editTa.value);

    const sendClickParsed = JSON.parse(
      JSON.stringify({
        event_name: "send_button_click",
        event_params: {
          chat_session_id: "edit-sibling-3",
          model_type: "default",
          is_edit_mode: 1,
          prompt_length: editTa.value.length,
        },
      })
    );

    const realPayload = {
      chat_session_id: "edit-sibling-3",
      message_id: 3,
      parent_message_id: 2,
      prompt: editTa.value,
    };
    const now = consumePreparedTimestamp(realPayload, state);
    mutatePayload(realPayload, state, { now });

    expect(realPayload.prompt).not.toContain("SYSTEM_INSTRUCTIONS");
    expect(sendClickParsed.event_params.prompt_length).toBe(realPayload.prompt.length);

    restore();
  });

  it("stages a pre-send preview and aligns composeSummary char counts with the wire prompt", () => {
    const state = makeState();
    const restore = patchTelemetryStringify(state, JSON, document);

    const rawPrompt = "Merhaba dunya";
    const preview = prepareMutatedPromptPreview(state, {
      rawPrompt,
      sessionId: "sess-compose",
      doc: document,
    });
    expect(preview.changed).toBe(true);
    expect(preview.mutatedPrompt).toContain("SYSTEM_INSTRUCTIONS");
    const wireChars = Array.from(preview.mutatedPrompt).length;

    // The replayed paste carries only a small slice of the composer text.
    const paste = JSON.parse(
      JSON.stringify({
        event_name: "input_text_paste",
        event_params: {
          chat_session_id: "sess-compose",
          model_type: "default",
          is_edit_mode: 0,
          paste_text_length: rawPrompt.length,
          prompt_length_before: rawPrompt.length,
          prompt_length_after: rawPrompt.length,
        },
      })
    );
    expect(paste.event_params.paste_text_length).toBe(wireChars);
    expect(paste.event_params.prompt_length_after).toBe(preview.mutatedPrompt.length);
    expect(paste.event_params.prompt_length_before).toBe(rawPrompt.length);

    const sendClick = JSON.parse(
      JSON.stringify({
        event_name: "send_button_click",
        event_params: {
          chat_session_id: "sess-compose",
          model_type: "default",
          is_edit_mode: 0,
          prompt_length: rawPrompt.length,
        },
      })
    );
    const compose = JSON.parse(
      JSON.stringify({
        event_name: "composeSummary",
        event_params: {
          char_count: rawPrompt.length,
          cjk_count: 0,
          keydown_count: 0,
          paste_char_count: rawPrompt.length,
          ime_segment_count: 0,
          writing_ms: 1200,
        },
      })
    );
    const completion = JSON.parse(
      JSON.stringify({
        event_name: "chatCompletionApi",
        event_params: {
          scene: "completion",
          chatSessionId: "sess-compose",
          modelType: "default",
          promptLength: rawPrompt.length,
        },
      })
    );

    expect(sendClick.event_params.prompt_length).toBe(preview.mutatedPrompt.length);
    expect(completion.event_params.promptLength).toBe(preview.mutatedPrompt.length);
    expect(compose.event_params.char_count).toBe(wireChars);
    expect(compose.event_params.paste_char_count).toBe(wireChars);

    const realPayload = {
      chat_session_id: "sess-compose",
      parent_message_id: null,
      model_type: "default",
      prompt: rawPrompt,
    };
    const now = consumePreparedTimestamp(realPayload, state);
    mutatePayload(realPayload, state, { now });
    expect(realPayload.prompt).toBe(preview.mutatedPrompt);
    expect(compose.event_params.char_count).toBe(Array.from(realPayload.prompt).length);

    recordActualPromptLength(
      state,
      realPayload,
      rawPrompt.length,
      realPayload.prompt.length,
      rawPrompt,
      realPayload.prompt
    );
    const gatorBody = JSON.stringify([
      {
        events: [
          {
            event: "composeSummary",
            params: JSON.stringify({
              ds_char_count: rawPrompt.length,
              ds_cjk_count: 0,
              ds_paste_char_count: rawPrompt.length,
            }),
          },
          {
            event: "input_text_paste",
            params: JSON.stringify({
              ds_chat_session_id: "sess-compose",
              ds_paste_text_length: rawPrompt.length,
              ds_prompt_length_before: rawPrompt.length,
              ds_prompt_length_after: rawPrompt.length,
            }),
          },
        ],
      },
    ]);
    const rewritten = JSON.parse(rewriteGatorBatchBody(gatorBody, state));
    const params = JSON.parse(rewritten[0].events[0].params);
    expect(params.ds_char_count).toBe(wireChars);
    expect(params.ds_paste_char_count).toBe(wireChars);
    const pasteParams = JSON.parse(rewritten[0].events[1].params);
    expect(pasteParams.ds_paste_text_length).toBe(wireChars);
    expect(pasteParams.ds_prompt_length_after).toBe(realPayload.prompt.length);
    expect(pasteParams.ds_prompt_length_before).toBe(rawPrompt.length);

    restore();
  });

  it("keeps composeSummary untouched when the send carries no injected prefix", () => {
    for (let i = 0; i < 2; i++) {
      const u = document.createElement("div");
      u.className = "ds-message";
      u.textContent = `U${i}`;
      const a = document.createElement("div");
      a.className = "ds-message";
      const md = document.createElement("div");
      md.className = "ds-markdown";
      md.textContent = `A${i}`;
      a.appendChild(md);
      document.body.append(u, a);
    }

    const state = makeState({ systemPrompt: "" });
    state.pendingQuoteContext = null;
    const restore = patchTelemetryStringify(state, JSON, document);
    const rawPrompt = "Later turn";

    const preview = prepareMutatedPromptPreview(state, {
      rawPrompt,
      sessionId: "sess-no-prefix",
      doc: document,
    });
    expect(preview.changed).toBe(false);
    expect(preview.mutatedPrompt).toBe(rawPrompt);

    const compose = JSON.parse(
      JSON.stringify({
        event_name: "composeSummary",
        event_params: {
          char_count: rawPrompt.length,
          cjk_count: 0,
          keydown_count: rawPrompt.length,
          paste_char_count: 0,
        },
      })
    );
    expect(compose.event_params.char_count).toBe(rawPrompt.length);

    restore();
  });

  it("counts Han characters added by the injected prefix in composeSummary", () => {
    const state = makeState({ systemPrompt: "系统提示词" });
    const restore = patchTelemetryStringify(state, JSON, document);
    const rawPrompt = "hello";

    const preview = prepareMutatedPromptPreview(state, {
      rawPrompt,
      sessionId: "sess-cjk",
      doc: document,
    });
    expect(preview.changed).toBe(true);

    const compose = JSON.parse(
      JSON.stringify({
        event_name: "composeSummary",
        event_params: {
          char_count: rawPrompt.length,
          cjk_count: 0,
          keydown_count: 5,
          paste_char_count: 0,
        },
      })
    );
    const wire = Array.from(preview.mutatedPrompt);
    expect(compose.event_params.char_count).toBe(wire.length);
    expect(compose.event_params.cjk_count).toBe(
      wire.filter((ch) => /\p{Script=Han}/u.test(ch)).length
    );

    restore();
  });
});
