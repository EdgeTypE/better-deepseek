/**
 * Pause automatic runs when DeepSeek's risk controls answer with a challenge,
 * mute, ban or WAF/Cloudflare block, and keep them paused until the user
 * dismisses the notice.
 */

import { t } from "../lib/i18n.svelte.js";

const RISK_KIND_KEYS = {
  challenge: "challenge",
  challenge_failed: "challenge",
  aws_captcha: "challenge",
  aws_challenge: "challenge",
  cloudflare_challenge: "challenge",
  pow: "pow",
  muted: "muted",
  banned: "banned",
  ip_restricted: "restricted",
};

let activeRisk = null;
let gateEl = null;
let waiters = [];

function removeGate() {
  if (gateEl) {
    try {
      gateEl.remove();
    } catch {
      /* ignore detached element */
    }
    gateEl = null;
  }
}

function resolveWaiters() {
  const list = waiters;
  waiters = [];
  for (const resolve of list) {
    try {
      resolve();
    } catch {
      /* ignore */
    }
  }
}

function resolveDescription(payload) {
  const kind = RISK_KIND_KEYS[payload?.kind] || "blocked";
  const key = `riskGate.description.${kind}`;
  const translated = t(key);
  if (translated && translated !== key) return translated;
  return t("riskGate.description.blocked");
}

function updateGateText() {
  if (!gateEl) return;
  const titleEl = gateEl.querySelector('[data-role="title"]');
  const descEl = gateEl.querySelector('[data-role="desc"]');
  const btnEl = gateEl.querySelector(".bds-risk-gate-btn");
  if (titleEl) titleEl.textContent = t("riskGate.title");
  if (descEl) descEl.textContent = resolveDescription(activeRisk);
  if (btnEl) btnEl.textContent = t("riskGate.dismissButton");
}

function renderGate(doc = typeof document !== "undefined" ? document : null) {
  if (!doc || !doc.body) return;
  if (gateEl && gateEl.isConnected) {
    updateGateText();
    return;
  }

  const card = doc.createElement("div");
  card.className = "bds-risk-gate";
  card.setAttribute("role", "alert");
  card.setAttribute("aria-live", "assertive");

  const textWrap = doc.createElement("div");
  textWrap.className = "bds-risk-gate-text";

  const title = doc.createElement("div");
  title.className = "bds-risk-gate-title";
  title.setAttribute("data-role", "title");

  const desc = doc.createElement("div");
  desc.className = "bds-risk-gate-desc";
  desc.setAttribute("data-role", "desc");

  const btn = doc.createElement("button");
  btn.type = "button";
  btn.className = "bds-risk-gate-btn";
  btn.addEventListener("click", (event) => {
    if (event && event.isTrusted) dismissRiskGate();
  });

  textWrap.append(title, desc);
  card.append(textWrap, btn);
  doc.body.appendChild(card);
  gateEl = card;
  updateGateText();
}

function emitRiskState(blocked) {
  try {
    window.dispatchEvent(
      new CustomEvent("bds:risk-state", {
        detail: JSON.stringify({
          blocked,
          kind: activeRisk?.kind || null,
          code: activeRisk?.code ?? null,
        }),
      })
    );
  } catch {
    /* ignore */
  }
}

/** Record a risk-control answer from DeepSeek and pause automatic sends. */
export function noteRiskSignal(payload) {
  if (!payload || typeof payload !== "object") return;
  activeRisk = { ...payload, at: Date.now() };
  renderGate();
  emitRiskState(true);
}

/** True while a risk-control answer is waiting for the user. */
export function isRiskBlocked() {
  return Boolean(activeRisk);
}

export function getActiveRisk() {
  return activeRisk;
}

/** Hide the notice and release paused automatic sends. */
export function dismissRiskGate() {
  if (!activeRisk) return;
  activeRisk = null;
  removeGate();
  resolveWaiters();
  emitRiskState(false);
}

/** Resolve once no risk-control answer is pending. */
export function waitForRiskClear() {
  if (!activeRisk) return Promise.resolve();
  return new Promise((resolve) => {
    waiters.push(resolve);
  });
}

/** Install the page-event listener for signals from the injected script. */
export function installRiskGate() {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return () => {};
  }
  const handler = (event) => {
    let detail = event?.detail;
    if (typeof detail === "string") {
      try {
        detail = JSON.parse(detail);
      } catch {
        return;
      }
    }
    noteRiskSignal(detail);
  };
  window.addEventListener("bds:risk-signal", handler);
  return () => window.removeEventListener("bds:risk-signal", handler);
}

/** Reset module state (primarily for tests). */
export function resetRiskGate() {
  activeRisk = null;
  removeGate();
  resolveWaiters();
}
