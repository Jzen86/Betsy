import { getDB } from "./db.js";

export interface KnowledgeRow {
  id: number;
  topic: string;
  insight: string;
  source: string;
  confidence: number;
  timestamp: number;
}

/**
 * Add a knowledge entry to the database.
 * @param entry - The knowledge entry (topic, insight, source).
 * @param confidence - Confidence score between 0 and 1 (default 0.5).
 */
export function addKnowledge(
  entry: { topic: string; insight: string; source: string },
  confidence = 0.5,
): void {
  const db = getDB();
  db.prepare(
    "INSERT INTO knowledge (topic, insight, source, confidence, timestamp) VALUES (?, ?, ?, ?, ?)",
  ).run(entry.topic, entry.insight, entry.source, confidence, Math.floor(Date.now() / 1000));
}

/**
 * Full-text search across knowledge entries using FTS5.
 * Returns up to `limit` matching rows ordered by relevance.
 */
export function searchKnowledge(query: string, limit = 5): KnowledgeRow[] {
  const terms = ftsTerms(query);
  if (!terms.length) return [];

  const db = getDB();
  const match = terms.map((t) => `"${t}"*`).join(" OR ");
  const rows = db
    .prepare(
      `SELECT k.id, k.topic, k.insight, k.source, k.confidence, k.timestamp
       FROM knowledge_fts fts
       JOIN knowledge k ON k.id = fts.rowid
       WHERE knowledge_fts MATCH ?
       ORDER BY bm25(knowledge_fts), k.confidence DESC, k.timestamp DESC
       LIMIT ?`,
    )
    .all(match, Math.max(limit * 3, limit)) as KnowledgeRow[];

  // В базе бывают записи с одинаковой темой (например, «его зовут Женя»
  // трижды). Для промта важнее разнообразие: берём лучшую на тему.
  const seenTopics = new Set<string>();
  const unique: KnowledgeRow[] = [];
  for (const row of rows) {
    const key = row.topic.trim().toLowerCase();
    if (seenTopics.has(key)) continue;
    seenTopics.add(key);
    unique.push(row);
    if (unique.length >= limit) break;
  }
  return unique;
}

/** Дневные записи: последние N — для контекста, без поиска. */
export function getRecentDailyNotes(limit = 2): KnowledgeRow[] {
  const db = getDB();
  return db
    .prepare(
      `SELECT id, topic, insight, source, confidence, timestamp
       FROM knowledge
       WHERE source = 'study_day'
       ORDER BY timestamp DESC
       LIMIT ?`,
    )
    .all(Math.max(1, limit)) as KnowledgeRow[];
}

/** Сохранить дневную запись, заменив запись за ту же дату (повторный запуск). */
export function saveDailyNote(topic: string, insight: string): void {
  const db = getDB();
  const now = Math.floor(Date.now() / 1000);
  const tx = db.transaction(() => {
    db.prepare("DELETE FROM knowledge WHERE source = 'study_day' AND topic = ?").run(topic);
    db.prepare(
      "INSERT INTO knowledge (topic, insight, source, confidence, timestamp) VALUES (?, ?, 'study_day', 1, ?)",
    ).run(topic, insight, now);
  });
  tx();
}

/** Служебные слова, которые только раздувают OR-запрос. */
const FTS_STOPWORDS = new Set([
  "что", "как", "это", "мне", "тебя", "если", "или", "для", "при", "без", "был", "была", "было",
  "есть", "вот", "ещё", "уже", "только", "про", "всё", "она", "они", "его", "её", "так", "там",
  "тут", "чем", "кто", "где", "когда", "почему", "зачем", "можно", "нужно", "надо", "очень",
  "просто", "себе", "меня", "нас", "вас", "вам", "ваш", "наш", "мой", "твой", "свой", "оно",
]);

/**
 * Из длинной реплики — OR-запрос по содержательным словам.
 *
 * Раньше в MATCH уходила вся фраза, а FTS5 по умолчанию требует все слова
 * сразу: обычное «а помнишь, что мы говорили про сервер?» не находило ничего.
 * Теперь слова идут через OR, с префиксом (`"сервер"*` ловит «сервера»,
 * «сервере»), без стоп-слов и без служебных символов FTS.
 */
function ftsTerms(query: string): string[] {
  const words = query.toLowerCase().match(/[a-zа-яё0-9]{3,}/gi) ?? [];
  const unique = [...new Set(words.filter((w) => !FTS_STOPWORDS.has(w)))];
  return unique.slice(0, 12);
}

/**
 * Retrieve all knowledge entries, ordered by most recent first.
 */
export function getAllKnowledge(): KnowledgeRow[] {
  const db = getDB();
  return db
    .prepare("SELECT id, topic, insight, source, confidence, timestamp FROM knowledge ORDER BY timestamp DESC")
    .all() as KnowledgeRow[];
}

/**
 * Get the total number of knowledge entries.
 */
export function getKnowledgeCount(): number {
  const db = getDB();
  const row = db.prepare("SELECT COUNT(*) as count FROM knowledge").get() as { count: number };
  return row.count;
}
