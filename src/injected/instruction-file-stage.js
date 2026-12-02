// Isolated, opt-in, first-turn prototype. No new network requests.
export const INSTRUCTION_STAGE_TTL_MS = 10 * 60 * 1000;

export function matchingInstructionStage(state, prompt, isFirstTurn, clock = Date.now()) {
  const stage = state.instructionFileExperiment;
  if (!stage || !isFirstTurn || stage.prompt !== prompt ||
      clock - stage.now.getTime() > INSTRUCTION_STAGE_TTL_MS) return null;
  return stage;
}

export function resolveInstructionFileDelivery(state, stage, prefix, payload, preview = false) {
  // The telemetry preview has no file references; it must not consume the stage.
  const matches = Boolean(stage && prefix && stage.prefix === prefix);
  if (preview) return matches;
  if (!state.instructionFileExperiment) return false;
  state.instructionFileExperiment = null;

  // This deliberately supports a single attachment only. ref_file_ids is an
  // experimental assumption about the website's request schema, not a new API
  // call. If absent or ambiguous, leave ordinary inline injection intact.
  const refs = payload.ref_file_ids;
  const confirmed = matches && Array.isArray(refs) && refs.length === 1 &&
    typeof refs[0] === "string" && refs[0].length > 0;
  if (!confirmed) {
    console.warn("[BDS] Instruction-file test fell back to inline injection (draft, prefix or file reference did not match).");
    return false;
  }
  console.info("[BDS] Instruction-file test: inline prefix omitted.");
  return true;
}
