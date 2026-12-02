/**
 * Pause automated multi-turn sends after several consecutive idle turns until
 * the user shows natural pointer activity or clicks Continue.
 */

import { t } from "../lib/i18n.svelte.js";

export const AUTO_ACTIVITY_MAX_IDLE_TURNS = 2;
export const MIN_POINTER_SAMPLE_GAP_MS = 40;

let idleAutoTurns = 0;
let lastMovePoint = null;
let pendingGate = null;
let trackedDoc = null;
let boundPointerMoveHandler = null;

function isVisibleDocument(doc) {
  if (!doc) return false;
  return doc.visibilityState === undefined || doc.visibilityState === "visible";
}

function dismissPendingGate() {
  if (!pendingGate) return;
  const gate = pendingGate;
  pendingGate = null;
  try {
    gate.el?.remove();
  } catch {
    /* ignore detached element */
  }
  idleAutoTurns = 1;
  gate.resolve();
}

function handleTrustedPointerMove(event, doc) {
  if (!event || !event.isTrusted || !isVisibleDocument(doc)) return;

  const x = Math.round(Number(event.clientX) || 0);
  const y = Math.round(Number(event.clientY) || 0);
  const now = Date.now();

  if (!lastMovePoint) {
    lastMovePoint = { x, y, ts: now };
    return;
  }

  if (x === lastMovePoint.x && y === lastMovePoint.y) {
    return;
  }

  if (now - lastMovePoint.ts < MIN_POINTER_SAMPLE_GAP_MS) {
    return;
  }

  lastMovePoint = { x, y, ts: now };
  if (!pendingGate) {
    idleAutoTurns = 0;
  }
}

/**
 * Attach a passive capture listener to track natural pointer movement.
 *
 * @param {Document|null} [doc]
 */
export function installAutoActivityTracker(doc = typeof document !== "undefined" ? document : null) {
  if (!doc || typeof doc.addEventListener !== "function") return;
  if (trackedDoc === doc && boundPointerMoveHandler) return;

  if (trackedDoc && boundPointerMoveHandler) {
    trackedDoc.removeEventListener("pointermove", boundPointerMoveHandler, true);
  }

  trackedDoc = doc;
  boundPointerMoveHandler = (event) => handleTrustedPointerMove(event, doc);
  doc.addEventListener("pointermove", boundPointerMoveHandler, { capture: true, passive: true });
}

function createGateElement(doc) {
  if (!doc || !doc.body || typeof doc.createElement !== "function") return null;

  const existing = doc.querySelector(".bds-activity-gate");
  if (existing) existing.remove();

  const card = doc.createElement("div");
  card.className = "bds-activity-gate";
  card.setAttribute("role", "status");
  card.setAttribute("aria-live", "polite");

  const textWrap = doc.createElement("div");
  textWrap.className = "bds-activity-gate-text";

  const title = doc.createElement("div");
  title.className = "bds-activity-gate-title";
  title.textContent = t("autoActivityGate.title") || "Paused automatic run";

  const desc = doc.createElement("div");
  desc.className = "bds-activity-gate-desc";
  desc.textContent =
    t("autoActivityGate.description") ||
    "Click Continue to resume.";

  textWrap.appendChild(title);
  textWrap.appendChild(desc);

  const btn = doc.createElement("button");
  btn.type = "button";
  btn.className = "bds-activity-gate-btn";
  btn.textContent = t("autoActivityGate.continueButton") || "Continue";
  btn.addEventListener("click", (event) => {
    if (event && event.isTrusted) {
      idleAutoTurns = 0;
      dismissPendingGate();
    }
  });

  card.appendChild(textWrap);
  card.appendChild(btn);
  doc.body.appendChild(card);
  return card;
}

/**
 * Gate an upcoming automated turn. Passes immediately while idle turns stay
 * below `maxIdleTurns`; otherwise pauses with a lightweight floating prompt
 * until the user moves the pointer or clicks Continue.
 *
 * @param {{ doc?: Document|null, maxIdleTurns?: number }} [options]
 * @returns {Promise<void>}
 */
export function waitForAutoActivityGate({
  doc = typeof document !== "undefined" ? document : null,
  maxIdleTurns = AUTO_ACTIVITY_MAX_IDLE_TURNS,
} = {}) {
  installAutoActivityTracker(doc);

  if (idleAutoTurns < maxIdleTurns) {
    idleAutoTurns += 1;
    return Promise.resolve();
  }

  if (pendingGate) {
    return pendingGate.promise;
  }

  // Require a fresh movement pair while the prompt is open.
  lastMovePoint = null;

  let resolveFn;
  const promise = new Promise((resolve) => {
    resolveFn = resolve;
  });

  const el = createGateElement(doc);
  pendingGate = { promise, resolve: resolveFn, el };
  return promise;
}

/** Reset module state (primarily for tests). */
export function resetAutoActivityGate() {
  if (pendingGate) {
    try {
      pendingGate.el?.remove();
    } catch {
      /* ignore */
    }
    pendingGate = null;
  }
  if (trackedDoc && boundPointerMoveHandler) {
    trackedDoc.removeEventListener("pointermove", boundPointerMoveHandler, true);
  }
  trackedDoc = null;
  boundPointerMoveHandler = null;
  idleAutoTurns = 0;
  lastMovePoint = null;
}
