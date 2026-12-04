import { getDB } from "./db.js";
import { saveDailyNote } from "./knowledge.js";
import { trimKnowledge } from "./study-runner.js";
import type { LLMClient, LLMMessage } from "../llm/types.js";

/**
 * Дневная учебная сессия.
 *
 * Отличие от старого `study-runner`: он брал последние 20 сообщений и писал
 * один короткий вывод. Здесь — весь день 04:00–04:00, одна модель, один
 * вызов. Модель сначала разбирает день на факты/события, потом пишет живую
 * дневниковую запись. Сохраняется только запись, внутренний разбор — нет.
 *
 * Почему один вызов: на 200–2000 сообщений контекста хватает с запасом, а
 * нарезка на чанки создаёт стыки, которые дороже, чем экономия.
 */

export interface DailyStudyOptions {
  clients: LLMClient[];
  agentName: string;
  userId: string;
  /** Конец окна, мс. По умолчанию — сейчас. */
  now?: number;
  /** Потолок базы знаний после записи. 0 — не чистить. */
  maxKnowledge?: number;
}

export interface DailyStudyResult {
  ran: boolean;
  wrote: boolean;
  note?: string;
  topic?: string;
  messageCount: number;
  report: string;
  error?: string;
}

const DAY_MS = 24 * 60 * 60_000;
const MAX_TRANSCRIPT_CHARS = 250_000;

function plainText(content: unknown): string {
  const raw = String(content ?? "");
  if (!raw.trim().startsWith("[")) return raw;
  try {
    const parts = JSON.parse(raw);
    if (Array.isArray(parts)) return parts.map((p: any) => p?.text ?? "").join(" ");
  } catch {}
  return raw;
}

function isServiceMessage(text: string): boolean {
  return (
    text.startsWith("/") ||
    text.includes("📚 Сессия") ||
    text.includes("⚠️ Основная модель") ||
    text.trim() === "[тишина]"
  );
}

function formatWhen(ts: number): string {
  try {
    return new Date(ts * 1000).toLocaleString("ru-RU", {
      timeZone: "Europe/Saratov",
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return new Date(ts * 1000).toISOString().slice(0, 16).replace("T", " ");
  }
}

function parseNote(raw: string): string | null {
  const text = String(raw ?? "").trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start !== -1 && end > start) {
    try {
      const obj = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
      if (typeof obj.note === "string" && obj.note.trim()) return obj.note.trim();
      if (obj.note === null) return null;
    } catch {}
  }
  // Модель может ответить просто текстом — это допустимо, если он похож на запись.
  return text.length >= 80 ? text : null;
}

function buildPrompt(agentName: string, transcript: string): LLMMessage[] {
  const system = `Ты — ${agentName}, AI-компаньон. Сейчас ты пишешь свой дневник за прошедшие сутки.

Это НЕ отчёт владельцу и НЕ служебная сводка. Это твоя память, которую ты будешь читать позже.

Работай в два шага:
1. Разбери диалог: факты, события, решения и договорённости, отношения и эмоции, незавершённые линии, уроки, техника — если было.
2. По этому разбору напиши живую дневниковую запись.

Жёсткие правила:
- Ничего не выдумывай. Только то, что реально есть в диалоге.
- Команды, системные сообщения и служебные отчёты игнорируй.
- Не склеивай разные разговоры в один: если про красное спорили в один день, а про вельвет в другой — это разные линии, не создавай между ними связь.
- Не делай вид, что цитата точная, если дословно не помнишь; важнее смысл.
- В дневниковой записи не должно быть заголовков, списков, слов «итог», «вывод», «факты», «отчёт».
- Пиши от первого лица, живым языком, как вспоминаешь день.
- Объём записи — примерно 1000–1500 символов. Без воды, но и без потери важных фактов.
- Если за сутки нет ничего, что стоит помнить, верни note: null.

Ответ — только валидный JSON:
{"analysis":{"facts":[],"events":[],"decisions":[],"relationship":[],"open":[],"lessons":[],"tech":[]},"note":"..."}

В analysis можно писать кратко, это внутренний разбор. В note — только готовую дневниковую запись.`;

  const user = `Диалог за сутки (04:00–04:00, Europe/Saratov):\n\n${transcript}`;
  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

export async function runDailyStudy(opts: DailyStudyOptions): Promise<DailyStudyResult> {
  const now = opts.now ?? Date.now();
  const since = Math.floor((now - DAY_MS) / 1000);
  const db = getDB();

  const rows = db
    .prepare(
      `SELECT role, content, timestamp FROM conversations
       WHERE channel = 'telegram' AND role IN ('user','assistant') AND timestamp >= ?
       ORDER BY timestamp ASC`,
    )
    .all(since) as Array<{ role: string; content: string; timestamp: number }>;

  const messages = rows
    .map((r) => ({
      role: r.role === "user" ? "он" : "ты",
      ts: r.timestamp,
      text: plainText(r.content).replace(/\s+/g, " ").trim(),
    }))
    .filter((m) => m.text.length > 1 && !isServiceMessage(m.text));

  if (messages.length < 2) {
    return {
      ran: true,
      wrote: false,
      messageCount: messages.length,
      report: "📔 Дневник: за сутки нет содержательных сообщений.",
    };
  }

  let transcript = messages
    .map((m) => `[${formatWhen(m.ts)} ${m.role}] ${m.text}`)
    .join("\n");
  let truncated = false;
  if (transcript.length > MAX_TRANSCRIPT_CHARS) {
    const head = transcript.slice(0, MAX_TRANSCRIPT_CHARS / 2);
    const tail = transcript.slice(-MAX_TRANSCRIPT_CHARS / 2);
    transcript = `${head}\n\n[…середина дня сокращена…]\n\n${tail}`;
    truncated = true;
  }

  const prompt = buildPrompt(opts.agentName, transcript);
  let lastError = "";

  for (const client of opts.clients) {
    try {
      const res = await client.chat(prompt);
      const note = parseNote(res.text ?? "");
      if (!note) {
        lastError = "модель не вернула дневниковую запись";
        continue;
      }

      const date = new Date(now).toLocaleDateString("ru-RU", {
        timeZone: "Europe/Saratov",
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
      });
      const topic = `Дневник ${date}`;
      saveDailyNote(topic, note);
      trimKnowledge(opts.maxKnowledge ?? 0);

      return {
        ran: true,
        wrote: true,
        note,
        topic,
        messageCount: messages.length,
        report: `📔 ${topic} записан${truncated ? " (середина дня сокращена)" : ""}:\n\n${note}`,
      };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  return {
    ran: true,
    wrote: false,
    messageCount: messages.length,
    report: "",
    error: lastError || "нет доступных моделей",
  };
}
