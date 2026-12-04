import { describe, it, expect } from "vitest";
import { trimHistoryToUserBoundary } from "../../src/core/memory/trim.js";
import type { LLMMessage } from "../../src/core/llm/types.js";

const msg = (role: LLMMessage["role"], content = role): LLMMessage => ({ role, content });

describe("trimHistoryToUserBoundary", () => {
  it("короткую историю не трогает", () => {
    const history = [msg("user"), msg("assistant")];
    expect(trimHistoryToUserBoundary(history, 40)).toBe(history);
  });

  it("начинает с реплики человека, а не с tool-ответа", () => {
    const history = [
      msg("user"),
      msg("assistant"),
      msg("user"),
      msg("assistant"),
      msg("tool"),
      msg("tool"),
      msg("assistant"),
      msg("user"),
      msg("assistant"),
    ];
    const out = trimHistoryToUserBoundary(history, 4);
    expect(out[0].role).toBe("user");
    // окно из 4 начиналось с tool, поэтому берём ближайшего человека внутри
    expect(out.map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  it("если в окне человека нет — отступает до его последней реплики", () => {
    const history = [
      msg("user"),
      msg("assistant"),
      ...Array.from({ length: 6 }, () => msg("tool")),
    ];
    const out = trimHistoryToUserBoundary(history, 3);
    expect(out[0].role).toBe("user");
    expect(out.length).toBe(history.length);
  });

  it("не оставляет сироту assistant(tool_calls) в конце окна", () => {
    // Последний assistant с вызовом без tool-ответа — это ещё не граница,
    // но она не должна оказаться первой.
    const history = [msg("user"), msg("assistant"), msg("tool"), msg("assistant")];
    const out = trimHistoryToUserBoundary(history, 3);
    expect(out[0].role).toBe("user");
  });
});
