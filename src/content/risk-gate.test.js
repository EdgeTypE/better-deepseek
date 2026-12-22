// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  dismissRiskGate,
  getActiveRisk,
  installRiskGate,
  isRiskBlocked,
  noteRiskSignal,
  resetRiskGate,
  waitForRiskClear,
} from "./risk-gate.js";

describe("risk gate", () => {
  afterEach(() => {
    resetRiskGate();
    document.body.innerHTML = "";
  });

  it("shows a notice and blocks automatic sends until dismissed", async () => {
    expect(isRiskBlocked()).toBe(false);

    noteRiskSignal({ kind: "challenge", code: 40303, provider: "hcaptcha" });
    expect(isRiskBlocked()).toBe(true);
    expect(getActiveRisk()).toMatchObject({ kind: "challenge", code: 40303 });

    const card = document.querySelector(".bds-risk-gate");
    expect(card).toBeTruthy();
    expect(card.querySelector(".bds-risk-gate-title").textContent).toBeTruthy();
    expect(card.querySelector(".bds-risk-gate-desc").textContent).toBeTruthy();
    expect(card.querySelector(".bds-risk-gate-btn")).toBeTruthy();

    let cleared = false;
    const waiting = waitForRiskClear().then(() => {
      cleared = true;
    });
    await Promise.resolve();
    expect(cleared).toBe(false);

    dismissRiskGate();
    await waiting;
    expect(cleared).toBe(true);
    expect(isRiskBlocked()).toBe(false);
    expect(document.querySelector(".bds-risk-gate")).toBeNull();
  });

  it("ignores untrusted clicks on the dismiss button", () => {
    noteRiskSignal({ kind: "muted", code: 50006, muteUntil: Date.now() + 60_000 });
    const btn = document.querySelector(".bds-risk-gate-btn");
    btn.click();
    expect(isRiskBlocked()).toBe(true);
    expect(document.querySelector(".bds-risk-gate")).toBeTruthy();
  });

  it("listens for page risk signals and updates the notice text per kind", () => {
    const uninstall = installRiskGate();
    window.dispatchEvent(
      new CustomEvent("bds:risk-signal", {
        detail: JSON.stringify({ kind: "banned", code: 40012 }),
      })
    );
    expect(isRiskBlocked()).toBe(true);
    expect(getActiveRisk().kind).toBe("banned");
    const descBanned = document.querySelector(".bds-risk-gate-desc").textContent;

    window.dispatchEvent(
      new CustomEvent("bds:risk-signal", {
        detail: JSON.stringify({ kind: "challenge", code: 40303 }),
      })
    );
    expect(getActiveRisk().kind).toBe("challenge");
    expect(document.querySelector(".bds-risk-gate-desc").textContent).not.toBe(descBanned);
    expect(document.querySelectorAll(".bds-risk-gate")).toHaveLength(1);

    uninstall();
  });

  it("resolves immediately when nothing is pending", async () => {
    const spy = vi.fn();
    await waitForRiskClear().then(spy);
    expect(spy).toHaveBeenCalledOnce();
  });
});
