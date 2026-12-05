/**
 * Жёсткий формат её реплики в мессенджере.
 *
 * Решение владельца 05.12.2026: сообщение — не больше 400 видимых символов,
 * из них одна ремарка по 50 и два абзаца по 175. Это потолок, а не цель:
 * короче можно, длиннее — нет. Ремарка — первая, в начале; в деловом ответе
 * её можно пропустить.
 *
 * Почему проверка в коде, а не только в промте: Gemma игнорировала прежние
 * 500–650 и выдавала 900–1300 символов текста. Живые пять ответов 15:09–15:21
 * дали 917/824/736/783/504 символа тела, у трёх было по три абзаца, у одной —
 * четыре ремарки. Поэтому промт просит, а код проверяет: при превышении один
 * раз переписывает через дешёвую модель, затем детерминированно режет по
 * границам, чтобы в чат не уехала простыня.
 *
 * Правка: агент (DeepSeek V4.1 Flash), 05.12.2026.
 */

export const REPLY_LIMITS = {
  maxRemarks: 1,
  maxRemarkChars: 50,
  maxParagraphs: 2,
  maxParagraphChars: 175,
  maxMessageChars: 400,
} as const;

export type ReplyBlockKind = "remark" | "paragraph";

export interface ReplyBlock {
  kind: ReplyBlockKind;
  text: string;
}

export interface ReplyAnalysis {
  /** Сумма видимых символов блоков — ровно то, что владелец считает как 400. */
  total: number;
  remarks: number;
  paragraphs: number;
  maxRemark: number;
  maxParagraph: number;
  problems: string[];
  over: boolean;
}

/** Служебная строка роутера — не её реплика и в лимит 400 не входит. */
const SERVICE_PREFIX = /^((?:⚠️|✅)[^\n]*)\n\n/;

export function splitServicePrefix(text: string): { prefix: string; body: string } {
  const match = text.match(SERVICE_PREFIX);
  if (!match) return { prefix: "", body: text };
  return { prefix: `${match[1]}\n\n`, body: text.slice(match[0].length) };
}

function flatten(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Длина в видимых символах, а не в UTF-16-единицах. */
function visibleLength(text: string): number {
  return [...flatten(text)].length;
}

function clipVisible(text: string, max: number): string {
  const flat = flatten(text);
  const chars = [...flat];
  if (chars.length <= max) return flat;

  const limit = Math.max(1, max - 1); // место под многоточие
  const cut = chars.slice(0, limit);
  const minBoundary = Math.floor(limit * 0.6);
  let boundary = cut.length - 1;
  for (let i = cut.length - 1; i >= minBoundary; i--) {
    if (/[\s.,!?;:—–-]/.test(cut[i])) {
      boundary = i;
      break;
    }
  }

  const head = cut
    .slice(0, boundary + 1)
    .join("")
    .replace(/[\s.,!?;:—–-]+$/u, "")
    .trimEnd();
  return `${head || cut.join("")}…`;
}

function appendParagraphs(blocks: ReplyBlock[], chunk: string): void {
  for (const part of chunk.split(/\n\s*\n/)) {
    const text = flatten(part);
    if (text) blocks.push({ kind: "paragraph", text });
  }
}

export function splitReplyBlocks(text: string): ReplyBlock[] {
  const blocks: ReplyBlock[] = [];
  const src = text.trim();
  const remark = /\*\([^)]*\)\*/g;
  let last = 0;
  let match: RegExpExecArray | null;

  while ((match = remark.exec(src))) {
    appendParagraphs(blocks, src.slice(last, match.index));
    blocks.push({ kind: "remark", text: flatten(match[0]) });
    last = match.index + match[0].length;
  }
  appendParagraphs(blocks, src.slice(last));
  return blocks;
}

export function analyzeReply(text: string): ReplyAnalysis {
  const { body } = splitServicePrefix(text);
  const blocks = splitReplyBlocks(body);
  const remarks = blocks.filter((b) => b.kind === "remark");
  const paragraphs = blocks.filter((b) => b.kind === "paragraph");
  const remarkLens = remarks.map((b) => visibleLength(b.text));
  const paragraphLens = paragraphs.map((b) => visibleLength(b.text));
  const total = blocks.reduce((sum, b) => sum + visibleLength(b.text), 0);

  const problems: string[] = [];
  if (remarks.length > REPLY_LIMITS.maxRemarks) {
    problems.push(`ремарок ${remarks.length} > ${REPLY_LIMITS.maxRemarks}`);
  }
  if (paragraphs.length > REPLY_LIMITS.maxParagraphs) {
    problems.push(`абзацев ${paragraphs.length} > ${REPLY_LIMITS.maxParagraphs}`);
  }
  const maxRemark = remarkLens.length ? Math.max(...remarkLens) : 0;
  const maxParagraph = paragraphLens.length ? Math.max(...paragraphLens) : 0;
  if (maxRemark > REPLY_LIMITS.maxRemarkChars) {
    problems.push(`ремарка ${maxRemark} > ${REPLY_LIMITS.maxRemarkChars}`);
  }
  if (maxParagraph > REPLY_LIMITS.maxParagraphChars) {
    problems.push(`абзац ${maxParagraph} > ${REPLY_LIMITS.maxParagraphChars}`);
  }
  if (total > REPLY_LIMITS.maxMessageChars) {
    problems.push(`всего ${total} > ${REPLY_LIMITS.maxMessageChars}`);
  }

  return {
    total,
    remarks: remarks.length,
    paragraphs: paragraphs.length,
    maxRemark,
    maxParagraph,
    problems,
    over: problems.length > 0,
  };
}

export function needsReplyFormatting(text: string): boolean {
  return analyzeReply(text).over;
}

function clipRemark(text: string): string {
  // Ремарка целиком: `*(` + текст + `)*` — 4 служебных символа.
  const inner = text.replace(/^\*\(/, "").replace(/\)\*$/, "");
  return `*(${clipVisible(inner, REPLY_LIMITS.maxRemarkChars - 4)})*`;
}

/**
 * Убирает обрыв мысли в конце абзаца.
 *
 * Живой случай 05.12: после включения лимита 400 компрессор стал заканчивать
 * реплику «...если нам…», «...чтобы просто…» — мысль обрывалась, и это читалось
 * как запинка. Здесь последнее многоточие в конце абзаца отрезается вместе с
 * незаконченным хвостом: остаётся последнее законченное предложение. Если его
 * нет — хвост закрывается точкой, но многоточия в конце не остаётся.
 */
function closeThought(text: string): string {
  const stripped = text.replace(/(?:\.{3}|…)+\s*$/u, "").trimEnd();
  if (!stripped) return "";

  const sentenceEnd = Math.max(
    stripped.lastIndexOf("."),
    stripped.lastIndexOf("!"),
    stripped.lastIndexOf("?"),
  );
  if (sentenceEnd >= 20) return stripped.slice(0, sentenceEnd + 1).trimEnd();

  const clause = Math.max(
    stripped.lastIndexOf(","),
    stripped.lastIndexOf(";"),
    stripped.lastIndexOf(":"),
    stripped.lastIndexOf("—"),
  );
  if (clause >= 20) return `${stripped.slice(0, clause).trimEnd()}.`;

  return `${stripped}.`;
}

/** Страховка от обрыва: не даёт реплике закончиться многоточием. */
export function finishReply(text: string): string {
  const { prefix, body } = splitServicePrefix(text);
  if (!body) return text;

  const blocks = splitReplyBlocks(body);
  let changed = false;
  const cleaned: string[] = [];

  for (const block of blocks) {
    if (block.kind === "remark") {
      cleaned.push(block.text);
      continue;
    }
    if (!/(?:\.{3}|…)\s*$/u.test(block.text)) {
      cleaned.push(block.text);
      continue;
    }
    const finished = closeThought(block.text);
    changed = true;
    if (finished) cleaned.push(finished);
  }

  if (!changed) return text;
  const result = cleaned.join("\n\n");
  return prefix ? `${prefix}${result}` : result;
}

function clipParagraph(text: string): string {
  return clipVisible(text, REPLY_LIMITS.maxParagraphChars);
}

/**
 * Приводит ответ к потолку без обращения к модели: лишние блоки отбрасывает,
 * длинные — режет по границе. Используется как страховка, если компрессор
 * вернул текст вне лимита или упал.
 */
export function enforceReplyFormat(text: string): string {
  const { prefix, body } = splitServicePrefix(text);
  if (!needsReplyFormatting(body)) return text;

  const blocks = splitReplyBlocks(body);
  const kept: string[] = [];
  let remarks = 0;
  let paragraphs = 0;

  for (const block of blocks) {
    if (block.kind === "remark") {
      if (remarks >= REPLY_LIMITS.maxRemarks) continue;
      kept.push(clipRemark(block.text));
      remarks++;
    } else {
      if (paragraphs >= REPLY_LIMITS.maxParagraphs) continue;
      kept.push(clipParagraph(block.text));
      paragraphs++;
    }
  }

  const result = finishReply(kept.join("\n\n"));
  return prefix ? `${prefix}${result}` : result;
}
