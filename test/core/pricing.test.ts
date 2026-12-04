import { describe, it, expect } from "vitest";
import { DEFAULT_PRICES, resolvePrice, costUsd, formatUsd } from "../../src/core/pricing.js";

describe("pricing", () => {
  it("находит цену по полному provider/model", () => {
    const p = resolvePrice("opencode/deepseek-v4.1-flash", DEFAULT_PRICES);
    expect(p).toEqual({ in: 0.3, out: 1.2, cache: 0.006 });
  });

  it("находит цену по голому имени", () => {
    const p = resolvePrice("gemini-3.1-flash-lite", DEFAULT_PRICES);
    expect(p?.in).toBe(0.25);
    expect(p?.out).toBe(1.5);
  });

  it("не выдумывает цену для незнакомой модели", () => {
    expect(resolvePrice("openrouter/some-new-model", DEFAULT_PRICES)).toBeUndefined();
  });

  it("считает цену за миллион токенов", () => {
    const p = DEFAULT_PRICES["opencode/glm-5.3-flash"];
    expect(costUsd(1_000_000, 1_000_000, p)).toBeCloseTo(0.65, 6);
  });

  it("бесплатная модель — ноль", () => {
    expect(formatUsd(costUsd(1_000_000, 1_000_000, DEFAULT_PRICES["google/gemma-4-26b-a4b-it"])!)).toBe("$0");
  });
});
