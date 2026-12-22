// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from "vitest";
import state from "../state.js";
import { extractMessageRawText } from "./message-text.js";
import {
  applyCodeBlockAutoCollapse,
  injectCodeBlockCollapse,
  setCodeBlockCollapsed,
} from "./code-block-collapse.js";

function codeBlock(lang = "rust", code = 'fn main() { println!("hi"); }') {
  const el = document.createElement("div");
  el.className = "md-code-block md-code-block-dark";
  el.innerHTML = `
    <div class="md-code-block-banner-wrap">
      <div class="md-code-block-banner md-code-block-banner-lite">
        <div class="_121d384">
          <div class="d2a24f03"><span class="d813de27">${lang}</span></div>
          <div class="d2a24f03 _246a029">
            <div role="button" class="ds-button ds-button--borderlessNeutral ds-button--capsule ds-button--xs" tabindex="0">
              <span class="ds-button__content"><span class="code-info-button-text">Copy</span></span>
            </div>
          </div>
        </div>
      </div>
    </div>
    <pre><code class="language-${lang}">${code}</code></pre>
  `;
  return el;
}

beforeEach(() => {
  document.body.innerHTML = "";
  state.settings.autoCollapseCodeBlocks = false;
});

describe("code-block-collapse (issue #244)", () => {
  it("injects one Collapse/Expand button into the native banner and toggles on click", () => {
    const block = codeBlock();
    document.body.appendChild(block);

    injectCodeBlockCollapse(document);
    injectCodeBlockCollapse(document); // idempotent

    const buttons = block.querySelectorAll(".bds-code-collapse-btn");
    expect(buttons).toHaveLength(1);
    expect(buttons[0].getAttribute("aria-expanded")).toBe("true");
    expect(buttons[0].querySelector(".bds-code-collapse-btn-text").textContent).toBe("Collapse");
    expect(buttons[0].querySelector("svg").getAttribute("viewBox")).toBe("0 0 24 24");
    expect(buttons[0].querySelector("svg path").getAttribute("d")).toBe("M18 15l-6-6-6 6");

    buttons[0].click();
    expect(block.classList.contains("bds-code-block-collapsed")).toBe(true);
    expect(buttons[0].getAttribute("aria-expanded")).toBe("false");
    expect(buttons[0].querySelector(".bds-code-collapse-btn-text").textContent).toBe("Expand");
    expect(buttons[0].querySelector("svg path").getAttribute("d")).toBe("M6 9l6 6 6-6");

    buttons[0].click();
    expect(block.classList.contains("bds-code-block-collapsed")).toBe(false);
    expect(buttons[0].getAttribute("aria-expanded")).toBe("true");
  });

  it("supports keyboard activation on the button", () => {
    const block = codeBlock();
    document.body.appendChild(block);
    injectCodeBlockCollapse(block);

    const btn = block.querySelector(".bds-code-collapse-btn");
    btn.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(block.classList.contains("bds-code-block-collapsed")).toBe(true);

    btn.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
    expect(block.classList.contains("bds-code-block-collapsed")).toBe(false);
  });

  it("auto-collapses new blocks when the setting is on, preserving manual expand", () => {
    state.settings.autoCollapseCodeBlocks = true;
    const block = codeBlock();
    document.body.appendChild(block);

    injectCodeBlockCollapse(block);
    expect(block.classList.contains("bds-code-block-collapsed")).toBe(true);

    block.querySelector(".bds-code-collapse-btn").click();
    expect(block.classList.contains("bds-code-block-collapsed")).toBe(false);

    // Re-processing the same message must not re-collapse a manually expanded block.
    injectCodeBlockCollapse(block);
    expect(block.classList.contains("bds-code-block-collapsed")).toBe(false);
  });

  it("applies the setting to existing blocks on the page", () => {
    const a = codeBlock("rust");
    const b = codeBlock("python");
    document.body.append(a, b);

    applyCodeBlockAutoCollapse(true);
    expect(a.classList.contains("bds-code-block-collapsed")).toBe(true);
    expect(b.classList.contains("bds-code-block-collapsed")).toBe(true);

    applyCodeBlockAutoCollapse(false);
    expect(a.classList.contains("bds-code-block-collapsed")).toBe(false);
    expect(b.classList.contains("bds-code-block-collapsed")).toBe(false);
  });

  it("injects on demand for a bare block and skips blocks without a banner", () => {
    const bare = codeBlock();
    document.body.appendChild(bare);
    setCodeBlockCollapsed(bare, true);
    expect(bare.classList.contains("bds-code-block-collapsed")).toBe(true);

    const noBanner = document.createElement("div");
    noBanner.className = "md-code-block";
    noBanner.innerHTML = "<pre><code>x</code></pre>";
    document.body.appendChild(noBanner);
    injectCodeBlockCollapse(noBanner);
    expect(noBanner.hasAttribute("data-bds-code-collapse")).toBe(false);
  });

  it("does not copy BDS-injected classes from a sibling button", () => {
    const block = codeBlock();
    const runBtn = block.querySelector('[role="button"]');
    runBtn.classList.add("bds-run-btn");
    document.body.appendChild(block);

    injectCodeBlockCollapse(block);
    const btn = block.querySelector(".bds-code-collapse-btn");
    expect(btn.classList.contains("bds-run-btn")).toBe(false);
    expect(btn.classList.contains("ds-button")).toBe(true);
  });

  it("does not corrupt message text extraction when a block is collapsed", () => {
    const node = document.createElement("div");
    node.appendChild(codeBlock("rust", "let value = 42;"));
    setCodeBlockCollapsed(node.querySelector(".md-code-block"), true);

    const text = extractMessageRawText(node);
    expect(text).toContain("let value = 42;");
    expect(text).not.toContain("Collapse");
    expect(text).not.toContain("Expand");
  });
});
