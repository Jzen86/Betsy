import { describe, it, expect } from "vitest";
import { toOpenAIMessages } from "../../src/core/llm/providers/openai-compat";

/**
 * Gemini 3.x не принимает вызов инструмента без подписи мысли.
 *
 * Живой случай 29.11: `gemini-3.1-flash-lite` отвечал 400 «Function call is
 * missing a thought_signature», и это роняло запасной путь на любом ходе после
 * вызова инструмента — из-за чего не уходили отчёты. Подпись приходит от
 * провайдера в `extra_content.google.thought_signature` и должна вернуться
 * обратно в том же виде.
 */
describe("thought_signature в истории вызовов", () => {
  it("сохраняет подпись при отправке", () => {
    const messages = [
      {
        role: "assistant" as const,
        content: "",
        toolCalls: [{ id: "c1", name: "shell", arguments: { command: "ls" }, thoughtSignature: "SIGN" }],
      },
    ];
    const out = toOpenAIMessages(messages);
    const call = (out[0] as unknown as { tool_calls: Array<{ extra_content?: { google?: { thought_signature?: string } } }> })
      .tool_calls[0];
    expect(call.extra_content?.google?.thought_signature).toBe("SIGN");
  });

  it("без подписи лишнего поля не добавляет", () => {
    const messages = [
      { role: "assistant" as const, content: "", toolCalls: [{ id: "c1", name: "shell", arguments: { command: "ls" } }] },
    ];
    const out = toOpenAIMessages(messages);
    const call = (out[0] as unknown as { tool_calls: Array<Record<string, unknown>> }).tool_calls[0];
    expect("extra_content" in call).toBe(false);
  });
});
