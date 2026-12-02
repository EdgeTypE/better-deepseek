// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { matchingInstructionStage, resolveInstructionFileDelivery, cancelInstructionFileStage } from "./instruction-file-stage.js";
import { mutatePayload } from "./payload-mutator.js";

function fixture() {
  const stage = { prompt: "hello", prefix: "instructions", now: new Date() };
  return { stage, state: {
    instructionFileExperiment: stage,
    config: {
      systemPrompt: "CORE_SYS",
      skills: [], memories: [],
      systemPromptInjectionFrequency: "first",
      injectSystemDateTime: false,
      followUpSuggestions: false,
    },
  } };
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
    expect(resolveInstructionFileDelivery(state, stage, true)).toBe(true);
    expect(state.instructionFileExperiment).toBe(stage);
  });
  it("consumes the matching stage only once", () => {
    const { stage, state } = fixture();
    expect(resolveInstructionFileDelivery(state, stage)).toBe(true);
    expect(state.instructionFileExperiment).toBeNull();
    expect(resolveInstructionFileDelivery(state, stage)).toBe(false);
  });
  it("restores normal injection after explicit cancellation", () => {
    const { stage, state } = fixture();
    cancelInstructionFileStage(state);
    expect(matchingInstructionStage(state, "hello", true)).toBeNull();
    expect(resolveInstructionFileDelivery(state, stage)).toBe(false);
    const payload = { chat_session_id: "s1", parent_message_id: null, prompt: "hello" };
    mutatePayload(payload, state);
    expect(payload.prompt).toContain("CORE_SYS");
  });
  it("keeps the ordinary path on a nonmatching send", () => {
    const { state } = fixture();
    expect(resolveInstructionFileDelivery(state, null)).toBe(false);
    expect(state.instructionFileExperiment).toBeNull();
  });
  it("omits the actual prefix even with no file ID field and a different recomputed prefix", () => {
    const { state } = fixture();
    const payload = { chat_session_id: "s1", parent_message_id: null, prompt: "hello" };
    mutatePayload(payload, state);
    expect(payload.prompt).toBe("hello");
    expect(state.instructionFileExperiment).toBeNull();
  });
  it("also suppresses injection for the first user message in an array payload", () => {
    const { state } = fixture();
    const payload = { chat_session_id: "s1", messages: [{ role: "user", content: "hello" }] };
    mutatePayload(payload, state);
    expect(payload.messages[0].content).toBe("hello");
    expect(state.instructionFileExperiment).toBeNull();
  });
  it("still injects normally without selecting the attachment action", () => {
    const { state } = fixture();
    state.instructionFileExperiment = null;
    const payload = { chat_session_id: "s1", parent_message_id: null, prompt: "hello" };
    mutatePayload(payload, state);
    expect(payload.prompt).toContain("CORE_SYS");
  });
  it("does not suppress injection for a changed draft", () => {
    const { state } = fixture();
    const payload = { chat_session_id: "s1", parent_message_id: null, prompt: "changed" };
    mutatePayload(payload, state);
    expect(payload.prompt).toContain("CORE_SYS");
  });
});
