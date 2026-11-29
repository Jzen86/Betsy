/** A tool call requested by the LLM. */
export interface ToolUseRequest {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /**
   * Подпись мысли для Gemini 3.x.
   *
   * Живой случай 29.11: `gemini-3.1-flash-lite` отвечает 400 «Function call is
   * missing a thought_signature», если в истории есть вызов инструмента без
   * этой подписи. Провайдер отдаёт её в `tool_calls[].extra_content.google`,
   * и её нужно вернуть в том же виде — иначе запасной путь на Gemini падает
   * на любом ходе после вызова инструмента. Вызовы, восстановленные из текста
   * (DSML/inline), подписи не имеют: для таких история чистится.
   */
  thoughtSignature?: string;
}

/** A content part for multimodal messages. */
export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

/** A single message in a chat conversation. */
export interface LLMMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | ContentPart[];
  /** Tool calls made by the assistant (role=assistant only). */
  toolCalls?: ToolUseRequest[];
  /** ID of the tool call this message is a result for (role=tool only). */
  toolCallId?: string;
}

/** A chunk emitted during streaming. */
export interface LLMStreamChunk {
  delta: string;
  done: boolean;
}

/** A complete (non-streaming) LLM response. */
export interface LLMResponse {
  text: string;
  toolCalls?: ToolUseRequest[];
  /**
   * Чем закончился ответ — и это не косметика.
   *
   * `incomplete` и `filtered` существуют потому, что провайдер умеет закрыть
   * поток молча: без финального `finish_reason` (обрыв связи) или с отдачей,
   * срезанной фильтром. Раньше оба случая переводились в `end_turn`, то есть
   * обрубок «Ну да, по бумагам и» уходил человеку как готовая фраза
   * (23.11, четыре ответа за вечер). Отличить их от честного «закончила»
   * теперь можно, и движок на них переспрашивает, а не отправляет.
   */
  stopReason: "end_turn" | "tool_use" | "max_tokens" | "incomplete" | "filtered";
  usage?: { promptTokens: number; completionTokens: number };
}

/** Tool definition in OpenAI function-calling format. */
export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: {
      type: "object";
      properties: Record<string, unknown>;
      required?: string[];
    };
  };
}

/** Callback receiving text chunks during streaming. */
export type StreamCallback = (chunk: string) => void;

/** Minimal client interface used by the router. */
export interface LLMClient {
  chat(messages: LLMMessage[], tools?: ToolDefinition[]): Promise<LLMResponse>;
  /** Streaming chat — calls onChunk with each text delta, returns final response. */
  chatStream(messages: LLMMessage[], onChunk: StreamCallback, tools?: ToolDefinition[]): Promise<LLMResponse>;
}
