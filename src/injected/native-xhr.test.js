// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { createNativeXhrRequester } from "./native-xhr.js";

describe("createNativeXhrRequester", () => {
  it("uses the captured prototype methods even if prototype is patched later", async () => {
    const calls = [];

    class FakeXhr {
      constructor() {
        this.listeners = new Map();
        this.status = 200;
        this.responseText = JSON.stringify({ data: { biz_data: { ticket: "t-123" } } });
        this.withCredentials = false;
      }
      addEventListener(event, fn) {
        this.listeners.set(event, fn);
      }
    }
    FakeXhr.prototype.open = function (method, url, asyncFlag) {
      calls.push(["open", method, url, asyncFlag]);
    };
    FakeXhr.prototype.setRequestHeader = function (k, v) {
      calls.push(["header", k, v]);
    };
    FakeXhr.prototype.send = function (body) {
      calls.push(["send", body, this.withCredentials]);
      this.listeners.get("load")?.();
    };

    const requestJson = createNativeXhrRequester(FakeXhr);

    // Patch prototype after capture — requester must bypass these.
    FakeXhr.prototype.open = vi.fn();
    FakeXhr.prototype.setRequestHeader = vi.fn();
    FakeXhr.prototype.send = vi.fn();

    const result = await requestJson({
      method: "POST",
      url: "/api/v0/auth/ticket",
      headers: {
        authorization: "Bearer tok",
        "content-type": "application/json",
        "x-client-version": "2.10.0",
      },
      body: JSON.stringify({ scope: "tts" }),
    });

    expect(FakeXhr.prototype.open).not.toHaveBeenCalled();
    expect(FakeXhr.prototype.setRequestHeader).not.toHaveBeenCalled();
    expect(FakeXhr.prototype.send).not.toHaveBeenCalled();
    expect(calls).toEqual([
      ["open", "POST", "/api/v0/auth/ticket", true],
      ["header", "authorization", "Bearer tok"],
      ["header", "content-type", "application/json"],
      ["header", "x-client-version", "2.10.0"],
      ["send", JSON.stringify({ scope: "tts" }), true],
    ]);
    expect(result).toEqual({
      ok: true,
      status: 200,
      data: { data: { biz_data: { ticket: "t-123" } } },
    });
  });

  it("returns ok:false for non-2xx responses and rejects on network errors", async () => {
    class ErrorXhr {
      constructor() {
        this.listeners = new Map();
        this.status = 401;
        this.responseText = "{}";
      }
      addEventListener(event, fn) {
        this.listeners.set(event, fn);
      }
    }
    ErrorXhr.prototype.open = () => {};
    ErrorXhr.prototype.setRequestHeader = () => {};
    ErrorXhr.prototype.send = function () {
      if (this.shouldFail) {
        this.listeners.get("error")?.();
      } else {
        this.listeners.get("load")?.();
      }
    };

    const req = createNativeXhrRequester(ErrorXhr);
    const res = await req({ method: "GET", url: "/api/v0/chat/history_messages?chat_session_id=abc" });
    expect(res.ok).toBe(false);
    expect(res.status).toBe(401);

    ErrorXhr.prototype.send = function () {
      this.listeners.get("error")?.();
    };
    const reqErr = createNativeXhrRequester(ErrorXhr);
    await expect(reqErr({ method: "GET", url: "/fail" })).rejects.toThrow("network error");
  });
});
