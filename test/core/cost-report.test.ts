import { describe, it, expect } from "vitest";
import { findReferenceModel } from "../../src/core/cost-report.js";

describe("findReferenceModel", () => {
  it("понимает небрежное «GEMA 31B»", () => {
    expect(findReferenceModel("GEMA 31B")?.key).toBe("gemma-4-31b");
  });

  it("предпочитает платный вариант, если не просят free", () => {
    expect(findReferenceModel("gemma 4 26b")?.key).toBe("gemma-4-26b");
  });

  it("понимает просьбу про бесплатный вариант", () => {
    expect(findReferenceModel("gemma 4 26b free")?.key).toBe("gemma-4-26b-free");
  });

  it("находит GPT по ключу и названию", () => {
    expect(findReferenceModel("gpt-4.1-nano")?.key).toBe("gpt-4.1-nano");
    expect(findReferenceModel("GPT 6 Luna")?.key).toBe("gpt-6-luna");
  });

  it("не выдумывает незнакомую модель", () => {
    expect(findReferenceModel("qwen 99b")).toBeUndefined();
  });
});
