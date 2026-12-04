import type { LLMMessage } from "../llm/types.js";

/**
 * Обрезка истории до последних `limit` сообщений, начиная с реплики человека.
 *
 * Зачем не просто `slice(-limit)`. История — не ровные строки: идёт
 * `user` → `assistant(tool_calls)` → `tool` → ... Если отрезать ровно по
 * счёту, первым сообщением может оказаться `tool` без парного вызова, и
 * OpenAI-совместимый провайдер отвечает 400: «tool message without preceding
 * tool_calls». `loadHistory` такую границу чинит, а обрезка в памяти — нет
 * (поймано 04.12.2026: два срабатывания подряд прошли только по удаче).
 *
 * Правило: начинаем с ближайшего `user` внутри окна. Если в окне человека
 * нет (например, идут одни вызовы инструментов), отступаем назад до его
 * последней реплики — лучше взять чуть больше, чем уронить ход.
 */
export function trimHistoryToUserBoundary(history: LLMMessage[], limit: number): LLMMessage[] {
  if (limit <= 0 || history.length <= limit) return history;

  const start = history.length - limit;
  let cut = start;
  while (cut < history.length && history[cut].role !== "user") cut++;

  if (cut >= history.length) {
    // В окне нет реплики человека — ищем его последнюю реплику до окна.
    for (let i = start - 1; i >= 0; i--) {
      if (history[i].role === "user") {
        cut = i;
        break;
      }
    }
  }

  // Если человека нет вообще (странная история) — оставляем как было: режем
  // по счёту, чтобы память не росла бесконечно.
  return cut < history.length ? history.slice(cut) : history.slice(start);
}
