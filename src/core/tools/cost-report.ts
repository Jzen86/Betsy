import type { Tool, ToolParam, ToolResult } from "./types.js";
import { buildCostReport } from "../cost-report.js";

/**
 * Отчёт по токенам и ценам по просьбе словами.
 *
 * Команда `/cost` живёт в Telegram-канале, но владелец хочет просто спросить
 * «сколько токенов потратили?». Поэтому тот же отчёт доступен инструментом:
 * его вызывает рабочая модель (chat-route намеренно не получает этот тул,
 * чтобы Gemma не тянула tool-вызовы в болтовне).
 */
export class CostReportTool implements Tool {
  name = "token_report";
  description =
    "Показать расход токенов Betsy: вход, выход и всего за сегодня, 7 дней и всё время, " +
    "и сколько те же токены стоили бы на каждой модели из таблицы цен. Ничего не меняет, параметров не требует.";
  parameters: ToolParam[] = [];

  async execute(): Promise<ToolResult> {
    return {
      success: true,
      output: "Готовый отчёт — покажи его как есть, без пересказа:\n\n" + buildCostReport(),
    };
  }
}

export const costReportTool = new CostReportTool();
