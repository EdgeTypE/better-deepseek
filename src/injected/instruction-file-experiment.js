import { buildHiddenPrefix, stripInjectedBlocks } from "./payload-mutator.js";
import { matchingInstructionStage } from "./instruction-file-stage.js";

export function installInstructionFileExperiment(state, doc = document) {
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
      state.instructionFileExperiment = { prompt: draft, prefix, now };
      input.dispatchEvent(new Event("change", { bubbles: true }));
      console.info("[BDS] Instruction-file test staged. Wait for the visible upload to finish, then send the unchanged draft.");
    } catch (error) {
      console.warn("[BDS] Instruction-file staging failed:", error);
      window.alert("Instruction-file test: " + error.message);
    }
  });
}
