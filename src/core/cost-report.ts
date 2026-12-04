import { usageStats } from "./memory/usage.js";
import {
  loadPrices,
  resolvePrice,
  costUsd,
  formatUsd,
  formatTokens,
  REFERENCE_MODELS,
  type ReferenceModel,
} from "./pricing.js";

/**
 * Токены Betsy и сравнение цен.
 *
 * Владелец хочет видеть, сколько токенов ушло за сегодня/неделю/всё, и сколько
 * те же токены стоили бы на каждой модели из его таблицы. Первая часть —
 * только токены; вторая — по каждой модели три суммы за те же периоды.
 *
 * Если передан `modelQuery`, отдаём только одну модель: «сколько бы стоило на
 * Gemma 31B». Это не фактический расход по моделям: Gemma сейчас на Google
 * Free Tier, а DeepSeek/GLM — платные.
 */
export function buildCostReport(modelQuery?: string): string {
  const table = loadPrices();
  const periods = [
    ["Сегодня", usageStats(1).total],
    ["7 дней", usageStats(7).total],
    ["Всего", usageStats(36500).total],
  ] as const;

  const lineFor = (model: ReferenceModel): string => {
    const price = resolvePrice(model.key, table.prices) ?? model;
    const costs = periods.map(([, s]) => formatUsd(costUsd(s.prompt, s.completion, price) ?? 0));
    return `${model.label}: сегодня ${costs[0]} · 7 дней ${costs[1]} · всего ${costs[2]}`;
  };

  const lines: string[] = ["Токены Betsy:"];
  for (const [title, s] of periods) {
    const total = s.prompt + s.completion;
    lines.push(
      `${title}: вход ${formatTokens(s.prompt)}, выход ${formatTokens(s.completion)}, всего ${formatTokens(total)}`,
    );
  }

  const wanted = modelQuery ? findReferenceModel(modelQuery) : undefined;
  if (wanted) {
    lines.push("", "Стоимость:", lineFor(wanted));
  } else {
    if (modelQuery?.trim()) {
      lines.push("", `Модель «${modelQuery.trim()}» не нашла — вот все:`);
    } else {
      lines.push("", "Сколько это стоило бы:");
    }
    for (const model of REFERENCE_MODELS) lines.push(lineFor(model));
  }

  lines.push("", "Считаются все токены Betsy; цены — по выбранной модели.");
  return lines.join("\n");
}

/** Найти модель по ключу, подписи или небрежному запросу («GEMA 31B»). */
export function findReferenceModel(query: string): ReferenceModel | undefined {
  const words = (s: string) =>
    s
      .toLowerCase()
      .replace(/ё/g, "е")
      .replace(/gema/g, "gemma")
      .replace(/гем+а/g, "gemma")
      .replace(/free/g, "бесплатно")
      .replace(/[^a-zа-я0-9]+/g, " ")
      .trim()
      .split(/\s+/)
      .filter(Boolean);

  const key = query.toLowerCase().trim();
  const qw = words(query);
  if (!qw.length) return undefined;

  const scored = REFERENCE_MODELS.map((model) => {
    if (model.key === key) return { model, score: 100 };
    const lw = words(model.label);
    let score = 0;
    for (const w of qw) {
      if (lw.includes(w)) score += 2;
      else if (lw.some((x) => x === w || x.includes(w) || w.includes(x))) score += 1;
      else return { model, score: -1 };
    }
    return { model, score };
  })
    .filter((x) => x.score >= 0)
    .sort((a, b) => b.score - a.score || (b.model.in + b.model.out) - (a.model.in + a.model.out));

  if (!scored.length) return undefined;

  // При равном счёте платный вариант полезнее для сценария; free — только по слову.
  const top = scored[0].score;
  const tied = scored.filter((x) => x.score === top);
  const paid = tied.find((x) => x.model.in > 0 || x.model.out > 0);
  return paid?.model ?? tied[0].model;
}
