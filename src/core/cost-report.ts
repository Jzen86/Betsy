import { usageStats } from "./memory/usage.js";
import { loadPrices, resolvePrice, costUsd, formatUsd, formatTokens, REFERENCE_MODELS } from "./pricing.js";

/**
 * Токены Betsy и сравнение цен.
 *
 * Владелец хочет видеть, сколько токенов ушло за сегодня/неделю/всё, и сколько
 * те же токены стоили бы на каждой модели из его таблицы. Первая часть —
 * только токены; вторая — по каждой модели три суммы за те же периоды.
 *
 * Это не фактический расход по моделям: Gemma сейчас на Google Free Tier, а
 * DeepSeek/GLM — платные. Команда ничего не переключает и не меняет.
 */
export function buildCostReport(): string {
  const table = loadPrices();
  const periods = [
    ["Сегодня", usageStats(1).total],
    ["7 дней", usageStats(7).total],
    ["Всего", usageStats(36500).total],
  ] as const;

  const lines: string[] = ["Токены Betsy:"];
  for (const [title, s] of periods) {
    const total = s.prompt + s.completion;
    lines.push(
      `${title}: вход ${formatTokens(s.prompt)}, выход ${formatTokens(s.completion)}, всего ${formatTokens(total)}`,
    );
  }

  lines.push("", "Сколько это стоило бы:");
  for (const model of REFERENCE_MODELS) {
    const price = resolvePrice(model.key, table.prices) ?? model;
    const costs = periods.map(([, s]) => formatUsd(costUsd(s.prompt, s.completion, price) ?? 0));
    lines.push(`${model.label}: сегодня ${costs[0]} · 7 дней ${costs[1]} · всего ${costs[2]}`);
  }

  lines.push("", "Считаются все токены Betsy; цены — по выбранной модели.");
  return lines.join("\n");
}
