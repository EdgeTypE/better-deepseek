import { describe, expect, it } from "vitest";
import { matchingInstructionStage, resolveInstructionFileDelivery } from "./instruction-file-stage.js";

function fixture() {
  const stage = { prompt: "hello", prefix: "instructions", now: new Date() };
  return { stage, state: { instructionFileExperiment: stage } };
}

describe("instruction-file experiment", () => {
  it("matches only the staged first-turn draft", () => {
    const { stage, state } = fixture();
    expect(matchingInstructionStage(state, "hello", true)).toBe(stage);
    expect(matchingInstructionStage(state, "changed", true)).toBeNull();
    expect(matchingInstructionStage(state, "hello", false)).toBeNull();
    expect(matchingInstructionStage(state, "hello", true, stage.now.getTime() + 600001)).toBeNull();
  });
  it("leaves previews non-consuming", () => {
    const { stage, state } = fixture();
    expect(resolveInstructionFileDelivery(state, stage, "instructions", {}, true)).toBe(true);
    expect(state.instructionFileExperiment).toBe(stage);
  });
  it("omits the inline prefix only for a matching single-file send", () => {
    const { stage, state } = fixture();
    expect(resolveInstructionFileDelivery(state, stage, "instructions", { ref_file_ids: ["test-id"] })).toBe(true);
    expect(state.instructionFileExperiment).toBeNull();
  });
  it.each([{}, { ref_file_ids: [] }, { ref_file_ids: ["one", "two"] }])("falls back when attachment confirmation is missing or ambiguous", (payload) => {
    const { stage, state } = fixture();
    expect(resolveInstructionFileDelivery(state, stage, "instructions", payload)).toBe(false);
    expect(state.instructionFileExperiment).toBeNull();
  });
  it("falls back when the instruction content changes", () => {
    const { stage, state } = fixture();
    expect(resolveInstructionFileDelivery(state, stage, "changed", { ref_file_ids: ["one"] })).toBe(false);
  });
});
