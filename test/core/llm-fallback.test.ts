import { describe, it, expect } from "vitest";
import { isBillingError, isRateLimitError } from "../../src/core/llm/providers/openrouter";
import { LLMRouter } from "../../src/core/llm/router";
import type { LLMClient, LLMResponse, LLMMessage, ToolDefinition, StreamCallback } from "../../src/core/llm/types";
import OpenAI from "openai";

describe("error classification", () => {
  it("detects 402 as billing error", () => {
    const err = new OpenAI.APIError(402, { message: "Payment required" }, "Payment required", {});
    expect(isBillingError(err)).toBe(true);
  });

  it("detects 429 with insufficient_quota as billing error", () => {
    const err = new OpenAI.APIError(429, { message: "insufficient_quota: you have run out of credits" }, "insufficient_quota", {});
    expect(isBillingError(err)).toBe(true);
  });

  it("detects 403 with billing message as billing error", () => {
    const err = new OpenAI.APIError(403, { message: "Your credits have been exhausted" }, "credits exhausted", {});
    expect(isBillingError(err)).toBe(true);
  });

  it("detects regular 429 as rate limit, not billing", () => {
    const err = new OpenAI.APIError(429, { message: "Rate limit exceeded" }, "Rate limit exceeded", {});
    expect(isBillingError(err)).toBe(false);
    expect(isRateLimitError(err)).toBe(true);
  });

  it("detects 404 as rate limit (dead model)", () => {
    const err = new OpenAI.APIError(404, { message: "Model not found" }, "Model not found", {});
    expect(isRateLimitError(err)).toBe(true);
  });

  it("does not classify 500 as billing or rate limit", () => {
    const err = new OpenAI.APIError(500, { message: "Internal server error" }, "Internal server error", {});
    expect(isBillingError(err)).toBe(false);
    expect(isRateLimitError(err)).toBe(false);
  });
});

function mockResponse(text: string): LLMResponse {
  return { text, stopReason: "end_turn" };
}

const rateLimited = () => new OpenAI.APIError(429, { message: "Rate limit exceeded" }, "Rate limit exceeded", {});
const badRequest = () => new OpenAI.APIError(400, { message: "Bad request" }, "Bad request", {});

/**
 * Роутер с подменённым сборщиком клиентов.
 *
 * `buildClient` вызывается лениво, при первом обращении к кандидату, поэтому
 * подмена работает и без ручного пересоздания делегатов.
 */
function createTestRouter(opts: {
  primary: (messages: LLMMessage[], tools?: ToolDefinition[]) => Promise<LLMResponse>;
  fallback?: (messages: LLMMessage[], tools?: ToolDefinition[]) => Promise<LLMResponse>;
  primaryRetryAfterMs?: number;
}) {
  const router = new LLMRouter({
    provider: "openrouter",
    api_key: "test-key",
    fast_model: "test/fast",
    strong_model: "test/strong",
    fallback_models: ["free/model-1", "free/model-2"],
    primary_retry_after_ms: opts.primaryRetryAfterMs,
  });

  (router as unknown as { buildClient: (p: string, m: string) => LLMClient }).buildClient = (
    _provider: string,
    model: string,
  ) => {
    const isMain = model === "test/fast" || model === "test/strong";
    const chatFn = isMain ? opts.primary : (opts.fallback ?? (async () => mockResponse("fallback response")));
    return {
      chat: chatFn,
      chatStream: async (msgs: LLMMessage[], onChunk: StreamCallback, tools?: ToolDefinition[]) => {
        const res = await chatFn(msgs, tools);
        if (res.text) onChunk(res.text);
        return res;
      },
    };
  };

  return router;
}

describe("LLMRouter fallback", () => {
  it("accepts fallback_models config and returns proxy clients", () => {
    const router = new LLMRouter({
      provider: "openrouter",
      api_key: "test-key",
      fast_model: "test/fast",
      strong_model: "test/strong",
      fallback_models: ["free/model-1", "free/model-2"],
    });
    const fast = router.fast();
    const strong = router.strong();
    expect(fast).toBeDefined();
    expect(strong).toBeDefined();
    expect(fast.chat).toBeTypeOf("function");
    expect(fast.chatStream).toBeTypeOf("function");
    router.destroy();
  });

  it("uses default fallback_models when not provided", () => {
    const router = new LLMRouter({
      provider: "openrouter",
      api_key: "test-key",
      fast_model: "test/fast",
      strong_model: "test/strong",
    });
    expect(router.fast()).toBeDefined();
    router.destroy();
  });

  it("exposes mode as normal initially", () => {
    const router = new LLMRouter({
      provider: "openrouter",
      api_key: "test-key",
      fast_model: "test/fast",
      strong_model: "test/strong",
    });
    expect(router.mode).toBe("normal");
    router.destroy();
  });
});

describe("LLMRouter chain", () => {
  it("switches to fallback on rate limit and says so once", async () => {
    const router = createTestRouter({
      primary: async () => { throw rateLimited(); },
      fallback: async () => mockResponse("fallback works"),
    });

    const first = await router.fast().chat([{ role: "user", content: "hello" }]);
    expect(first.text).toContain("Основная модель не отвечает");
    expect(first.text).toContain("fallback works");
    expect(router.mode).toBe("degraded");

    const second = await router.fast().chat([{ role: "user", content: "hello again" }]);
    expect(second.text).toBe("fallback works");
    router.destroy();
  });

  it("tries the next fallback when the first one also fails", async () => {
    let fallbackCalls = 0;
    const router = createTestRouter({
      primary: async () => { throw rateLimited(); },
      fallback: async () => {
        fallbackCalls++;
        if (fallbackCalls === 1) throw rateLimited();
        return mockResponse("second fallback works");
      },
    });

    const result = await router.fast().chat([{ role: "user", content: "hello" }]);
    expect(result.text).toContain("second fallback works");
    expect(fallbackCalls).toBe(2);
    router.destroy();
  });

  it("returns to the primary model after the pause instead of staying degraded", async () => {
    let primaryUp = false;
    const router = createTestRouter({
      // Пауза длиннее секундной задержки между попытками, иначе к моменту
      // возврата из хода она уже истечёт — и тест проверял бы не то.
      primaryRetryAfterMs: 1500,
      primary: async () => {
        if (!primaryUp) throw rateLimited();
        return mockResponse("primary works");
      },
      fallback: async () => mockResponse("fallback works"),
    });

    const degraded = await router.fast().chat([{ role: "user", content: "hello" }]);
    expect(degraded.text).toContain("fallback works");
    expect(router.mode).toBe("degraded");

    primaryUp = true;
    await new Promise((r) => setTimeout(r, 600));

    expect(router.mode).toBe("normal");
    const recovered = await router.fast().chat([{ role: "user", content: "hello again" }]);
    expect(recovered.text).toContain("primary works");
    expect(recovered.text).toContain("Снова работаю на основной модели");
    expect(router.describeFast()).toBe("openrouter/test/fast");
    router.destroy();
  });

  it("does not change model on an error that another model cannot fix", async () => {
    let fallbackCalled = false;
    const router = createTestRouter({
      primary: async () => { throw badRequest(); },
      fallback: async () => { fallbackCalled = true; return mockResponse("never"); },
    });

    await expect(router.fast().chat([{ role: "user", content: "hello" }])).rejects.toThrow("Bad request");
    expect(fallbackCalled).toBe(false);
    router.destroy();
  });

  it("retries chatStream on a pre-stream failure (no chunks sent)", async () => {
    const router = createTestRouter({
      primary: async () => { throw rateLimited(); },
      fallback: async () => mockResponse("stream fallback works"),
    });

    const result = await router.fast().chatStream([{ role: "user", content: "hello" }], () => {}, []);
    expect(result.text).toContain("stream fallback works");
    router.destroy();
  });

  it("does not start a second stream when part of the reply already went out", async () => {
    const router = createTestRouter({
      primary: async () => { throw rateLimited(); },
      fallback: async () => mockResponse("x"),
    });
    (router as unknown as { buildClient: unknown }).buildClient = () => ({
      chat: async () => mockResponse("x"),
      chatStream: async (_msgs: LLMMessage[], onChunk: StreamCallback) => {
        onChunk("половина реплики");
        throw rateLimited();
      },
    });

    await expect(router.fast().chatStream([{ role: "user", content: "hello" }], () => {}, [])).rejects.toThrow();
    router.destroy();
  });
});
