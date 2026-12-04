import type { LLMClient, LLMMessage, LLMResponse, ToolDefinition, StreamCallback } from "./types.js";
import { createOpenRouterClient } from "./providers/openrouter.js";
import { isBillingError, isRateLimitError, checkBalance } from "./providers/openrouter.js";
import { createCompatClient } from "./providers/openai-compat.js";
import { RP_MODEL, RP_PROVIDER } from "./chat-route.js";

const DEFAULT_FALLBACKS = [
  "openrouter/free",
  "qwen/qwen3-coder:free",
  "nvidia/nemotron-3-super-120b-a12b:free",
  "mistralai/mistral-small-3.1-24b-instruct:free",
  "meta-llama/llama-3.3-70b-instruct:free",
];

/**
 * Hosts that speak the OpenAI chat protocol, by provider name.
 *
 * The address used to be a literal inside the OpenRouter client, which was correct
 * while it was the only provider. The owner's arrangement (03.11) is chat through
 * OpenCode Go, which is a *subscription* gateway at its own path and additionally
 * demands `x-opencode-session`; Google AI Studio serves the same protocol at
 * `/v1beta/openai`. A provider whose address is not listed here can still be used by
 * giving `base_url` in the config — that is what makes the third provider a config
 * line rather than a code change.
 */
const PROVIDER_BASE_URLS: Record<string, string> = {
  openrouter: "https://openrouter.ai/api/v1",
  opencode: "https://opencode.ai/inference/go/openai/v1",
  google: "https://generativelanguage.googleapis.com/v1beta/openai",
};

/**
 * `google:gemini-3.5-flash-lite` — a fallback that lives on another provider.
 *
 * A bare name keeps the configured provider, so the old configs read exactly as
 * before. The colon form exists because the chain the owner asked for crosses
 * providers on purpose: two Go models, then two Google ones, and the Google half is
 * what survives when the whole gateway is down.
 */
export function parseModelRef(ref: string, defaultProvider: string): { provider: string; model: string } {
  const idx = ref.indexOf(":");
  if (idx > 0 && idx < ref.length - 1 && !ref.slice(0, idx).includes("/")) {
    return { provider: ref.slice(0, idx), model: ref.slice(idx + 1) };
  }
  return { provider: defaultProvider, model: ref };
}

/**
 * Сколько основная модель «отдыхает» после отказа, прежде чем её снова спросят.
 *
 * Раньше состояние деградации было липким: один отказ переводил роутер на
 * запасные модели навсегда, потому что вернуть его мог только опрос баланса
 * OpenRouter, а с провайдером Google/opencode такого опроса нет. Живой случай
 * 1.12.2026: с 04:34 до 06:48 каждый разговор умирал на первом же 429 с
 * «All LLM models unavailable», хотя обе запасные модели отвечали. Владелец
 * сказал прямо: Gemma — основа, Gemini — фолбэк; значит основной модели надо
 * давать ещё шанс, а не списывать её до перезапуска службы.
 *
 * Минута выбрана по её же квоте: у Gemma 16 000 входных токенов в минуту, и
 * минутный отказ (503 или 429) всё равно не переживается быстрее. Пауза
 * убирает холостые попытки внутри одного хода, но не превращается в приговор.
 */
const PRIMARY_RETRY_AFTER = 60_000;

const FALLBACK_RETRY_DELAY = 1000; // 1 second between fallback attempts (fixed, not exponential)

/**
 * Как часто говорить владельцу «сейчас отвечаю не основной моделью».
 *
 * У Gemma 503 сыплются пачками, и с предупреждением на каждый такой ход оно
 * превращается в шум в каждой второй реплике. Раз в десять минут хватает,
 * чтобы владелец знал, в чём дело, и не читал дисклеймер вместо разговора.
 */
const FALLBACK_NOTICE_INTERVAL = 10 * 60_000;
const PER_MODEL_TIMEOUT = 60_000; // 60 seconds max waiting for first response / between chunks
/**
 * Потолок на весь стрим, который не сбрасывается.
 *
 * Живой случай 29.11: она «печатала» больше девяти минут. Таймаут стрима
 * сбрасывается на каждом чанке, а провайдер держит соединение живым служебными
 * пакетами без текста — счётчик не доходит до нуля никогда. Поэтому рядом с
 * мягким таймаутом живёт жёсткий: он не зависит от чанков и рвёт ход, после
 * чего роутер уходит на запасную модель.
 */
const HARD_STREAM_TIMEOUT = 150_000;

class ModelTimeoutError extends Error {
  constructor() { super("Model timed out"); }
}

export class LLMUnavailableError extends Error {
  constructor() { super("All LLM models unavailable"); }
}

function withModelTimeout<T>(promise: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new ModelTimeoutError()), PER_MODEL_TIMEOUT);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

/** Streaming timeout that resets on each chunk — keeps alive as long as data flows */
function withStreamingTimeout<T>(
  run: (resetTimer: () => void) => Promise<T>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let timer = setTimeout(() => reject(new ModelTimeoutError()), PER_MODEL_TIMEOUT);
    const hard = setTimeout(() => reject(new ModelTimeoutError()), HARD_STREAM_TIMEOUT);
    const resetTimer = () => {
      clearTimeout(timer);
      timer = setTimeout(() => reject(new ModelTimeoutError()), PER_MODEL_TIMEOUT);
    };
    run(resetTimer).then(
      (v) => { clearTimeout(timer); clearTimeout(hard); resolve(v); },
      (e) => { clearTimeout(timer); clearTimeout(hard); reject(e); },
    );
  });
}

export interface ProviderAccount {
  api_key?: string;
  base_url?: string;
  headers?: Record<string, string>;
}

export interface LLMRouterConfig {
  provider: string;
  api_key: string;
  fast_model: string;
  strong_model: string;
  fallback_models?: string[];
  /** Keys/addresses for providers other than the default one. */
  providers?: Record<string, ProviderAccount>;
  /** Через сколько секунд снова спрашивать основную модель. Для тестов и подстройки. */
  primary_retry_after_ms?: number;
  /**
   * Куда отдавать фактический расход токенов. Модель приходит как
   * `provider/model`, числа — из `usage` провайдера. Ошибки колбэка не должны
   * ронять ход: счётчик — наблюдатель, а не участник.
   */
  onUsage?: (model: string, prompt: number, completion: number) => void;
}

/** Один кандидат в цепочке: кто это и каким клиентом к нему ходить. */
interface Candidate {
  ref: string;
  client: LLMClient;
  primary: boolean;
}

type RouteKind = "fast" | "strong" | "rp";

export class LLMRouter {
  private readonly config: LLMRouterConfig;
  private readonly fallbackModels: string[];
  private readonly primaryRetryAfter: number;

  /** Клиенты по ключу `provider:model[:strip]` — создаются один раз. */
  private readonly clients = new Map<string, LLMClient>();

  // Proxy-клиенты, которые отдаются наружу — создаются раз, делегируют внутри.
  private fastProxy: LLMClient | undefined;
  private strongProxy: LLMClient | undefined;
  private rpProxy: LLMClient | undefined;

  /**
   * До какого времени основную модель не спрашиваем.
   *
   * Это единственное, что осталось от прежней машины состояний: раньше тут
   * жили `mode`, `currentFallbackIndex` и подменённые делегаты, и сбой
   * основной модели переживал все следующие ходы. Теперь «деградация» — это
   * просто пауза с меткой времени: истекла — снова спрашиваем основную.
   *
   * Почему метка времени, а не флаг: флаг надо кому-то снимать, и без опроса
   * баланса OpenRouter снимать его было некому. Метка снимает себя сама.
   */
  private primaryDownUntil = 0;
  /** Кто ответил последним по каждому маршруту — для журнала (`engine:route`). */
  private lastAnsweredBy = new Map<RouteKind, string>();
  private pendingNotification: string | null = null;
  /** Когда в последний раз предупреждали о переходе на запасную модель. */
  private lastFallbackNoticeAt = 0;
  private balanceCheckTimer: ReturnType<typeof setInterval> | null = null;

  constructor(config: LLMRouterConfig) {
    this.config = config;
    this.fallbackModels = config.fallback_models?.length
      ? config.fallback_models
      : DEFAULT_FALLBACKS;
    this.primaryRetryAfter = config.primary_retry_after_ms ?? PRIMARY_RETRY_AFTER;
  }

  get mode(): "normal" | "degraded" {
    return Date.now() < this.primaryDownUntil ? "degraded" : "normal";
  }

  fast(): LLMClient {
    if (!this.fastProxy) this.fastProxy = this.createProxy("fast");
    return this.fastProxy;
  }

  strong(): LLMClient {
    if (!this.strongProxy) this.strongProxy = this.createProxy("strong");
    return this.strongProxy;
  }

  /**
   * Клиент под произвольную модель вида `provider/model`.
   *
   * Нужен фоновым задачам (учебная сессия), которым нужна конкретная модель,
   * а не маршрут fast/strong. Учитывает расход в `onUsage`, иначе такие вызовы
   * выпадали бы из `/cost`.
   */
  forModel(ref: string): LLMClient {
    // Принимаем и `google:model`, и `google/model`: первый — исторический
    // формат цепочки, второй — как модель называют в конфигах и отчётах.
    // Слэш превращаем в двоеточие только для известных провайдеров, иначе
    // можно испортить имя модели вида `qwen/qwen3...`.
    const head = ref.split("/")[0];
    const normalized =
      !ref.includes(":") && ["google", "opencode", "openrouter"].includes(head)
        ? ref.replace("/", ":")
        : ref;
    const { provider, model } = parseModelRef(normalized, this.config.provider);
    const client = this.clientFor(provider, model, false);
    const modelRef = `${provider}/${model}`;
    const report = (res: LLMResponse): LLMResponse => {
      if (res.usage) {
        try {
          this.config.onUsage?.(modelRef, res.usage.promptTokens, res.usage.completionTokens);
        } catch {
          // счётчик — наблюдатель, не участник
        }
      }
      return res;
    };
    return {
      chat: async (messages, tools) => report(await client.chat(messages, tools)),
      chatStream: async (messages, onChunk, tools) => report(await client.chatStream(messages, onChunk, tools)),
    };
  }

  /**
   * Разговорный клиент — тот, что «Гемини для болтовни».
   *
   * Без ключа или без провайдера бросает: движок ловит и уходит на `fast()`,
   * то есть реплика не теряется, а просто отвечается основной моделью.
   * Фолбэки у него общие с цепочкой (`fallbackModels`) — когда Google молчит,
   * ответит то же, что ответило бы на обычном маршруте.
   *
   * Модель берётся из `chat-route.ts` на каждый ход, а не запоминается
   * клиентом: раньше разговорный клиент создавался один раз и оставался
   * прибитым к `RP_MODEL`, даже когда основная модель менялась.
   */
  rp(): LLMClient {
    if (!this.rpProxy) this.rpProxy = this.createProxy("rp");
    return this.rpProxy;
  }

  /**
   * Имя модели рабочего маршрута — для журнала.
   *
   * Отвечает не «что настроено», а «кто ответил в прошлый раз»: при живых
   * фолбэках это разные вещи, и именно по журналу владелец спрашивал «какая
   * модель делала отчёты» (29.11).
   */
  describeFast(): string {
    return this.lastAnsweredBy.get("fast") ?? this.spec("fast").ref;
  }

  destroy(): void {
    this.stopBalanceCheck();
  }

  /** Провайдер, модель и подпись основного кандидата для маршрута. */
  private spec(kind: RouteKind): { provider: string; model: string; ref: string; stripTools: boolean } {
    if (kind === "rp") {
      return {
        provider: RP_PROVIDER,
        model: RP_MODEL,
        ref: `${RP_PROVIDER}/${RP_MODEL}`,
        // В истории разговора лежат tool-сообщения, а Google на них отвечает
        // 400, если инструменты не переданы (`function_response.name`).
        stripTools: true,
      };
    }
    const provider = this.config.provider;
    const model = kind === "fast" ? this.config.fast_model : this.config.strong_model;
    return { provider, model, ref: `${provider}/${model}`, stripTools: false };
  }

  /**
   * Очередь на один вызов: основная модель (если не на паузе), затем все запасные.
   *
   * Каждый вызов начинает с начала очереди. Прежняя ошибка была именно в
   * обратном: индекс запасной модели жил между вызовами и, дойдя до конца,
   * оставался там навсегда.
   */
  private buildQueue(kind: RouteKind): Candidate[] {
    const queue: Candidate[] = [];
    const main = this.spec(kind);

    if (Date.now() >= this.primaryDownUntil) {
      try {
        queue.push({ ref: main.ref, client: this.clientFor(main.provider, main.model, main.stripTools), primary: true });
      } catch (err) {
        console.error(`LLM: основная модель "${main.ref}" недоступна на сборке клиента:`, err instanceof Error ? err.message : err);
      }
    }

    for (const ref of this.fallbackModels) {
      const { provider, model } = parseModelRef(ref, this.config.provider);
      try {
        queue.push({ ref: `${provider}/${model}`, client: this.clientFor(provider, model, main.stripTools), primary: false });
      } catch (err) {
        console.error(`LLM: запасная модель "${ref}" недоступна на сборке клиента:`, err instanceof Error ? err.message : err);
      }
    }

    if (!queue.length) throw new Error("No LLM models available: ни одна модель не собралась");
    return queue;
  }

  private clientFor(provider: string, model: string, stripTools: boolean): LLMClient {
    const key = `${provider}:${model}${stripTools ? ":strip" : ""}`;
    const cached = this.clients.get(key);
    if (cached) return cached;
    const client = this.buildClient(provider, model, stripTools);
    this.clients.set(key, client);
    return client;
  }

  private buildClient(provider: string, model: string, stripTools: boolean): LLMClient {
    const account = this.config.providers?.[provider];
    const apiKey = account?.api_key ?? (provider === this.config.provider ? this.config.api_key : undefined);
    if (!apiKey) {
      throw new Error(`No API key for LLM provider "${provider}" — add providers.${provider}.api_key`);
    }

    if (provider === "openrouter") {
      return createOpenRouterClient({ apiKey, model });
    }

    const baseURL = account?.base_url ?? PROVIDER_BASE_URLS[provider];
    if (!baseURL) {
      throw new Error(`Unknown LLM provider: ${provider} (no base_url configured)`);
    }

    // OpenCode's gateway routes a conversation by session id and refuses requests
    // without one; a stable id per process is enough for a bot that talks in a chain
    // of turns, and it is what lets the gateway reuse its prompt cache.
    const headers: Record<string, string> = { ...(account?.headers ?? {}) };
    if (provider === "opencode" && !headers["x-opencode-session"]) {
      headers["x-opencode-session"] = `ses_betsy_${Math.random().toString(36).slice(2, 12)}`;
    }

    // Google's «thinking» models тратят на размышления тот же бюджет, что и на
    // ответ, и без явного нуля отвечают коротко и поздно. Но параметр есть не у
    // всех: `gemini-3.5-*‑lite` и **Gemma** отвечают на него 400
    // (`Thinking budget is not supported for this model`, проверено 28.11 — именно
    // это роняло разговорный маршрут на gemma-4-26b). Поэтому только для Gemini,
    // у которых мышление есть.
    const supportsThinkingOff = provider === "google" && /gemini-/i.test(model) && !/lite/i.test(model);
    const extraBody = supportsThinkingOff ? { reasoning_effort: "none" } : undefined;

    return createCompatClient({
      apiKey,
      model,
      baseURL,
      headers,
      extraBody,
      stripTools,
    });
  }

  private isRetryable(err: unknown): boolean {
    return isBillingError(err) || isRateLimitError(err) || err instanceof ModelTimeoutError;
  }

  /**
   * Пройти очередь до первого ответа.
   *
   * `attempt` вызывается по очереди, ошибка считается поводом перейти к
   * следующему кандидату, только если она повод для смены модели (`isRetryable`).
   * Ошибка схемы (400) не лечится другой моделью и уходит наверх как есть.
   */
  private async walkChain<T>(
    kind: RouteKind,
    attempt: (client: LLMClient) => Promise<T>,
    onRetryable?: (err: unknown) => boolean, // false → не продолжать (например, уже пошёл текст)
  ): Promise<T> {
    const queue = this.buildQueue(kind);
    let fellBack = false;

    for (let i = 0; i < queue.length; i++) {
      const candidate = queue[i];
      try {
        const result = await attempt(candidate.client);
        this.markAnswered(kind, candidate, fellBack);
        const usage = (result as { usage?: { promptTokens?: number; completionTokens?: number } } | undefined)?.usage;
        if (usage && this.config.onUsage) {
          try {
            this.config.onUsage(candidate.ref, usage.promptTokens ?? 0, usage.completionTokens ?? 0);
          } catch (err) {
            console.error("usage:", err instanceof Error ? err.message : err);
          }
        }
        return result;
      } catch (err) {
        if (!this.isRetryable(err)) throw err;
        console.log(`⚠️ LLM: ${candidate.ref} не ответил: ${err instanceof Error ? err.message : err}`);
        if (candidate.primary) {
          this.markPrimaryDown(err);
          fellBack = true;
        }
        if (onRetryable && !onRetryable(err)) throw err;
        if (i < queue.length - 1) await new Promise((r) => setTimeout(r, FALLBACK_RETRY_DELAY));
      }
    }

    console.log("⚠️ LLM: все модели цепочки пройдены, ни одна не ответила");
    throw new LLMUnavailableError();
  }

  private createProxy(kind: RouteKind): LLMClient {
    return {
      chat: (messages: LLMMessage[], tools?: ToolDefinition[]): Promise<LLMResponse> =>
        this.walkChain(kind, (client) => withModelTimeout(client.chat(messages, tools)))
          .then((response) => this.attachNotification(response)),

      chatStream: (
        messages: LLMMessage[],
        onChunk: StreamCallback,
        tools?: ToolDefinition[],
      ): Promise<LLMResponse> => {
        let chunksDelivered = false;
        return this.walkChain<LLMResponse>(
          kind,
          (client) =>
            withStreamingTimeout((resetTimer) =>
              client.chatStream(
                messages,
                (chunk) => { chunksDelivered = true; resetTimer(); onChunk(chunk); },
                tools,
              ),
            ),
          // Если часть реплики уже ушла человеку, второй моделью её не начать
          // заново — выйдет два ответа подряд. Такой ход обрывается.
          () => {
            const keepGoing = !chunksDelivered;
            chunksDelivered = false;
            return keepGoing;
          },
        ).then((response) => this.attachNotification(response));
      },
    };
  }

  /** Кто-то ответил: снимаем паузу с основной модели, если ответила она. */
  private markAnswered(kind: RouteKind, candidate: Candidate, fellBack: boolean): void {
    this.lastAnsweredBy.set(kind, candidate.ref);

    if (candidate.primary) {
      // Метка ненулевая — значит пауза когда-то ставилась, то есть основная
      // модель только что вернулась после отказа. Сказать об этом стоит один раз.
      if (this.primaryDownUntil > 0) {
        console.log("✅ LLM: основная модель снова отвечает");
        this.pendingNotification = "✅ Снова работаю на основной модели.";
      }
      this.primaryDownUntil = 0;
      this.stopBalanceCheck();
      return;
    }

    if (fellBack && !this.pendingNotification && Date.now() - this.lastFallbackNoticeAt > FALLBACK_NOTICE_INTERVAL) {
      this.pendingNotification = "⚠️ Основная модель не отвечает — временно работаю на запасной.";
      this.lastFallbackNoticeAt = Date.now();
    }
  }

  /**
   * Основная модель отказала: пауза, а не приговор.
   *
   * Балансовый опрос остаётся только для OpenRouter: у него есть эндпоинт, по
   * которому видно, что счёт пополнили, и это позволяет вернуться раньше
   * таймера. У остальных провайдеров такого эндпоинта нет — пауза истечёт сама.
   */
  private markPrimaryDown(err: unknown): void {
    this.primaryDownUntil = Date.now() + this.primaryRetryAfter;
    if (isBillingError(err) && this.config.provider === "openrouter") {
      this.startBalanceCheck();
    }
  }

  private startBalanceCheck(): void {
    if (this.balanceCheckTimer) return;
    this.balanceCheckTimer = setInterval(async () => {
      try {
        const balance = await checkBalance(this.config.api_key);
        if (balance.hasBalance) {
          console.log("✅ LLM: баланс пополнен, снимаю паузу с основной модели");
          this.primaryDownUntil = 0;
          this.stopBalanceCheck();
        }
      } catch (err) {
        console.error("LLM: ошибка проверки баланса:", err instanceof Error ? err.message : err);
      }
    }, 10 * 60 * 1000);
    if (this.balanceCheckTimer && typeof this.balanceCheckTimer === "object" && "unref" in this.balanceCheckTimer) {
      (this.balanceCheckTimer as NodeJS.Timeout).unref();
    }
  }

  private stopBalanceCheck(): void {
    if (this.balanceCheckTimer) {
      clearInterval(this.balanceCheckTimer);
      this.balanceCheckTimer = null;
    }
  }

  private attachNotification(response: LLMResponse): LLMResponse {
    if (this.pendingNotification && response.text) {
      const text = this.pendingNotification + "\n\n" + response.text;
      this.pendingNotification = null;
      return { ...response, text };
    }
    return response;
  }
}
