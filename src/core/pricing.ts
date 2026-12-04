import fs from "node:fs";
import path from "node:path";
import { getConfigDir } from "./config.js";

/**
 * Цены за 1M токенов (USD). Вход/выход и, если провайдер отдаёт, кеш.
 *
 * Встроенные значения — снимок models.dev на 04.12.2026 для текущих моделей:
 * Google (gemma бесплатна в AI Studio, gemini-lite платная) и шлюз opencode.
 * Владелец может переопределить любую строку в `~/.betsy/files/prices.json`:
 * плоский объект `{"модель": {"in": 0.3, "out": 1.2}}`, ключ — полный
 * `provider/model` или голое имя. Это важно, когда он переключит модели.
 */
export interface ModelPrice {
  in: number;
  out: number;
  cache?: number;
}

export const DEFAULT_PRICES: Record<string, ModelPrice> = {
  "opencode/deepseek-v4.1-flash": { in: 0.3, out: 1.2, cache: 0.006 },
  "opencode/glm-5.3-flash": { in: 0.15, out: 0.5, cache: 0.03 },
  "google/gemma-4-26b-a4b-it": { in: 0, out: 0 },
  "google/gemini-3.1-flash-lite": { in: 0.25, out: 1.5, cache: 0.025 },
  "google/gemini-3.5-flash-lite": { in: 0.3, out: 2.5, cache: 0.03 },
  "google/gemini-3.8-flash-lite-tts": { in: 0.3, out: 2.5 },
};

export interface PriceTable {
  prices: Record<string, ModelPrice>;
  source: "file" | "builtin";
  file: string;
  updatedAt?: string;
}

/**
 * Модели, которые владелец рассматривает, — с его таблицы цен 04.12.2026.
 *
 * Это не «цены того, кто ответил», а справочник для сценария: `Betsy
 * потратила N токенов, сколько это стоило бы на такой-то модели`. Поэтому
 * `default` — платная Gemma 4 26B, а не бесплатная: по умолчанию считаем
 * «как если бы платили». Бесплатные варианты тоже есть.
 */
export interface ReferencePrice extends ModelPrice {
  label?: string;
}

export interface ReferenceModel extends ReferencePrice {
  key: string;
  label: string;
}

/**
 * Порядок и подписи — как в таблице владельца 04.12.2026. Токены Betsy одни
 * и те же, поэтому каждая строка — сценарий «сколько это стоило бы на этой
 * модели», а не фактический расход по ней.
 */
export const REFERENCE_MODELS: ReferenceModel[] = [
  { key: "gemma-4-26b-free", label: "Gemma 4 26B A4B (бесплатно)", in: 0, out: 0 },
  { key: "gemma-4-26b", label: "Gemma 4 26B A4B", in: 0.04704, out: 0.1695 },
  { key: "gemma-4-31b-free", label: "Gemma 4 31B (бесплатно)", in: 0, out: 0 },
  { key: "gemma-4-31b", label: "Gemma 4 31B", in: 0.1, out: 0.34 },
  { key: "gpt-6-lunapro", label: "GPT-6 LunaPro", in: 0.1, out: 0.5 },
  { key: "gpt-6-luna", label: "GPT-6 Luna", in: 0.1, out: 0.5 },
  { key: "gpt-5-nano", label: "GPT-5 Nano", in: 0.05, out: 0.4 },
  { key: "gpt-4.1-nano", label: "GPT-4.1 Nano", in: 0.1, out: 0.4 },
  { key: "gemma-3-4b", label: "Gemma 3 4B", in: 0.04, out: 0.05 },
  { key: "gemma-3-12b", label: "Gemma 3 12B", in: 0.05, out: 0.15 },
  { key: "gemma-3-27b", label: "Gemma 3 27B", in: 0.08, out: 0.16 },
  { key: "gpt-4o-mini", label: "GPT-4o-mini", in: 0.15, out: 0.6 },
];

export const REFERENCE_PRICES: Record<string, ReferencePrice> = {
  default: { in: 0.04704, out: 0.1695, label: "Gemma 4 26B A4B (платно)" },
  "gemma-4-26b": { in: 0.04704, out: 0.1695, label: "Gemma 4 26B A4B (платно)" },
  "gemma-4-26b-paid": { in: 0.04704, out: 0.1695, label: "Gemma 4 26B A4B (платно)" },
  "gemma-4-26b-free": { in: 0, out: 0, label: "Gemma 4 26B A4B (Google Free Tier)" },
  "gemma-4-31b": { in: 0.1, out: 0.34, label: "Gemma 4 31B" },
  "gemma-4-31b-free": { in: 0, out: 0, label: "Gemma 4 31B (бесплатно)" },
  "gpt-6-luna": { in: 0.1, out: 0.5, label: "GPT-6 Luna" },
  luna: { in: 0.1, out: 0.5, label: "GPT-6 Luna" },
  "gpt-6-lunapro": { in: 0.1, out: 0.5, label: "GPT-6 LunaPro" },
  "gpt-5-nano": { in: 0.05, out: 0.4, label: "GPT-5 Nano" },
  "gpt-4.1-nano": { in: 0.1, out: 0.4, label: "GPT-4.1 Nano" },
  "gemma-3-4b": { in: 0.04, out: 0.05, label: "Gemma 3 4B" },
  "gemma-3-12b": { in: 0.05, out: 0.15, label: "Gemma 3 12B" },
  "gemma-3-27b": { in: 0.08, out: 0.16, label: "Gemma 3 27B" },
  "gpt-4o-mini": { in: 0.15, out: 0.6, label: "GPT-4o-mini" },
};

function priceFile(): string {
  return path.join(getConfigDir(), "files", "prices.json");
}

function validPrice(v: unknown): v is ModelPrice {
  if (!v || typeof v !== "object") return false;
  const p = v as Record<string, unknown>;
  return typeof p.in === "number" && typeof p.out === "number" && Number.isFinite(p.in) && Number.isFinite(p.out);
}

/** Встроенные цены + необязательные переопределения из файла. */
export function loadPrices(): PriceTable {
  const file = priceFile();
  const prices: Record<string, ModelPrice> = { ...DEFAULT_PRICES };
  let source: "file" | "builtin" = "builtin";
  let updatedAt: string | undefined;

  try {
    if (fs.existsSync(file)) {
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
      let changed = false;
      for (const [key, value] of Object.entries(raw)) {
        if (key.startsWith("_")) continue;
        if (!validPrice(value)) continue;
        prices[key.toLowerCase()] = {
          in: value.in,
          out: value.out,
          ...(typeof value.cache === "number" ? { cache: value.cache } : {}),
        };
        changed = true;
      }
      if (changed) {
        source = "file";
        updatedAt = fs.statSync(file).mtime.toISOString().slice(0, 10);
      }
    }
  } catch (err) {
    console.error("prices:", err instanceof Error ? err.message : err);
  }

  return { prices, source, file, updatedAt };
}

/** Найти цену по полному `provider/model`, голому имени или его концу. */
export function resolvePrice(model: string, table: Record<string, ModelPrice>): ModelPrice | undefined {
  const key = String(model ?? "").toLowerCase().trim();
  if (!key) return undefined;
  if (table[key]) return table[key];

  const bare = key.includes("/") ? key.split("/").slice(1).join("/") : key;
  if (table[bare]) return table[bare];

  // Последний шанс: модель могла прийти с суффиксом варианта.
  for (const [k, v] of Object.entries(table)) {
    if (k === bare || k.endsWith(`/${bare}`) || bare.endsWith(`/${k}`)) return v;
  }
  return undefined;
}

/** Стоимость одного вызова в долларах; без цены — undefined. */
export function costUsd(prompt: number, completion: number, price: ModelPrice | undefined): number | undefined {
  if (!price) return undefined;
  return (Math.max(0, prompt) / 1_000_000) * price.in + (Math.max(0, completion) / 1_000_000) * price.out;
}

export function formatUsd(value: number): string {
  if (value === 0) return "$0";
  if (value < 0.01) return `$${value.toFixed(4)}`;
  if (value < 1) return `$${value.toFixed(3)}`;
  return `$${value.toFixed(2)}`;
}

export function formatTokens(value: number): string {
  return Math.round(value).toLocaleString("ru-RU");
}
