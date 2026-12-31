// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";
import state from "./state.js";
import { resetAppState } from "../../tests/helpers/app-state.js";

const readerMocks = vi.hoisted(() => ({
  fetchAndConvertWebPage: vi.fn(),
  fetchGitHubRepo: vi.fn(),
  fetchTwitterTweet: vi.fn(),
  fetchYouTubeData: vi.fn(),
  searchWeb: vi.fn(),
}));

vi.mock("./files/web-reader.js", () => ({
  fetchAndConvertWebPage: readerMocks.fetchAndConvertWebPage,
}));
vi.mock("./files/github-reader.js", () => ({
  fetchGitHubRepo: readerMocks.fetchGitHubRepo,
}));
vi.mock("./files/twitter-reader.js", () => ({
  fetchTwitterTweet: readerMocks.fetchTwitterTweet,
}));
vi.mock("./files/youtube-reader.js", () => ({
  fetchYouTubeData: readerMocks.fetchYouTubeData,
}));
vi.mock("./files/search-reader.js", () => ({
  searchWeb: readerMocks.searchWeb,
  resolveSearchProviders: (preferred) => preferred || [],
}));

function setupDom() {
  document.body.innerHTML = `
    <textarea id="chat-input"></textarea>
    <button title="Send message"></button>
  `;
  return {
    editor: document.querySelector("#chat-input"),
    sendButton: document.querySelector("button"),
  };
}

async function importAuto() {
  vi.resetModules();
  return await import("./auto.js");
}

function rect(left, top, width, height) {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON() {
      return this;
    },
  };
}

function collectPasteEvents() {
  const events = [];
  const handler = (event) => {
    let detail = event.detail;
    if (typeof detail === "string") {
      try {
        detail = JSON.parse(detail);
      } catch {
        detail = {};
      }
    }
    events.push({ mode: detail?.mode, at: Date.now() });
  };
  window.addEventListener("bds:pre-send-paste", handler);
  return { events, cleanup: () => window.removeEventListener("bds:pre-send-paste", handler) };
}

describe("auto send signals", () => {
  beforeEach(() => {
    resetAppState();
    vi.useFakeTimers();
    Object.values(readerMocks).forEach((mock) => mock.mockReset());
  });

  it("clicks the send button with pointer coordinates before the click", async () => {
    const { editor, sendButton } = setupDom();
    sendButton.getBoundingClientRect = () => rect(100, 200, 34, 34);
    const clicks = [];
    sendButton.addEventListener("click", (event) => clicks.push(event));
    const order = [];
    const paste = collectPasteEvents();
    const origPush = paste.events.push.bind(paste.events);
    paste.events.push = (item) => {
      order.push("paste");
      return origPush(item);
    };
    sendButton.addEventListener("click", () => order.push("click"));

    const { injectPureTextAndSend } = await importAuto();
    const pending = injectPureTextAndSend("Auto message");
    await vi.advanceTimersByTimeAsync(1_600);
    await pending;

    expect(editor.value).toBe("Auto message");
    expect(clicks).toHaveLength(1);
    const event = clicks[0];
    expect(event.clientX).toBeGreaterThanOrEqual(100 + 17 - 5);
    expect(event.clientX).toBeLessThanOrEqual(100 + 17 + 5);
    expect(event.clientY).toBeGreaterThanOrEqual(200 + 17 - 5);
    expect(event.clientY).toBeLessThanOrEqual(200 + 17 + 5);

    expect(paste.events).toHaveLength(1);
    expect(paste.events[0].mode).toBe("auto");
    expect(order).toEqual(["paste", "click"]);

    paste.cleanup();
  });

  it("falls back to click() when the send button has no layout box", async () => {
    const { sendButton } = setupDom();
    sendButton.click = vi.fn();

    const { injectPureTextAndSend } = await importAuto();
    const pending = injectPureTextAndSend("Fallback click");
    await vi.advanceTimersByTimeAsync(1_600);
    await pending;

    expect(sendButton.click).toHaveBeenCalledOnce();
  });

  it("replays a manual send as a paste on send-button pointerdown and does not double-dispatch", async () => {
    const { editor, sendButton } = setupDom();
    editor.value = "Manual prompt";
    const paste = collectPasteEvents();
    const { installSendPasteHooks } = await importAuto();
    const cleanup = installSendPasteHooks(document);

    sendButton.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    expect(paste.events).toHaveLength(1);
    expect(paste.events[0].mode).toBe("manual");

    // The click that follows the same press must not replay the paste again.
    sendButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(paste.events).toHaveLength(1);

    cleanup();
    paste.cleanup();
  });

  it("replays a manual Enter send once and ignores modified Enter / BDS-owned editors", async () => {
    const { editor } = setupDom();
    editor.value = "Enter prompt";
    const paste = collectPasteEvents();
    const { installSendPasteHooks } = await importAuto();
    const cleanup = installSendPasteHooks(document);

    editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(paste.events).toHaveLength(1);
    expect(paste.events[0].mode).toBe("manual");

    editor.value = "Shift enter";
    editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }));
    expect(paste.events).toHaveLength(1);

    editor.value = "Composing";
    editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }));
    expect(paste.events).toHaveLength(1);

    const owned = document.createElement("div");
    owned.className = "bds-question-panel";
    const ownedTextarea = document.createElement("textarea");
    ownedTextarea.value = "BDS owned";
    owned.appendChild(ownedTextarea);
    document.body.appendChild(owned);
    ownedTextarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(paste.events).toHaveLength(1);

    cleanup();
    paste.cleanup();
  });

  it("holds an automatic send while the document is hidden and replays the paste after it becomes visible", async () => {
    const { editor, sendButton } = setupDom();
    sendButton.getBoundingClientRect = () => rect(100, 200, 34, 34);
    const clicks = [];
    sendButton.addEventListener("click", () => clicks.push(Date.now()));
    const paste = collectPasteEvents();

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });

    try {
      const { injectPureTextAndSend } = await importAuto();
      const pending = injectPureTextAndSend("Hidden auto message");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(clicks).toHaveLength(0);
      expect(paste.events).toHaveLength(0);

      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => "visible",
      });
      document.dispatchEvent(new Event("visibilitychange"));
      for (let i = 0; i < 5; i++) await Promise.resolve();
      await vi.advanceTimersByTimeAsync(1_600);
      await pending;

      expect(editor.value).toBe("Hidden auto message");
      expect(paste.events).toHaveLength(1);
      expect(paste.events[0].mode).toBe("auto");
      expect(clicks).toHaveLength(1);
    } finally {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => "visible",
      });
      paste.cleanup();
    }
  });

  it("replays a manual paste when the message edit box primary button is pressed", async () => {
    document.body.innerHTML = `
      <div class="edit-box">
        <textarea id="edit-ta"></textarea>
        <div role="button" class="ds-button ds-button--primary">Send</div>
      </div>
      <textarea id="chat-input"></textarea>
      <button title="Send message"></button>
    `;
    const editEditor = document.querySelector("#edit-ta");
    editEditor.value = "Edited prompt";
    const editSend = document.querySelector(".edit-box .ds-button--primary");
    const paste = collectPasteEvents();
    const { installSendPasteHooks } = await importAuto();
    const cleanup = installSendPasteHooks(document);

    editSend.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    expect(paste.events).toHaveLength(1);
    expect(paste.events[0].mode).toBe("manual");

    // The click that follows the same press must not replay the paste again.
    editSend.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(paste.events).toHaveLength(1);

    cleanup();
    paste.cleanup();
  });
});
