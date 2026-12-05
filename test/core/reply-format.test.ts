import { describe, it, expect } from "vitest";
import {
  analyzeReply,
  enforceReplyFormat,
  needsReplyFormatting,
  REPLY_LIMITS,
  splitServicePrefix,
} from "../../src/core/reply-format.js";

const remark = (inner: number) => `*(${"а".repeat(inner)})*`;
const paragraph = (len: number) => "а".repeat(len);

describe("жёсткий формат реплики", () => {
  it("пропускает ответ в пределах потолка", () => {
    const text = [
      "*(тихо хмыкает, чуть склонив голову)*",
      "Короткая мысль. Второе предложение.",
      "*(улыбается, отводит взгляд)*",
      "Ещё одна мысль на пару предложений.",
    ].join("\n\n");

    const stats = analyzeReply(text);
    expect(stats.over).toBe(false);
    expect(stats.remarks).toBe(2);
    expect(stats.paragraphs).toBe(2);
    expect(stats.total).toBeLessThanOrEqual(REPLY_LIMITS.maxMessageChars);
    expect(needsReplyFormatting(text)).toBe(false);
  });

  it("видит лишние блоки и превышение длины", () => {
    const text = [
      remark(60),
      paragraph(200),
      remark(60),
      paragraph(200),
      remark(60),
      paragraph(200),
    ].join("\n\n");

    const stats = analyzeReply(text);
    expect(stats.over).toBe(true);
    expect(stats.remarks).toBe(3);
    expect(stats.paragraphs).toBe(3);
    expect(stats.problems.join(" ")).toContain("ремарок 3");
    expect(stats.problems.join(" ")).toContain("абзацев 3");
    expect(stats.problems.join(" ")).toContain("ремарка");
    expect(stats.problems.join(" ")).toContain("абзац");
    expect(stats.problems.join(" ")).toContain("всего");
  });

  it("обрезает лишнее, сохраняя порядок и потолки", () => {
    const text = [
      remark(60),
      paragraph(200),
      remark(60),
      paragraph(200),
      remark(60),
      paragraph(200),
    ].join("\n\n");

    const out = enforceReplyFormat(text);
    const stats = analyzeReply(out);
    expect(stats.over).toBe(false);
    expect(stats.remarks).toBe(REPLY_LIMITS.maxRemarks);
    expect(stats.paragraphs).toBe(REPLY_LIMITS.maxParagraphs);
    expect(stats.maxRemark).toBeLessThanOrEqual(REPLY_LIMITS.maxRemarkChars);
    expect(stats.maxParagraph).toBeLessThanOrEqual(REPLY_LIMITS.maxParagraphChars);
    expect(stats.total).toBeLessThanOrEqual(REPLY_LIMITS.maxMessageChars);
    expect(out.startsWith(remark(60).slice(0, 2))).toBe(true);
  });

  it("служебная строка роутера не входит в лимит и не теряется", () => {
    const text = `⚠️ Основная модель не отвечает — временно работаю на запасной.\n\n${remark(60)}\n\n${paragraph(200)}`;
    const split = splitServicePrefix(text);
    expect(split.prefix).toContain("⚠️");
    expect(split.body.startsWith("*(")).toBe(true);

    const out = enforceReplyFormat(text);
    expect(out.startsWith("⚠️")).toBe(true);
    const stats = analyzeReply(out);
    expect(stats.over).toBe(false);
  });
});
