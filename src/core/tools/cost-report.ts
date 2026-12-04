import type { Tool, ToolParam, ToolResult } from "./types.js";
import { buildCostReport } from "../cost-report.js";

/**
 * Отчёт по токенам и ценам по просьбе словами.
 *
 * Команда `/cost` живёт в Telegram-канале, но владелец хочет просто спросить
 * «сколько токенов потратили?» или «сколько бы стоило на Gemma 31B». Поэтому
 * тот же отчёт доступен инструментом: его вызывает рабочая модель
 * (chat-route намеренно не получает этот тул).
 */
export class CostReportTool implements Tool {
  name = "token_report";
  description =
    "Показать расход токенов Betsy: вход, выход и всего за сегодня, 7 дней и всё время, " +
    "и сколько те же токены стоили бы на моделях из таблицы цен. " +
    "model — необязательно: одна модель, например gemma-4-31b, gemma-4-26b, gpt-6-luna, gpt-4.1-nano, gpt-4o-mini. " +
    "Ничего не меняет.";
  parameters: ToolParam[] = [
    {
      name: "model",
      type: "string",
      description: "Необязательно: конкретная модель из таблицы цен (ключ или название).",
      required: false,
    },
  ];

  async execute(params: Record<string, unknown> = {}): Promise<ToolResult> {
    const model = typeof params.model === "string" ? params.model : "";
    return {
      success: true,
      output: "Готовый отчёт — покажи его как есть, без пересказа:\n\n" + buildCostReport(model),
    };
  }
}

export const costReportTool = new CostReportTool();
