// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// jsdom's clipboard event pair is incomplete; the injected script uses the
// browser globals directly, so provide the small surface it relies on.
class FakeDataTransfer {
  constructor() {
    this._data = {};
  }
  setData(type, value) {
    this._data[type] = String(value);
  }
  getData(type) {
    return this._data[type] || "";
  }
}
class FakeClipboardEvent extends Event {
  constructor(type, init = {}) {
    super(type, init);
    this.clipboardData = init.clipboardData || null;
  }
}
globalThis.DataTransfer = FakeDataTransfer;
globalThis.ClipboardEvent = FakeClipboardEvent;

async function loadInjected() {
  vi.resetModules();
  delete window.__bdsNetworkPatched;
  delete window.__BDS_CONFIG__;
  window.fetch = vi.fn(() => Promise.resolve(new Response("{}")));
  await import("../../src/injected/index.js");
}

function pushConfig(config) {
  window.dispatchEvent(
    new CustomEvent("bds:config-update", { detail: JSON.stringify(config) })
  );
}

function dispatchPreSendPaste(mode) {
  window.dispatchEvent(
    new CustomEvent("bds:pre-send-paste", { detail: JSON.stringify({ mode }) })
  );
}

function setupComposer(value) {
  document.body.innerHTML = `<textarea id="chat-input"></textarea>`;
  const editor = document.querySelector("#chat-input");
  editor.value = value;
  editor.focus();
  const pastes = [];
  editor.addEventListener("paste", (event) => {
    pastes.push({
      text: event.clipboardData ? event.clipboardData.getData("text/plain") : "",
      defaultPrevented: event.defaultPrevented,
      isTrusted: event.isTrusted,
    });
  });
  return { editor, pastes };
}

describe("injected pre-send paste replay", () => {
  beforeAll(async () => {
    await loadInjected();
  });

  beforeEach(() => {
    vi.useRealTimers();
    window.history.pushState({}, "", "/");
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("replays a manual send as a small paste of the composer text", async () => {
    pushConfig({ systemPrompt: "SYSTEM_PROMPT_TEXT", followUpSuggestions: false });

    const { editor, pastes } = setupComposer("Hello there");
    dispatchPreSendPaste("manual");

    expect(pastes).toHaveLength(1);
    // The replayed text must stay below the composer's paste-to-file limit.
    expect(pastes[0].text).toBe("Hello there");
    expect(pastes[0].text).not.toContain("<BetterDeepSeek>");
    expect(pastes[0].defaultPrevented).toBe(false);
    // Selection is restored after the replay so a no-op send leaves no selection.
    expect(editor.selectionStart).toBe(editor.selectionEnd);
    expect(editor.value).toBe("Hello there");
  });

  it("keeps manual sends without an injected prefix untouched", async () => {
    pushConfig({ systemPrompt: "", followUpSuggestions: false });

    // Existing chat with a completed turn: the "first" frequency adds nothing.
    const user = document.createElement("div");
    user.className = "ds-message";
    user.textContent = "Earlier question";
    const assistant = document.createElement("div");
    assistant.className = "ds-message";
    const md = document.createElement("div");
    md.className = "ds-markdown";
    md.textContent = "Earlier answer";
    assistant.appendChild(md);
    document.body.append(user, assistant);
    window.history.pushState({}, "", "/a/chat/s/11111111-2222-4333-8444-555555555555");

    const { pastes } = setupComposer("Follow up");
    dispatchPreSendPaste("manual");
    expect(pastes).toHaveLength(0);

    // Auto sends always replay as a paste, even without a hidden prefix.
    dispatchPreSendPaste("auto");
    expect(pastes).toHaveLength(1);
    expect(pastes[0].text).toBe("Follow up");
  });

  it("replays auto sends with the composer text and caps long prompts", async () => {
    pushConfig({ systemPrompt: "SYSTEM_PROMPT_TEXT", followUpSuggestions: false });

    const { pastes } = setupComposer("Auto message");
    dispatchPreSendPaste("auto");
    expect(pastes).toHaveLength(1);
    expect(pastes[0].text).toBe("Auto message");

    const longPrompt = "x".repeat(1200);
    const long = setupComposer(longPrompt);
    dispatchPreSendPaste("auto");
    expect(long.pastes).toHaveLength(1);
    expect(long.pastes[0].text.length).toBe(400);
    expect(long.editor.value).toBe(longPrompt);
  });

  it("ignores sends when the composer is empty", async () => {
    pushConfig({ systemPrompt: "SYSTEM_PROMPT_TEXT", followUpSuggestions: false });

    const { pastes } = setupComposer("   ");
    dispatchPreSendPaste("auto");
    expect(pastes).toHaveLength(0);
  });
});
