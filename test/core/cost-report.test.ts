import { describe, it, expect } from "vitest";
import { findReferenceModel } from "../../src/core/cost-report.js";

describe("findReferenceModel", () => {
  it("находит Qwen4 по ключу и названию", () => {
    expect(findReferenceModel("qwen4 35b")?.key).toBe("qwen4-35b-a3b");
    expect(findReferenceModel("Qwen4 35B A3B")?.key).toBe("qwen4-35b-a3b");
  });

  it("находит Qwen-Plus", () => {
    expect(findReferenceModel("qwen plus")?.key).toBe("qwen-plus");
  });

  it("находит Gemma 26B", () => {
    expect(findReferenceModel("gemma 26b")?.key).toBe("gemma-4-26b");
  });

  it("не выдумывает незнакомую модель", () => {
    expect(findReferenceModel("gemma 31b")).toBeUndefined();
    expect(findReferenceModel("qwen 99b")).toBeUndefined();
  });
});
