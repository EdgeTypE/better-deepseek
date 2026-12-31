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

function createGateElement(
  doc,
  {
    className = "",
    title,
    description,
    buttonText,
    onButtonClick,
    existingSelector = ".bds-activity-gate",
  } = {},
) {
  if (!doc || !doc.body || typeof doc.createElement !== "function") return null;

  const existing = doc.querySelector(existingSelector);
  if (existing) existing.remove();

  const card = doc.createElement("div");
  card.className = className ? `bds-activity-gate ${className}` : "bds-activity-gate";
  card.setAttribute("role", "status");
  card.setAttribute("aria-live", "polite");

  const textWrap = doc.createElement("div");
  textWrap.className = "bds-activity-gate-text";

  const titleEl = doc.createElement("div");
  titleEl.className = "bds-activity-gate-title";
  titleEl.textContent = title;

  const descEl = doc.createElement("div");
  descEl.className = "bds-activity-gate-desc";
  descEl.textContent = description;

  textWrap.appendChild(titleEl);
  textWrap.appendChild(descEl);
  card.appendChild(textWrap);

  if (buttonText) {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "bds-activity-gate-btn";
    btn.textContent = buttonText;
    if (typeof onButtonClick === "function") {
      btn.addEventListener("click", onButtonClick);
    }
    card.appendChild(btn);
  }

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

  const el = createGateElement(doc, {
    title: t("autoActivityGate.title") || "Paused automatic run",
    description: t("autoActivityGate.description") || "Click Continue to resume.",
    buttonText: t("autoActivityGate.continueButton") || "Continue",
    existingSelector: ".bds-activity-gate:not(.bds-activity-gate--visibility)",
    onButtonClick: (event) => {
      if (event && event.isTrusted) {
        idleAutoTurns = 0;
        dismissPendingGate();
      }
    },
  });
  pendingGate = { promise, resolve: resolveFn, el };
  return promise;
}

/**
 * True while the page can record trusted input: the tab is visible and the
 * document has focus. DeepSeek's composer tracker only counts keydown/paste
 * while the editor is focused in a focused document, so automated sends from a
 * hidden or background tab would reach the server with zero input metrics.
 *
 * @param {Document|null} [doc]
 */
export function isDocumentInteractive(doc = typeof document !== "undefined" ? document : null) {
  if (!doc) return false;
  if (doc.visibilityState !== undefined && doc.visibilityState !== "visible") return false;
  if (typeof doc.hasFocus === "function" && !doc.hasFocus()) return false;
  return true;
}

let pendingInteractiveGate = null;

/**
 * Resolve once the page is visible and focused. While waiting, show a small
 * notice so a visible-but-unfocused window does not look stuck.
 *
 * @param {Document|null} [doc]
 * @param {{ pollMs?: number }} [options]
 * @returns {Promise<void>}
 */
export function waitForDocumentInteractive(
  doc = typeof document !== "undefined" ? document : null,
  { pollMs = 500 } = {},
) {
  if (!doc || isDocumentInteractive(doc)) return Promise.resolve();
  if (pendingInteractiveGate) return pendingInteractiveGate.promise;

  const win = doc.defaultView;
  let done = false;
  let timer = null;
  let el = null;
  let resolveFn;

  const promise = new Promise((resolve) => {
    resolveFn = resolve;
  });

  const cleanup = () => {
    if (done) return;
    done = true;
    if (timer !== null) clearInterval(timer);
    doc.removeEventListener?.("visibilitychange", check);
    win?.removeEventListener?.("focus", check);
    win?.removeEventListener?.("pageshow", check);
    try {
      el?.remove();
    } catch {
      /* ignore detached element */
    }
    if (pendingInteractiveGate?.promise === promise) {
      pendingInteractiveGate = null;
    }
    resolveFn();
  };

  function check() {
    if (!isDocumentInteractive(doc)) return;
    cleanup();
  }

  pendingInteractiveGate = { promise, cancel: cleanup };
  el = createGateElement(doc, {
    className: "bds-activity-gate--visibility",
    title: t("autoActivityGate.title") || "Automatic run paused",
    description: t("autoActivityGate.returnToTab") || "Return to this tab to resume.",
    existingSelector: ".bds-activity-gate--visibility",
  });

  doc.addEventListener?.("visibilitychange", check);
  win?.addEventListener?.("focus", check);
  win?.addEventListener?.("pageshow", check);
  timer = setInterval(check, pollMs);

  return promise;
}

/** Reset module state (primarily for tests). */
export function resetAutoActivityGate() {
  if (pendingInteractiveGate) {
    try {
      pendingInteractiveGate.cancel();
    } catch {
      /* ignore */
    }
    pendingInteractiveGate = null;
  }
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
