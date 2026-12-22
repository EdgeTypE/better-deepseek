/**
 * Collapsible code blocks (issue #244).
 *
 * Adds a Collapse/Expand button to DeepSeek's native `.md-code-block` banner
 * and collapses new blocks automatically when `autoCollapseCodeBlocks` is on.
 * A DOM attribute on the block deduplicates injection across message re-renders,
 * so a manual expand/collapse survives later processing of the same node.
 */

import state from "../state.js";
import { i18n } from "../../lib/i18n.svelte.js";

const INJECTED_ATTR = "data-bds-code-collapse";
const COLLAPSED_CLASS = "bds-code-block-collapsed";
const BANNER_CLASS = "bds-code-banner-host";
const BTN_CLASS = "bds-code-collapse-btn";
const TEXT_CLASS = "bds-code-collapse-btn-text";

const DEFAULT_BTN_CLASS =
  "ds-button ds-button--borderlessNeutral ds-button--borderless ds-button--capsule ds-button--xs ds-button--icon-relative-m ds-button--min-width";

const CHEVRON_DOWN = '<path d="M6 9l6 6 6-6"></path>';
const CHEVRON_UP = '<path d="M18 15l-6-6-6 6"></path>';

function label(collapsed) {
  return i18n.t(collapsed ? "settings.codeBlockExpand" : "settings.codeBlockCollapse");
}

function updateButton(block, collapsed) {
  block.classList.toggle(COLLAPSED_CLASS, collapsed);
  const btn = block.querySelector(`.${BTN_CLASS}`);
  if (!btn) return;
  btn.setAttribute("aria-expanded", String(!collapsed));
  btn.title = label(collapsed);
  const text = btn.querySelector(`.${TEXT_CLASS}`);
  if (text) text.textContent = label(collapsed);
  const svg = btn.querySelector("svg");
  if (svg) svg.innerHTML = collapsed ? CHEVRON_DOWN : CHEVRON_UP;
}

function findBanner(block) {
  return (
    block.querySelector(".md-code-block-banner-wrap") ||
    block.querySelector(".md-code-block-banner") ||
    block.querySelector('[class*="code-block-banner"]')
  );
}

function findButtonContainer(banner) {
  const nativeLabel = banner.querySelector(".code-info-button-text");
  const nativeBtn = nativeLabel?.closest('[role="button"], .ds-button');
  if (nativeBtn?.parentElement) return nativeBtn.parentElement;

  const dsBtn = Array.from(banner.querySelectorAll('[role="button"], .ds-button')).find(
    (el) => !el.classList.contains(BTN_CLASS),
  );
  return dsBtn?.parentElement || banner;
}

/** Inject a Collapse/Expand button into every not-yet-processed code block in `rootNode`. */
export function injectCodeBlockCollapse(rootNode) {
  if (!rootNode?.querySelectorAll) return;

  const blocks = [];
  if (rootNode.classList?.contains("md-code-block")) {
    blocks.push(rootNode);
  }
  blocks.push(...rootNode.querySelectorAll(`.md-code-block:not([${INJECTED_ATTR}])`));
  for (const block of blocks) {
    if (block.hasAttribute(INJECTED_ATTR)) continue;
    const banner = findBanner(block);
    if (!banner) continue;

    const container = findButtonContainer(banner);
    const sibling = container.querySelector('[role="button"], .ds-button');
    // Copy only native button classes — BDS-injected classes like `bds-run-btn`
    // on a sibling would otherwise leak onto the collapse control (and break
    // selectors that count run buttons).
    const baseClass =
      (sibling &&
        String(sibling.className || "")
          .split(/\s+/)
          .filter((cls) => cls && !cls.startsWith("bds-"))
          .join(" ")) ||
      DEFAULT_BTN_CLASS;

    const btn = document.createElement("div");
    btn.className = `${baseClass} ${BTN_CLASS}`.trim();
    btn.setAttribute("role", "button");
    btn.setAttribute("tabindex", "0");
    btn.setAttribute("aria-expanded", "true");
    btn.innerHTML = [
      '<div class="ds-button__background"></div>',
      '<div class="ds-button__icon">',
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">',
      CHEVRON_UP,
      "</svg></div>",
      `<span class="ds-button__content"><span class="code-info-button-text ${TEXT_CLASS}"></span></span>`,
      '<div class="ds-focus-ring"></div>',
    ].join("");

    const toggle = (e) => {
      e.stopPropagation();
      updateButton(block, !block.classList.contains(COLLAPSED_CLASS));
    };
    btn.addEventListener("click", toggle);
    btn.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        toggle(e);
      }
    });

    block.setAttribute(INJECTED_ATTR, "1");
    banner.classList.add(BANNER_CLASS);
    container.appendChild(btn);
    updateButton(block, false);

    if (state.settings.autoCollapseCodeBlocks) {
      updateButton(block, true);
    }
  }
}

/** Apply a collapse/expand state to a single block (injecting its button first if needed). */
export function setCodeBlockCollapsed(block, collapsed) {
  if (!block) return;
  if (!block.hasAttribute(INJECTED_ATTR)) {
    injectCodeBlockCollapse(block);
  }
  updateButton(block, collapsed);
}

/**
 * Apply the setting to every code block currently on the page.
 * Called when the user toggles auto-collapse in Settings; overrides any
 * earlier manual toggles so the new choice takes effect immediately.
 */
export function applyCodeBlockAutoCollapse(enabled) {
  if (typeof document === "undefined") return;
  injectCodeBlockCollapse(document);
  for (const block of document.querySelectorAll(".md-code-block")) {
    setCodeBlockCollapsed(block, enabled);
  }
}
