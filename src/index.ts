import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { createServer } from "./server.js";
import { isConfigured, loadConfig, saveConfig, getAgentName, getPersonality, getPersonalitySliders, getLLMApiKey } from "./core/config.js";
import { TelegramChannel } from "./channels/telegram/index.js";
import { LLMRouter } from "./core/llm/router.js";
import { Engine } from "./core/engine.js";
import { ToolRegistry } from "./core/tools/registry.js";
import { ShellTool } from "./core/tools/shell.js";
import { FilesTool } from "./core/tools/files.js";
import { HttpTool } from "./core/tools/http.js";
import { BrowserTool } from "./core/tools/browser.js";
import { WebTool } from "./core/tools/web.js";
import { WebSearchTool } from "./core/tools/web-search.js";
import { memoryTool } from "./core/tools/memory.js";
import { selfConfigTool } from "./core/tools/self-config.js";
import { SchedulerService } from "./core/tools/scheduler.js";
import { SchedulerStore } from "./core/tools/scheduler-store.js";
import { getDB } from "./core/memory/db.js";
import { recordUsage } from "./core/memory/usage.js";
import { runStudy } from "./core/memory/study-runner.js";
import type { LLMClient } from "./core/llm/types.js";
import type { Channel } from "./channels/types.js";
import { sshTool } from "./core/tools/ssh.js";
import { npmInstallTool } from "./core/tools/npm-install.js";
import { ServerStatusTool } from "./core/tools/server-status.js";
import { CostReportTool } from "./core/tools/cost-report.js";
import { RecallTool } from "./core/tools/recall.js";
import { RestartServiceTool } from "./core/tools/restart-service.js";
import { SelfieTool } from "./core/tools/selfie.js";
import { VoiceTool } from "./core/tools/voice.js";
import { ImageGenTool } from "./core/tools/image-gen.js";
import { ComfyClient } from "./core/comfy.js";
import { SkillSearchTool } from "./core/tools/skill-search.js";
import { SkillInstallTool } from "./core/tools/skill-install.js";
import { SendFileTool } from "./core/tools/send-file.js";
import { ConnectServiceTool } from "./core/tools/connect-service.js";
import { pickEntry } from "./mode.js";

function getAddress(): string {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === "IPv4" && !net.internal) return net.address;
    }
  }
  return "localhost";
}

async function main() {
  if (pickEntry(process.env) === 'multi') {
    const { startMultiServer } = await import('./multi/server.js');
    await startMultiServer();
    return;
  }

  const port = 3777;
  const address = getAddress();

  const config = isConfigured() ? loadConfig() : null;
  const name = config ? getAgentName(config) : "Betsy";

  console.log(`🦀 ${name} запускается...`);
  console.log(`🌐 Открой в браузере: http://${address}:${port}`);

  if (!config) {
    console.log("📋 Конфиг не найден — открой визард в браузере");
    const { server, wss } = createServer({ port });
    setupShutdown(server, wss);
    return;
  }

  console.log(`✅ Конфиг загружен: ${name}`);

  // Рамка одна — компаньон (ассистент удалён 04.12.2026). Строка в бут-логе
  // остаётся, чтобы в журнале было видно, что собралось.
  console.log(`🎭 Рамка промта: companion`);

  // Setup LLM
  const apiKey = getLLMApiKey(config);
  let llm: LLMRouter | null = null;

  if (apiKey) {
    const llmConfig = config.llm as any;
    if (llmConfig.fast) {
      llm = new LLMRouter({
        provider: llmConfig.fast.provider,
        api_key: llmConfig.fast.api_key,
        fast_model: llmConfig.fast.model,
        strong_model: llmConfig.strong?.model ?? llmConfig.fast.model,
        fallback_models: llmConfig.fallback_models,
        providers: (config as any).providers,
        onUsage: recordUsage,
      });
    } else {
      llm = new LLMRouter({
        provider: llmConfig.provider,
        api_key: llmConfig.api_key,
        fast_model: llmConfig.fast_model,
        strong_model: llmConfig.strong_model,
        fallback_models: llmConfig.fallback_models,
        providers: (config as any).providers,
        onUsage: recordUsage,
      });
    }
    console.log("✅ LLM подключён");
  }

  // Register tools
  const tools = new ToolRegistry();
  const schedulerDb = getDB();
  const schedulerStore = new SchedulerStore(schedulerDb);
  schedulerStore.init();
  const scheduler = new SchedulerService(schedulerStore);
  // Which hands she has. The flags in `security.tools` were decorative until now: the
  // tools were registered unconditionally and the config was never read. Default is off
  // for the three that can change the machine (shell, ssh, npm) — a companion that talks,
  // draws and remembers does not need root — and the owner can turn any of them back on
  // in the config.
  const toolFlags = (config.security?.tools ?? {}) as Record<string, boolean | undefined>;
  if (toolFlags.shell === true) tools.register(new ShellTool());
  tools.register(new SendFileTool());
  tools.register(new FilesTool());
  const passwordHash = config.security?.password_hash ?? "default-key-change-me";
  tools.register(new HttpTool({ encryptionKey: passwordHash }));
  if (toolFlags.browser !== false) tools.register(new BrowserTool());
  tools.register(memoryTool);
  tools.register(selfConfigTool);
  tools.register(scheduler.tool);
  if (toolFlags.ssh === true) tools.register(sshTool);
  if (toolFlags.npm_install === true) tools.register(npmInstallTool);
  // Осмотр сервера — без свободного shell: набор команд фиксирован в коде, поэтому
  // подтверждение не нужно. Перезапуск — отдельный инструмент, только для двух
  // сервисов и только по флагу: это действие, а не наблюдение.
  tools.register(new ServerStatusTool());
  tools.register(new CostReportTool());
  // Память по истории: ищет по словам, отдаёт сообщения целиком, роль — его/её.
  tools.register(new RecallTool());
  if (toolFlags.restart === true) tools.register(new RestartServiceTool());
  // channels map is populated later — closure captures the reference
  const channels = new Map<string, Channel>();
  tools.register(new ConnectServiceTool({
    encryptionKey: passwordHash,
    onConnected: async (userId, service, scopes) => {
      // Send confirmation message to user via their channel
      for (const channel of channels.values()) {
        try {
          const scopeLabels = scopes.map(s => service.scopes[s] ?? s).join(", ");
          await channel.send(userId, {
            text: `✅ ${service.name} подключён! Доступны: ${scopeLabels}. Проверяю подключение...`,
          });
          // Ask engine to verify the connection
          if (engine) {
            const result = await engine.process({
              channelName: channel.name,
              userId,
              text: `Сервис ${service.name} только что подключился (${scopeLabels}). Сделай один тестовый запрос к API чтобы проверить что всё работает, и коротко расскажи результат.`,
              timestamp: Date.now(),
              metadata: { serviceConnected: true },
            });
            await channel.send(userId, result);
          }
        } catch (err) {
          console.error(`❌ onConnected notification error:`, err);
        }
      }
    },
  }));
  // Selfie tool — uses fal.ai key from selfies config, falls back to video config
  const selfiesConfig = config.selfies as Record<string, string> | undefined;
  const videoConfig = config.video as Record<string, string> | undefined;
  // The chat key is not the image key any more: chat runs on OpenCode Go, and handing
  // that token to OpenRouter would send every selfie request to a host that never heard
  // of it. Images and voice keep their own accounts.
  const openrouterKey = (config as any).providers?.openrouter?.api_key as string | undefined;
  const comfyUrl = (config as any).comfy?.url as string | undefined;
  // Owner's call (19.11): images are drawn on his GPU only. The cloud path stays
  // in the code — reopen it by flipping this key back, not by editing tools.
  const comfyLocalOnly = (config as any).comfy?.local_only !== false;
  const comfyClient = comfyUrl ? new ComfyClient({ baseUrl: comfyUrl }) : undefined;
  if (comfyClient) console.log(`🖼 ComfyUI: ${comfyUrl}${comfyLocalOnly ? " (только локально)" : ""}`);
  if (comfyLocalOnly && !comfyClient) {
    console.log("⚠️ comfy.local_only включён, а comfy.url не задан — картинок не будет вовсе");
  }
  const selfieTool = new SelfieTool({
    falApiKey: selfiesConfig?.fal_api_key ?? videoConfig?.fal_api_key ?? "",
    referencePhotoUrl: selfiesConfig?.reference_photo_url,
    provider: (selfiesConfig?.provider as "fal" | "openrouter" | undefined) ?? "fal",
    openrouterApiKey: selfiesConfig?.openrouter_api_key ?? openrouterKey ?? "",
    openrouterModel: selfiesConfig?.openrouter_model,
    comfy: comfyClient,
    localOnly: comfyLocalOnly,
  });
  tools.register(selfieTool);
  // Voice tool — lets Betsy send voice messages on her own initiative
  tools.register(new VoiceTool({
    voiceConfig: (config.voice as Record<string, unknown>) ?? {},
    falApiKey: (selfiesConfig?.fal_api_key ?? videoConfig?.fal_api_key ?? "") || undefined,
  }));
  // Image generation tool — uses OpenRouter API key
  const llmApiKey = getLLMApiKey(config);
  if (llmApiKey || comfyClient) {
    tools.register(new ImageGenTool({
      // A key is only needed when the cloud path can actually be taken; passing the
      // chat key here made every local failure look like an OpenRouter auth error.
      apiKey: comfyLocalOnly ? "" : (openrouterKey ?? llmApiKey ?? ""),
      comfy: comfyClient,
      localOnly: comfyLocalOnly,
    }));
  }
  // SkillsMP tools — search and install agent skills
  const skillsmpKey = (config as any).skillsmp?.api_key as string | undefined;
  if (skillsmpKey) {
    tools.register(new SkillSearchTool({ apiKey: skillsmpKey }));
    tools.register(new SkillInstallTool({ apiKey: llmApiKey ?? undefined }));
  }
  // Поиск в сети по запросу. Ключ Brave — в конфиге, не в коде: до 28.11 она
  // «искала», дёргая поисковик через http, и с сервера ловила капчу.
  const braveKey = (config as any).brave?.api_key as string | undefined;
  if (braveKey) {
    tools.register(new WebSearchTool({ apiKey: braveKey }));
  }
  // Web tool — conditional on google config
  const googleConfig = (config as any).google as { api_key: string; cx: string } | undefined;
  if (googleConfig?.api_key && googleConfig?.cx) {
    tools.register(new WebTool({ apiKey: googleConfig.api_key, cx: googleConfig.cx }));
  }
  console.log(`🔧 Зарегистрировано инструментов: ${tools.list().length}`);

  // Setup Engine with personality and tools
  const personality = getPersonality(config);
  const engine = llm ? new Engine({
    llm,
    config: {
      name,
      gender: config.agent?.gender ?? "female",
      mode: "companion",
      companionInstructions: config.agent?.companion_instructions,
      personality: {
        tone: personality.tone,
        responseStyle: personality.style,
        customInstructions: personality.customInstructions,
      },
      personalitySliders: getPersonalitySliders(config),
      owner: config.owner,
    },
    tools,
    contextBudget: config.memory?.context_budget ?? 40000,
    encryptionKey: passwordHash,
  }) : null;

  // Start HTTP server
  const { server, wss } = createServer({ port, engine: engine ?? undefined });

  // Start Telegram channel
  let telegram: TelegramChannel | null = null;
  if (config.telegram?.token) {
    try {
      telegram = new TelegramChannel();
      telegram.onOwnerClaimed = (chatId) => {
        config.telegram!.owner_id = chatId;
        saveConfig(config);
        console.log(`🔒 Owner ID ${chatId} сохранён в конфиг`);
      };
      telegram.onSetReferencePhoto = (photoPath) => {
        selfieTool.setReferencePhoto(photoPath);
        console.log(`📸 Референсное фото обновлено: ${photoPath.slice(0, 60)}`);
      };
      telegram.onMessage(async (msg, onProgress) => {
        if (engine) {
          scheduler.setMessageContext(
            msg.channelName,
            msg.userId,
            engine.getHistory(msg.userId) ?? [],
          );
          return engine.process(msg, onProgress);
        }
        return { text: "LLM не настроен. Открой дашборд для настройки." };
      });
      // Voice delivery options (Gemini TTS etc.) — must be set before start()
      telegram.streaming = config.telegram.streaming ?? true;
      telegram.voiceOptions = {
        voiceConfig: (config.voice as Record<string, unknown>) ?? {},
        falApiKey: (selfiesConfig?.fal_api_key ?? videoConfig?.fal_api_key ?? "") || undefined,
        avatarPath: path.join(os.homedir(), ".betsy", "reference.jpg"),
      };
      await telegram.start({
        token: config.telegram.token,
        owner_chat_id: config.telegram.owner_id?.toString() ?? "",
      });
      // Load saved reference photo if exists and no URL in config
      const savedRef = path.join(os.homedir(), ".betsy", "reference.jpg");
      if (!selfieTool.config.referencePhotoUrl && fs.existsSync(savedRef)) {
        selfieTool.setReferencePhoto(savedRef);
        console.log("📸 Референсное фото загружено из ~/.betsy/reference.jpg");
      }
      console.log("✅ Telegram бот запущен");
    } catch (err) {
      console.error("❌ Telegram ошибка:", err instanceof Error ? err.message : err);
    }
  }

  if (telegram) {
    channels.set("telegram", telegram);
  }

  // --- Background study sessions (self-learning) -----------------------------
  // Учебная сессия — раз в сутки в 00:00 UTC (04:00 Europe/Saratov).
  // Не setInterval: после рестарта он сдвигал бы время на сутки вперёд.
  // Здесь всегда считается ближайшая полночь UTC, поэтому расписание
  // переживает перезапуск и не зависит от времени старта процесса.
  if (llm && config.telegram?.owner_id) {
    const ownerId = String(config.telegram.owner_id);
    const studyIntervalMs = 24 * 60 * 60_000;
    const studyModel = config.memory?.study_model;
    const studyModels = [studyModel, ...(config.memory?.study_fallbacks ?? [])].filter(
      (m): m is string => Boolean(m),
    );
    const studyClients: LLMClient[] = [];
    for (const ref of studyModels) {
      try {
        studyClients.push(llm.forModel(ref));
      } catch (err) {
        console.error(
          `❌ study: модель "${ref}" не собралась:`,
          err instanceof Error ? err.message : err,
        );
      }
    }
    studyClients.push(llm.fast());

    const learningEnabled = config.memory?.learning_enabled ?? true;

    const runOneStudy = async () => {
      // Don't burn free fallback quota on junk insights when the balance is out.
      if (!learningEnabled || llm.mode === "degraded") return;
      try {
        const result = await runStudy({
          clients: studyClients,
          agentName: name,
          ownerName: config.owner?.name,
          userId: ownerId,
          learning: {
            learningEnabled,
            studyIntervalMs,
            specialties: [],
          },
          maxKnowledge: config.memory?.max_knowledge ?? 200,
        });
        if (result.error) {
          console.error("❌ study:", result.error);
          return;
        }
        if (!result.ran || !result.report) return;
        if (result.wrote) {
          console.log("🧠 study:", result.topic);
          await channels.get("telegram")?.send(ownerId, { text: result.report });
        } else {
          console.log("🧠 study: новых выводов нет —", result.reason ?? "без причины");
        }
      } catch (err) {
        console.error("❌ study:", err instanceof Error ? err.message : err);
      }
    };

    const scheduleNextStudy = () => {
      const now = Date.now();
      const next = new Date(now);
      next.setUTCHours(0, 0, 0, 0);
      if (next.getTime() <= now) next.setUTCDate(next.getUTCDate() + 1);
      const delay = next.getTime() - now;
      const timer = setTimeout(async () => {
        try {
          await runOneStudy();
        } finally {
          scheduleNextStudy();
        }
      }, delay);
      timer.unref?.();
      console.log(
        `🧠 Самообучение: ежедневно в 04:00 (00:00 UTC), следующий запуск ${next.toISOString()}, модель ${studyModels.join(" → ") || "fast"}`,
      );
    };

    scheduleNextStudy();
  }

  if (engine) {
    scheduler.onTaskFire(async (task) => {
      const channel = channels.get(task.channel);
      if (!channel) {
        console.error(`Scheduler: channel "${task.channel}" not available for task "${task.name}"`);
        return;
      }

      const prompt = [
        `Сработало запланированное задание "${task.name}".`,
        `Задача: ${task.command}`,
        task.context ? `\nКонтекст разговора при создании задачи:\n${task.context}` : "",
        `\nНапиши владельцу сообщение в связи с этой задачей.`,
      ].join("\n");

      try {
        const result = await engine.process({
          channelName: task.channel,
          userId: task.chatId,
          text: prompt,
          timestamp: Date.now(),
          metadata: { scheduledTask: true },
        });
        // A scheduled turn may decide there is nothing to say. The marker is exactly
        // `[тишина]` and nothing else — an empty reply is not silence, it is a failure,
        // and swallowing it would make "нечего сообщить" and "модель промолчала" look
        // identical in the log.
        const replyText = String((result as { text?: string })?.text ?? "").trim();
        if (replyText === "[тишина]") {
          console.log(`[тишина] Scheduler: "${task.name}" — сообщать нечего`);
        } else {
          await channel.send(task.chatId, result);
          console.log(`✅ Scheduler: delivered "${task.name}" to ${task.channel}:${task.chatId}`);
        }
      } catch (err) {
        console.error(`❌ Scheduler: failed to deliver "${task.name}":`, err);
      }
    });

    await scheduler.recoverMissed();
    scheduler.start();
    console.log("✅ Планировщик запущен");
  }

  // Auto-open browser on local machine
  if (os.platform() !== "linux") {
    const { execFile: execFileCb } = await import("node:child_process");
    const opener = os.platform() === "darwin" ? "open" : os.platform() === "win32" ? "start" : "xdg-open";
    execFileCb(opener, [`http://localhost:${port}`], () => {});
  }

  setupShutdown(server, wss, scheduler, llm ?? undefined);
}

function setupShutdown(server: any, wss: any, scheduler?: SchedulerService, router?: LLMRouter) {
  const shutdown = () => {
    console.log("\nЗавершение работы...");
    scheduler?.stop();
    router?.destroy();
    wss.close();
    server.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
