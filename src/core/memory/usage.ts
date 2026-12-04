import { getDB } from "./db.js";

/**
 * Расход токенов по вызовам модели.
 *
 * Зачем в базе, а не в журнале: `engine`-строки живут до ротации journald и
 * ничего не помнят о прошлой неделе. Калькулятор должен переживать рестарты,
 * поэтому каждая успешная сессия модели пишет сюда фактический `usage` от
 * провайдера — вход, выход и имя модели.
 *
 * Кто пишет: роутер (`onUsage` в LLMRouter), поэтому сюда попадают и обычные
 * ходы, и инструменты, и сжатие/самообучение — всё, что ходит через LLM.
 */

export interface UsageByModel {
  model: string;
  prompt: number;
  completion: number;
  turns: number;
}

export interface UsageStats {
  total: { prompt: number; completion: number; turns: number };
  byModel: UsageByModel[];
}

export function recordUsage(model: string, prompt: number, completion: number, ts = Math.floor(Date.now() / 1000)): void {
  const p = Math.round(Number(prompt) || 0);
  const c = Math.round(Number(completion) || 0);
  if (!p && !c) return;
  try {
    getDB()
      .prepare("INSERT INTO usage (ts, model, prompt, completion) VALUES (?, ?, ?, ?)")
      .run(ts, model || "unknown", p, c);
  } catch (err) {
    // Счётчик не должен ронять ответ: если база занята — просто теряем строку.
    console.error("usage:", err instanceof Error ? err.message : err);
  }
}

export function usageStats(days = 1): UsageStats {
  const since = Math.floor(Date.now() / 1000) - Math.max(0, days) * 86_400;
  const rows = getDB()
    .prepare(
      "SELECT model, SUM(prompt) AS p, SUM(completion) AS c, COUNT(*) AS n " +
        "FROM usage WHERE ts >= ? GROUP BY model ORDER BY p DESC",
    )
    .all(since) as Array<{ model: string; p: number; c: number; n: number }>;

  const byModel: UsageByModel[] = rows.map((r) => ({
    model: r.model,
    prompt: Number(r.p) || 0,
    completion: Number(r.c) || 0,
    turns: Number(r.n) || 0,
  }));

  const total = byModel.reduce(
    (acc, r) => ({
      prompt: acc.prompt + r.prompt,
      completion: acc.completion + r.completion,
      turns: acc.turns + r.turns,
    }),
    { prompt: 0, completion: 0, turns: 0 },
  );

  return { total, byModel };
}
