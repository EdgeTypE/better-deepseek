// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AUTO_ACTIVITY_MAX_IDLE_TURNS,
  MIN_POINTER_SAMPLE_GAP_MS,
  isDocumentInteractive,
  resetAutoActivityGate,
  waitForAutoActivityGate,
  waitForDocumentInteractive,
} from "./auto-activity-gate.js";

function setDocumentVisibility(value) {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => value,
  });
}

function createTestDocument() {
  const listeners = new Map();
  const realAdd = document.addEventListener.bind(document);
  const realRemove = document.removeEventListener.bind(document);

  const addSpy = vi.spyOn(document, "addEventListener").mockImplementation((type, fn, opts) => {
    if (type === "pointermove") listeners.set(type, fn);
    return realAdd(type, fn, opts);
  });
  const removeSpy = vi.spyOn(document, "removeEventListener").mockImplementation((type, fn, opts) => {
    if (type === "pointermove" && listeners.get(type) === fn) listeners.delete(type);
    return realRemove(type, fn, opts);
  });

  return {
    firePointerMove({ clientX, clientY, isTrusted = true }) {
      const handler = listeners.get("pointermove");
      if (handler) handler({ isTrusted, clientX, clientY });
    },
    restore() {
      addSpy.mockRestore();
      removeSpy.mockRestore();
    },
  };
}

describe("auto-activity-gate", () => {
  let helper;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-02T12:00:00Z"));
    document.body.innerHTML = "";
    resetAutoActivityGate();
    helper = createTestDocument();
  });

  afterEach(() => {
    resetAutoActivityGate();
    setDocumentVisibility("visible");
    helper.restore();
    vi.useRealTimers();
  });

  it("allows 2 consecutive idle turns immediately, pauses before the 3rd, and requires a trusted Continue click", async () => {
    let clickHandler = null;
    const origCreateElement = document.createElement.bind(document);
    const createSpy = vi.spyOn(document, "createElement").mockImplementation((tag, opts) => {
      const el = origCreateElement(tag, opts);
      if (tag === "button") {
        const origAdd = el.addEventListener.bind(el);
        el.addEventListener = (type, fn, o) => {
          if (type === "click") clickHandler = fn;
          return origAdd(type, fn, o);
        };
      }
      return el;
    });

    try {
      expect(AUTO_ACTIVITY_MAX_IDLE_TURNS).toBe(2);
      for (let i = 0; i < AUTO_ACTIVITY_MAX_IDLE_TURNS; i++) {
        await waitForAutoActivityGate();
        expect(document.querySelector(".bds-activity-gate")).toBeNull();
      }

      let resumed = false;
      const gatePromise = waitForAutoActivityGate().then(() => {
        resumed = true;
      });

      await Promise.resolve();
      expect(resumed).toBe(false);
      expect(document.querySelector(".bds-activity-gate")).not.toBeNull();

      // Pointer movement while the popup is open must NOT prematurely dismiss it
      helper.firePointerMove({ clientX: 100, clientY: 100, isTrusted: true });
      vi.advanceTimersByTime(MIN_POINTER_SAMPLE_GAP_MS + 10);
      helper.firePointerMove({ clientX: 160, clientY: 140, isTrusted: true });
      await Promise.resolve();
      expect(resumed).toBe(false);
      expect(document.querySelector(".bds-activity-gate")).not.toBeNull();

      // Synthetic click must not unlock
      clickHandler({ isTrusted: false });
      await Promise.resolve();
      expect(resumed).toBe(false);

      // Trusted Continue click unlocks and removes the card
      clickHandler({ isTrusted: true });
      await gatePromise;

      expect(resumed).toBe(true);
      expect(document.querySelector(".bds-activity-gate")).toBeNull();
    } finally {
      createSpy.mockRestore();
    }
  });

  it("resets the idle counter when natural pointer movement happens between turns", async () => {
    await waitForAutoActivityGate();

    helper.firePointerMove({ clientX: 20, clientY: 20, isTrusted: true });
    vi.advanceTimersByTime(MIN_POINTER_SAMPLE_GAP_MS + 5);
    helper.firePointerMove({ clientX: 80, clientY: 60, isTrusted: true });

    // Counter reset -> 2 more turns pass without showing any prompt
    await waitForAutoActivityGate();
    await waitForAutoActivityGate();
    expect(document.querySelector(".bds-activity-gate")).toBeNull();
  });

  it("treats hidden or unfocused documents as not interactive", () => {
    expect(isDocumentInteractive()).toBe(true);

    const focusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    expect(isDocumentInteractive()).toBe(false);
    focusSpy.mockRestore();

    setDocumentVisibility("hidden");
    expect(isDocumentInteractive()).toBe(false);
    setDocumentVisibility("visible");
    expect(isDocumentInteractive()).toBe(true);
  });

  it("waits for visibility and focus before resolving an automatic send", async () => {
    setDocumentVisibility("hidden");
    const focusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(false);

    let resumed = false;
    const pending = waitForDocumentInteractive().then(() => {
      resumed = true;
    });

    await Promise.resolve();
    expect(resumed).toBe(false);
    expect(document.querySelector(".bds-activity-gate--visibility")).not.toBeNull();

    // Visible but unfocused must keep waiting.
    setDocumentVisibility("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await Promise.resolve();
    expect(resumed).toBe(false);

    focusSpy.mockReturnValue(true);
    window.dispatchEvent(new Event("focus"));
    await pending;

    expect(resumed).toBe(true);
    expect(document.querySelector(".bds-activity-gate--visibility")).toBeNull();
  });
});
