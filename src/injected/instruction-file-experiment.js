import { buildHiddenPrefix, stripInjectedBlocks } from "./payload-mutator.js";
import {
  matchingInstructionStage,
  publishInstructionFileStatus,
  cancelInstructionFileStage,
} from "./instruction-file-stage.js";

export function installInstructionFileExperiment(state, doc = document) {
  window.addEventListener("bds:request-instruction-file-status", () => {
    publishInstructionFileStatus(state);
  });
  window.addEventListener("bds:cancel-instruction-file", () => {
    cancelInstructionFileStage(state, "Inline injection restored. Remove the TXT attachment if it is still present.");
  });
  window.addEventListener("popstate", () => {
    if (state.instructionFileExperiment) cancelInstructionFileStage(state);
  });

  // A later user-driven picker selection invalidates this single-file test.
  // Do not react to the synthetic change we dispatch to attach the TXT.
  doc.addEventListener("change", (event) => {
    if (state.instructionFileExperiment && event.isTrusted &&
        event.target?.tagName === "INPUT" && event.target.type === "file") {
      cancelInstructionFileStage(state, "Instruction attachment test cancelled. Inline injection restored.");
    }
  }, true);

  doc.addEventListener("bds:stage-instruction-file", (event) => {
    const input = event.target;
    try {
      const { prompt } = JSON.parse(event.detail || "{}");
      const draft = stripInjectedBlocks(prompt);
      if (!draft || input?.tagName !== "INPUT" || input.type !== "file" ||
          !input.multiple || input.disabled || !input.isConnected) {
        throw new Error("No usable native attachment input or test draft.");
      }
      if (doc.querySelector("div.ds-message") || state.activeCompletionRequests) {
        throw new Error("This first-turn experiment requires a fresh, empty chat.");
      }
      if (input.files?.length || matchingInstructionStage(state, draft, true)) {
        throw new Error("Use a fresh chat without any other attachments.");
      }
      if (state.config?.isLiveMode || state.config?.deepResearch?.enabled ||
          state.config?.deepCode?.enabled || state.pendingConfigSync ||
          state.pendingQuoteContext || state.isNextVoiceMessage) {
        throw new Error("Disable special modes and pending context for this test.");
      }
      const now = new Date();
      const prefix = buildHiddenPrefix(draft, "default", state, true, null, null, {
        preview: true, now, userMsgCount: 1, isFirstMessage: true,
      });
      if (!prefix) throw new Error("No instructions are due for this draft.");
      const transfer = new DataTransfer();
      transfer.items.add(new File([prefix], "better-deepseek-instructions.txt", {
        type: "text/plain",
      }));
      input.files = transfer.files;
      state.instructionFileExperiment = { prompt: draft, now };
      try {
        input.dispatchEvent(new Event("change", { bubbles: true }));
      } catch (error) {
        cancelInstructionFileStage(state);
        throw error;
      }
      publishInstructionFileStatus(state);
      console.info("[BDS] Instruction-file test staged. Wait for the visible upload to finish, then send the unchanged draft.");
    } catch (error) {
      console.warn("[BDS] Instruction-file staging failed:", error);
      publishInstructionFileStatus(state, "Instruction attachment: " + error.message);
    }
  });
}
