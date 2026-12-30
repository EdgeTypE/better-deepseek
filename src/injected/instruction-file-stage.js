// Isolated, opt-in, first-turn prototype. No new network requests.
export const INSTRUCTION_STAGE_TTL_MS = 10 * 60 * 1000;

export function matchingInstructionStage(state, prompt, isFirstTurn, clock = Date.now()) {
  const stage = state.instructionFileExperiment;
  if (!stage || !isFirstTurn || stage.prompt !== prompt ||
      clock - stage.now.getTime() > INSTRUCTION_STAGE_TTL_MS) return null;
  return stage;
}

export function publishInstructionFileStatus(state, message = "") {
  if (typeof window === "undefined") return;
  const stage = state.instructionFileExperiment;
  const active = Boolean(stage && matchingInstructionStage(state, stage.prompt, true));
  window.dispatchEvent(new CustomEvent("bds:instruction-file-status", {
    detail: JSON.stringify({ active, message }),
  }));
}

export function cancelInstructionFileStage(state, message = "") {
  state.instructionFileExperiment = null;
  publishInstructionFileStatus(state, message);
}

export function resolveInstructionFileDelivery(state, stage, preview = false) {
  // Selecting the manual experiment is explicit consent to omit the inline
  // instructions. The user verifies the visible upload before sending.
  // Do not depend on an unverified attachment field or recomputed prefix.
  if (preview) return Boolean(stage);
  if (!state.instructionFileExperiment) return false;
  const matches = Boolean(stage && stage === state.instructionFileExperiment);
  cancelInstructionFileStage(state);

  if (!matches) {
    console.warn("[BDS] Instruction-file test fell back to inline injection (draft or first-turn context changed, or stage expired).");
    return false;
  }
  console.info("[BDS] Instruction-file test: inline prefix omitted.");
  return true;
}
