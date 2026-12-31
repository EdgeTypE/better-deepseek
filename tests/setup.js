import { afterEach, beforeEach, vi } from "vitest";
import { installChromeMock, resetChromeMock } from "./mocks/chrome.js";

installChromeMock();

if (!globalThis.crypto?.randomUUID) {
  const { webcrypto } = await import("node:crypto");
  globalThis.crypto = webcrypto;
}

if (!globalThis.atob) {
  globalThis.atob = (value) => Buffer.from(String(value), "base64").toString("binary");
}

if (!globalThis.btoa) {
  globalThis.btoa = (value) => Buffer.from(String(value), "binary").toString("base64");
}

if (!globalThis.requestAnimationFrame) {
  globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 16);
}

if (!globalThis.cancelAnimationFrame) {
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
}

if (!URL.createObjectURL) {
  URL.createObjectURL = () => "blob:test";
}

if (!URL.revokeObjectURL) {
  URL.revokeObjectURL = () => {};
}

if (!globalThis.matchMedia) {
  globalThis.matchMedia = vi.fn(() => ({
    matches: false,
    media: "",
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

if (!globalThis.location) {
  globalThis.location = new URL("https://chat.deepseek.com/");
}

if (!globalThis.ResizeObserver) {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

if (!globalThis.IntersectionObserver) {
  globalThis.IntersectionObserver = class {
    constructor(callback) {
      this.callback = callback;
    }
    observe(el) {
      this.callback([{ isIntersecting: true, target: el }]);
    }
    unobserve() {}
    disconnect() {}
  };
}

if (typeof window !== "undefined") {
  window.confirm = vi.fn(() => true);
} else if (!globalThis.confirm) {
  globalThis.confirm = vi.fn(() => true);
}

if (typeof document !== "undefined") {
  // jsdom defaults to visibilityState "prerender" and hasFocus() false, while a
  // foreground chat tab is visible and focused. Tests that exercise the hidden
  // or unfocused state override these locally.
  if (document.visibilityState !== "visible") {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
  }
  document.hasFocus = () => true;
}

if (!globalThis.DataTransfer) {
  globalThis.DataTransfer = class {
    constructor() {
      const files = [];
      this.items = {
        add(file) {
          files.push(file);
        },
      };
      Object.defineProperty(this, "files", {
        get() {
          return files;
        },
      });
    }
  };
}

if (!globalThis.SpeechSynthesisUtterance) {
  globalThis.SpeechSynthesisUtterance = class {
    constructor(text) {
      this.text = text;
      this.lang = "";
      this.voice = null;
    }
  };
}

if (typeof window !== "undefined" && !window.speechSynthesis) {
  window.speechSynthesis = {
    speaking: false,
    speak: vi.fn(),
    cancel: vi.fn(),
    getVoices: vi.fn(() => []),
  };
}

beforeEach(() => {
  resetChromeMock();
  vi.useRealTimers();
});

afterEach(() => {
  if (typeof document !== "undefined") {
    document.body.innerHTML = "";
    document.head.innerHTML = "";
  }
  if (typeof window !== "undefined" && "localStorage" in window) {
    window.localStorage?.clear?.();
    window.sessionStorage?.clear?.();
  }
});
