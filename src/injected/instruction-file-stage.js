// Isolated, opt-in, first-turn prototype. No new network requests.
export const INSTRUCTION_STAGE_TTL_MS = 10 * 60 * 1000;

export function matchingInstructionStage(state, prompt, isFirstTurn, clock = Date.now()) {
  const stage = state.instructionFileExperiment;
  if (!stage || !isFirstTurn || stage.prompt !== prompt ||
      clock - stage.now.getTime() > INSTRUCTION_STAGE_TTL_MS) return null;
  return stage;
}

export function resolveInstructionFileDelivery(state, stage, preview = false) {
  // Selecting the manual experiment is explicit consent to omit the inline
  // instructions. The user verifies the visible upload before sending.
  // Do not depend on an unverified attachment field or recomputed prefix.
  if (preview) return Boolean(stage);
  if (!state.instructionFileExperiment) return false;
  state.instructionFileExperiment = null;

  if (!stage) {
    console.warn("[BDS] Instruction-file test fell back to inline injection (draft or first-turn context changed, or stage expired).");
    return false;
  }
  console.info("[BDS] Instruction-file test: inline prefix omitted.");
  return true;
}
