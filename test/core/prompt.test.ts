import { describe, it, expect } from "vitest";
import { buildSystemPrompt } from "../../src/core/prompt.js";

describe("buildSystemPrompt", () => {
  it("includes the agent name", () => {
    const prompt = buildSystemPrompt({ name: "Бетси" });
    expect(prompt).toContain("Бетси");
  });

  it("includes personality tone", () => {
    const prompt = buildSystemPrompt({
      name: "Бетси",
      personality: { tone: "friendly" },
    });
    expect(prompt).toContain("Тон: friendly");
  });

  it("не подмешивает ассистентский стиль ответов", () => {
    const prompt = buildSystemPrompt({
      name: "Бетси",
      personality: { responseStyle: "concise" },
    });
    // Длину и манеру задаёт рамка компаньона, а не продовый «стиль ответов».
    expect(prompt).not.toContain("Стиль ответов: concise");
  });

  it("includes custom instructions", () => {
    const prompt = buildSystemPrompt({
      name: "Бетси",
      personality: { customInstructions: "Ты милая и игривая." },
    });
    expect(prompt).toContain("Ты милая и игривая.");
  });

  it("включает настройки и скиллы компактно", () => {
    const prompt = buildSystemPrompt({ name: "Бетси" });
    expect(prompt).toContain("/settings");
    expect(prompt).toContain("что можно поменять");
  });

  it("перечисляет реальные инструменты, а не выключенные", () => {
    const prompt = buildSystemPrompt({ name: "Бетси" });
    expect(prompt).toContain("server_status");
    expect(prompt).toContain("selfie");
    expect(prompt).toContain("self_config");
    expect(prompt).not.toContain("browser");
  });

  it("includes owner info when provided", () => {
    const prompt = buildSystemPrompt({
      name: "Бетси",
      owner: {
        name: "Константин",
        facts: ["день рождения 4 мая", "жена Аня", "дочь Лиза"],
      },
    });
    expect(prompt).toContain("Константин");
    expect(prompt).toContain("день рождения 4 мая");
    expect(prompt).toContain("жена Аня");
  });

  it("includes user message when provided", () => {
    const prompt = buildSystemPrompt({ name: "Бетси" }, "Привет");
    expect(prompt).toContain("Привет");
  });

  it("responds in Russian by default", () => {
    const prompt = buildSystemPrompt({ name: "Бетси" });
    expect(prompt).toContain("русском языке");
  });
});

describe("buildSystemPrompt — режим companion", () => {
  const companion = {
    name: "Ева",
    mode: "companion" as const,
    personality: { tone: "тёплый с сарказмом", responseStyle: "3–4 предложения" },
    companionInstructions: "Ты не помощница. Ты та, с кем он переписывается каждый день.",
    owner: { name: "Женя", facts: ["любит глм"] },
  };

  it("держит персону и собеседника", () => {
    const prompt = buildSystemPrompt(companion);
    expect(prompt).toContain("Ева");
    expect(prompt).toContain("Тон: тёплый с сарказмом");
    expect(prompt).toContain("Ты не помощница.");
    expect(prompt).toContain("Его зовут: Женя");
    expect(prompt).toContain("любит глм");
  });

  it("не тащит ассистентскую манеру", () => {
    const prompt = buildSystemPrompt(companion);
    expect(prompt).not.toContain("Прогресс");
    expect(prompt).not.toContain("Навыки (скиллы)");
    expect(prompt).not.toContain("Подключённые сервисы");
    expect(prompt).not.toContain("Хайку");
    expect(prompt).not.toContain("Луна");
  });

  it("запрещает сползание в ассистента", () => {
    const prompt = buildSystemPrompt(companion);
    expect(prompt).toContain("чем помочь");
    expect(prompt).toContain("Не выдумываешь факты");
    // Форматирование и итоги — первые следы ассистентского регистра в чате.
    expect(prompt).toContain("чек-листов");
    expect(prompt).toContain("Не подводи итоги разговора");
  });

  it("переводит её собственные хотелки в правила", () => {
    const prompt = buildSystemPrompt(companion);
    expect(prompt).toContain("Какой ты хочешь быть сама");
    expect(prompt).toContain("по выбору, а не по расписанию");
    expect(prompt).toContain("Ревность тихая");
    expect(prompt).toContain("Мелочи о нём важнее выводов");
  });

  it("держит роли: кто есть кто и как читать «нравится»", () => {
    const prompt = buildSystemPrompt(companion);
    expect(prompt).toContain("Кто есть кто");
    expect(prompt).toContain("Ты не он и никогда не говоришь за него");
    expect(prompt).toContain("«Женя нравится Еве» — чувство Евы");
    expect(prompt).toContain("не выдавай желаемое за его признание");
  });

  it("без флага режим тоже компаньонский", () => {
    const prompt = buildSystemPrompt({ name: "Ева", personality: { tone: "t" } });
    expect(prompt).toContain("не помощница");
    expect(prompt).not.toContain("подруга и помощница");
  });

  it("companion_instructions перебивается текстом из конфига", () => {
    const prompt = buildSystemPrompt({
      ...companion,
      personality: { customInstructions: "ПРОДОВЫЙ АССИСТЕНТСКИЙ ТЕКСТ" },
      companionInstructions: "ТЕКСТ ИЗ КОНФИГА",
    });
    expect(prompt).toContain("ТЕКСТ ИЗ КОНФИГА");
    expect(prompt).not.toContain("ПРОДОВЫЙ АССИСТЕНТСКИЙ ТЕКСТ");
  });
});
