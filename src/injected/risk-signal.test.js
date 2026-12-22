// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { inspectRiskXhr } from "./risk-signal.js";
import { patchXmlHttpRequest } from "./xhr-patch.js";

function makeXhr({ status = 200, responseText = "", headers = {}, responseType = "" } = {}) {
  const listeners = new Map();
  return {
    status,
    responseText,
    responseType,
    getResponseHeader: (name) => {
      const key = Object.keys(headers).find((h) => h.toLowerCase() === String(name).toLowerCase());
      return key ? headers[key] : null;
    },
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type) {
      for (const fn of listeners.get(type) || []) fn();
    },
  };
}

function collectRiskEvents() {
  const events = [];
  const handler = (event) => {
    let detail = event.detail;
    if (typeof detail === "string") {
      try {
        detail = JSON.parse(detail);
      } catch {
        return;
      }
    }
    events.push(detail);
  };
  window.addEventListener("bds:risk-signal", handler);
  return { events, cleanup: () => window.removeEventListener("bds:risk-signal", handler) };
}

describe("risk signal detection", () => {
  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSend = XMLHttpRequest.prototype.send;
  const originalSetRequestHeader = XMLHttpRequest.prototype.setRequestHeader;

  afterEach(() => {
    XMLHttpRequest.prototype.open = originalOpen;
    XMLHttpRequest.prototype.send = originalSend;
    XMLHttpRequest.prototype.setRequestHeader = originalSetRequestHeader;
  });

  it("reports a challenge requirement with its provider", () => {
    const { events, cleanup } = collectRiskEvents();
    const xhr = makeXhr({
      status: 200,
      responseText: JSON.stringify({
        code: 40303,
        data: { provider: "hcaptcha", challenge_id: "abc" },
      }),
    });
    inspectRiskXhr(xhr, "https://chat.deepseek.com/api/v0/chat/completion?x=1");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: "challenge",
      code: 40303,
      provider: "hcaptcha",
      url: "/api/v0/chat/completion",
    });
    cleanup();
  });

  it("reports mute, ban, ip restriction and proof-of-work codes", () => {
    const { events, cleanup } = collectRiskEvents();
    inspectRiskXhr(
      makeXhr({ responseText: JSON.stringify({ code: 50006, data: { end_at: 1797999999 } }) }),
      "https://chat.deepseek.com/api/v0/chat/completion"
    );
    inspectRiskXhr(
      makeXhr({ responseText: JSON.stringify({ code: 40012 }) }),
      "https://chat.deepseek.com/api/v0/chat/completion"
    );
    inspectRiskXhr(
      makeXhr({ responseText: JSON.stringify({ code: 40029 }) }),
      "https://chat.deepseek.com/api/v0/chat/status"
    );
    inspectRiskXhr(
      makeXhr({ responseText: JSON.stringify({ code: 40300 }) }),
      "https://chat.deepseek.com/api/v0/chat/completion"
    );
    expect(events.map((e) => e.kind)).toEqual(["muted", "banned", "ip_restricted", "pow"]);
    expect(events[0].muteUntil).toBe(1797999999 * 1000);
    cleanup();
  });

  it("reads a risk code from data.biz_code as well", () => {
    const { events, cleanup } = collectRiskEvents();
    inspectRiskXhr(
      makeXhr({ responseText: JSON.stringify({ code: 0, data: { biz_code: 40012 } }) }),
      "https://chat.deepseek.com/api/v0/users/current"
    );
    expect(events).toHaveLength(1);
    expect(events[0].kind).toBe("banned");
    cleanup();
  });

  it("reports AWS WAF and Cloudflare challenge headers", () => {
    const { events, cleanup } = collectRiskEvents();
    inspectRiskXhr(
      makeXhr({ status: 405, headers: { "x-amzn-waf-action": "captcha" } }),
      "https://chat.deepseek.com/api/v0/chat/completion"
    );
    inspectRiskXhr(
      makeXhr({ status: 202, headers: { "x-amzn-waf-action": "challenge" } }),
      "https://chat.deepseek.com/api/v0/chat/completion"
    );
    inspectRiskXhr(
      makeXhr({ status: 403, headers: { "cf-mitigated": "challenge" } }),
      "https://chat.deepseek.com/api/v0/chat/completion"
    );
    expect(events.map((e) => e.kind)).toEqual([
      "aws_captcha",
      "aws_challenge",
      "cloudflare_challenge",
    ]);
    cleanup();
  });

  it("ignores normal, streaming, non-API and oversized responses", () => {
    const { events, cleanup } = collectRiskEvents();
    inspectRiskXhr(
      makeXhr({ responseText: JSON.stringify({ code: 0, data: { biz_code: 0 } }) }),
      "https://chat.deepseek.com/api/v0/chat/status"
    );
    inspectRiskXhr(
      makeXhr({ responseText: "data: {\"code\":40303}\n\n" }),
      "https://chat.deepseek.com/api/v0/chat/completion"
    );
    inspectRiskXhr(
      makeXhr({ responseText: JSON.stringify({ code: 40303 }) }),
      "https://chat.deepseek.com/other"
    );
    inspectRiskXhr(
      makeXhr({ responseText: JSON.stringify({ code: 40303, pad: "x".repeat(9000) }) }),
      "https://chat.deepseek.com/api/v0/chat/completion"
    );
    expect(events).toHaveLength(0);
    cleanup();
  });

  it("patched XHR reports risk answers on loadend", () => {
    const baseOpen = vi.fn();
    const baseSend = vi.fn();
    XMLHttpRequest.prototype.open = baseOpen;
    XMLHttpRequest.prototype.send = baseSend;
    XMLHttpRequest.prototype.setRequestHeader = vi.fn();

    const state = {
      config: { systemPrompt: "", systemPromptEntries: [], skills: [], memories: [] },
      setAuthToken: vi.fn(),
      captureClientHeader: vi.fn(),
    };
    patchXmlHttpRequest(state, () => false, vi.fn(), vi.fn());

    const { events, cleanup } = collectRiskEvents();
    const xhr = makeXhr({
      status: 200,
      responseText: JSON.stringify({ code: 40303, data: { provider: "shumei" } }),
    });
    XMLHttpRequest.prototype.open.call(xhr, "POST", "https://chat.deepseek.com/api/v0/chat/completion");
    XMLHttpRequest.prototype.send.call(xhr, "{}");
    xhr.dispatch("loadend");

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "challenge", code: 40303, provider: "shumei" });
    cleanup();
  });
});
