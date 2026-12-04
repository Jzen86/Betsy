import { execFile } from "node:child_process"
import type { Tool, ToolParam, ToolResult } from "./types.js"

/**
 * Проверка сервера — без свободного shell.
 *
 * Почему именно так. Свободная строка команды означает, что выполнить можно
 * что угодно, а единственной защитой остаётся чёрный список — и он обходится
 * одной конструкцией (`sh -c`, `find -delete`, `| xargs rm`, `curl -T`).
 * Поэтому здесь команда не приходит от модели вообще: набор собран в коде,
 * каждая строка — фиксированные argv, которые уходят в `execFile` без shell.
 * Сделать что-то, чего нет в списке, этим инструментом нельзя, поэтому ему
 * не нужно подтверждение: он ничего не меняет.
 *
 * Цена решения: новый пункт проверки — это правка этого файла и перезапуск,
 * а не новая строка в конфиге. Это осознанно: конфиг правит и модель
 * (`self_config`), а список команд, которые она умеет запускать, — нет.
 *
 * 04.12.2026 — переезд. Набор переписан под `yun-fi`: старого дома больше нет,
 * `telemt`/`nginx`/`qwenbot`-на-старом тут не живут, а проверка несуществующего
 * сервиса выглядит как авария и уводит её в ложный разбор. Список — только то,
 * что реально работает на этой машине. Вывод сжат под потолок движка
 * (1500 символов): раньше инструмент отдавал до 9000, движок резал до 1520,
 * и она пять раз подряд спрашивала одно и то же, не видя середины отчёта.
 */

interface Check {
  title: string
  file: string
  args: string[]
  /** Как превратить сырой вывод в короткую строку отчёта. */
  format?: (out: string) => string
}

/** Службы этой машины. Имена юнитов — фиксированные, без `*.service`. */
const SERVICES = ["caddy", "tproxy-server", "mtproxy", "betsy", "eva", "qwenbot", "ssh", "cron"]

const serviceChecks: Check[] = SERVICES.map((unit) => ({
  title: `Служба ${unit}`,
  file: "systemctl",
  args: ["is-active", unit],
  // systemctl is-active печатает только состояние — имя добавляем сами.
  format: (out) => `${unit}: ${out.trim() || "(пусто)"}`,
}))

/** Порты: из `ss -ltn` берём только номера, без адресов и процессов. */
function formatPorts(out: string): string {
  const ports = new Set<string>()
  for (const line of out.split("\n")) {
    const m = line.match(/:(\d+)\s/)
    if (m) ports.add(m[1])
  }
  return [...ports].sort((a, b) => Number(a) - Number(b)).join(", ")
}

/** Обновления: считаем пакеты и показываем первые пять имён. */
function formatUpdates(out: string): string {
  const names = out
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("Listing") && !line.startsWith("WARNING") && line.includes("/"))
    .map((line) => line.split("/")[0])
  if (names.length === 0) return "нет"
  const head = names.slice(0, 5).join(", ")
  return `${names.length}: ${head}${names.length > 5 ? ", …" : ""}`
}

/** Память: одна строка вместо трёх. */
function formatMemory(out: string): string {
  const line = out.split("\n").find((l) => l.trim().startsWith("Mem:"))
  if (!line) return out.trim()
  const parts = line.trim().split(/\s+/)
  const total = Number(parts[1])
  const used = Number(parts[2])
  const available = Number(parts[6])
  if (!Number.isFinite(total) || !Number.isFinite(used)) return line.trim()
  return `занято ${used} из ${total} МБ, доступно ${Number.isFinite(available) ? available : "?"} МБ`
}

const CHECKS: Check[] = [
  ...serviceChecks,
  { title: "Упавшие юниты", file: "systemctl", args: ["--failed", "--no-pager", "--no-legend"] },
  {
    title: "Диск",
    file: "df",
    args: ["-h", "/"],
    format: (out) => out.trim().split("\n").slice(-1)[0] ?? out.trim(),
  },
  { title: "Память", file: "free", args: ["-m"], format: formatMemory },
  { title: "Аптайм", file: "uptime", args: [] },
  { title: "Слушающие порты", file: "ss", args: ["-ltn"], format: formatPorts },
  {
    title: "Ошибки caddy за сутки",
    file: "journalctl",
    args: ["-u", "caddy", "-p", "warning", "--since", "1 day ago", "--no-pager", "-n", "5"],
  },
  { title: "Обновления", file: "apt", args: ["list", "--upgradable"], format: formatUpdates },
]

const PER_COMMAND_TIMEOUT_MS = 10_000
const MAX_SECTION_CHARS = 400
/** Держим итог под потолком движка (1500), чтобы отчёт не резался посередине. */
const MAX_TOTAL_CHARS = 1_400

export interface CommandOutcome {
  out: string
  code: number
}

/** Запуск одной команды без shell. Вынесено, чтобы тест мог подменить запуск. */
export type CommandRunner = (file: string, args: string[]) => Promise<CommandOutcome>

const execFileRunner: CommandRunner = (file, args) =>
  new Promise((resolve) => {
    execFile(
      file,
      args,
      { timeout: PER_COMMAND_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        const raw = String(stdout ?? "")
        const errText = String(stderr ?? "")
        const out = errText ? (raw ? `${raw}\n${errText}` : errText) : raw
        const code =
          err && typeof (err as { code?: unknown }).code === "number"
            ? ((err as { code: number }).code as number)
            : err
              ? 1
              : 0
        resolve({ out, code })
      },
    )
  })

function clip(text: string, limit: number): string {
  const trimmed = text.trim()
  if (trimmed.length <= limit) return trimmed
  return `${trimmed.slice(0, limit)}\n… (обрезано, всего ${trimmed.length} символов)`
}

export class ServerStatusTool implements Tool {
  name = "server_status"
  description =
    "Проверить этот сервер: службы (caddy, tproxy-server, mtproxy, betsy, eva, qwenbot, ssh, cron), " +
    "упавшие юниты, диск, память, нагрузку, слушающие порты, ошибки caddy за сутки и доступные обновления. " +
    "Ничего не меняет и параметров не принимает — набор проверок фиксирован. " +
    "Используй, когда нужно понять, что с машиной, на которой ты живёшь."
  parameters: ToolParam[] = []

  constructor(private readonly runner: CommandRunner = execFileRunner) {}

  /** Аргументы не читаются вообще: инструмент не даёт модели влиять на команды. */
  async execute(): Promise<ToolResult> {
    const sections: string[] = []

    for (const check of CHECKS) {
      const { out, code } = await this.runner(check.file, check.args)
      const formatted = check.format ? check.format(out) : out.trim()
      const body = clip(formatted, MAX_SECTION_CHARS)
      const mark = code === 0 ? "" : ` (exit ${code})`
      sections.push(`### ${check.title}${mark}\n${body || "(пусто)"}`)
    }

    return { success: true, output: clip(sections.join("\n"), MAX_TOTAL_CHARS) }
  }
}

export const serverStatusTool = new ServerStatusTool()

/** Только для тестов: список команд, которые инструмент вправе запускать. */
export const SERVER_STATUS_COMMANDS = CHECKS.map((c) => `${c.file} ${c.args.join(" ")}`.trim())
