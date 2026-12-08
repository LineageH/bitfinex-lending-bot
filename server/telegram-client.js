const { EventEmitter } = require("events");

const API_BASE = "https://api.telegram.org";

class TelegramApiError extends Error {
  constructor(method, status, body) {
    super(
      `Telegram ${method} failed: ${body?.error_code || status} ${body?.description || ""}`.trim(),
    );
    this.name = "TelegramApiError";
    this.method = method;
    this.status = status;
    this.code = body?.error_code || status;
    this.retryAfter = body?.parameters?.retry_after;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Minimal Telegram Bot API client built on the global fetch (Node.js 18+).
 * Covers what this bot needs and mirrors the node-telegram-bot-api calls it used:
 *   new TelegramBotClient(token, { polling: true })
 *   client.onText(regex, (msg, match) => {})
 *   client.on("message", (msg) => {})
 *   client.sendMessage(chatId, text, options)
 *   client.setMyCommands([{ command, description }])
 */
class TelegramBotClient extends EventEmitter {
  constructor(
    token,
    {
      polling = false,
      pollingTimeoutSec = 30,
      apiBase = API_BASE,
      fetchImpl = globalThis.fetch,
      minBackoffMs = 1000,
      maxBackoffMs = 60000,
      maxRetries = 3,
      logger = console,
    } = {},
  ) {
    super();
    this.token = token;
    this.pollingTimeoutSec = pollingTimeoutSec;
    this.apiBase = apiBase.replace(/\/+$/, "");
    this.fetchImpl = fetchImpl;
    this.minBackoffMs = minBackoffMs;
    this.maxBackoffMs = maxBackoffMs;
    this.maxRetries = maxRetries;
    this.logger = logger;

    this.textHandlers = [];
    this.polling = false;
    this.offset = undefined;
    this.pollAbort = null;
    this.pollLoop = null;

    if (polling) {
      // Start on the next tick so handlers registered right after construction are in place
      setImmediate(() => this.startPolling());
    }
  }

  async request(method, params = {}, { signal, retries = this.maxRetries } = {}) {
    if (!this.token) {
      throw new Error("Telegram bot token is not configured (TELEGRAM_BOT_TOKEN)");
    }
    if (typeof this.fetchImpl !== "function") {
      throw new Error("fetch is not available, Node.js 18+ is required");
    }

    for (let attempt = 0; ; attempt++) {
      let response;
      let body;
      try {
        response = await this.fetchImpl(
          `${this.apiBase}/bot${this.token}/${method}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(params),
            signal,
          },
        );
        body = await response.json().catch(() => null);
      } catch (error) {
        if (signal?.aborted || attempt >= retries) throw error;
        await sleep(this.minBackoffMs * 2 ** attempt);
        continue;
      }

      if (response.ok && body?.ok) {
        return body.result;
      }

      const apiError = new TelegramApiError(method, response.status, body);
      const retryable =
        apiError.code === 429 || (response.status >= 500 && response.status < 600);
      if (!retryable || attempt >= retries) {
        throw apiError;
      }
      const waitMs = apiError.retryAfter
        ? apiError.retryAfter * 1000
        : this.minBackoffMs * 2 ** attempt;
      await sleep(waitMs);
    }
  }

  // ---- Methods used by the bot ----

  sendMessage(chatId, text, options = {}) {
    return this.request("sendMessage", { chat_id: chatId, text, ...options });
  }

  setMyCommands(commands, options = {}) {
    return this.request("setMyCommands", {
      commands: commands.map((c) => ({
        command: String(c.command).replace(/^\//, ""),
        description: c.description,
      })),
      ...options,
    });
  }

  getMe() {
    return this.request("getMe");
  }

  onText(regexp, callback) {
    this.textHandlers.push({ regexp, callback });
  }

  removeTextListener(regexp) {
    const index = this.textHandlers.findIndex((h) => h.regexp === regexp);
    if (index < 0) return null;
    return this.textHandlers.splice(index, 1)[0];
  }

  // ---- Long polling ----

  isPolling() {
    return this.polling;
  }

  startPolling() {
    if (this.polling) return;
    if (!this.token) {
      this.logger.warn("[Telegram] TELEGRAM_BOT_TOKEN is not set, bot commands are disabled");
      return;
    }
    this.polling = true;
    this.pollLoop = this._pollLoop();
  }

  async stopPolling() {
    this.polling = false;
    if (this.pollAbort) this.pollAbort.abort();
    if (this.pollLoop) await this.pollLoop.catch(() => {});
    this.pollLoop = null;
  }

  async _pollLoop() {
    let backoffMs = this.minBackoffMs;

    while (this.polling) {
      this.pollAbort = new AbortController();
      const timer = setTimeout(
        () => this.pollAbort.abort(),
        (this.pollingTimeoutSec + 15) * 1000,
      );

      try {
        const updates = await this.request(
          "getUpdates",
          {
            offset: this.offset,
            timeout: this.pollingTimeoutSec,
            allowed_updates: ["message"],
          },
          { signal: this.pollAbort.signal, retries: 0 },
        );
        backoffMs = this.minBackoffMs;

        for (const update of updates || []) {
          this.offset = update.update_id + 1;
          this._processUpdate(update);
        }
      } catch (error) {
        if (!this.polling) break;
        const conflict = error instanceof TelegramApiError && error.code === 409;
        const unauthorized = error instanceof TelegramApiError && error.code === 401;
        this.logger.error(
          `[Telegram] Polling error${conflict ? " (another bot instance or a webhook is using this token)" : ""}${unauthorized ? " (invalid bot token)" : ""}:`,
          error.message || error,
        );
        const waitMs = error.retryAfter ? error.retryAfter * 1000 : backoffMs;
        backoffMs = Math.min(this.maxBackoffMs, backoffMs * 2);
        await sleep(waitMs);
      } finally {
        clearTimeout(timer);
        this.pollAbort = null;
      }
    }
  }

  _processUpdate(update) {
    const message = update.message;
    if (!message) return;

    this._safeEmit("message", message);

    if (typeof message.text !== "string") return;
    for (const { regexp, callback } of this.textHandlers.slice()) {
      regexp.lastIndex = 0;
      const match = regexp.exec(message.text);
      if (!match) continue;
      this._runHandler(() => callback(message, match));
    }
  }

  _safeEmit(event, payload) {
    try {
      this.emit(event, payload);
    } catch (error) {
      this.logger.error(`[Telegram] "${event}" listener error:`, error);
    }
  }

  _runHandler(fn) {
    // Handlers run concurrently (not awaited) so a slow command does not block polling
    try {
      Promise.resolve(fn()).catch((error) =>
        this.logger.error("[Telegram] Command handler error:", error),
      );
    } catch (error) {
      this.logger.error("[Telegram] Command handler error:", error);
    }
  }
}

module.exports = { TelegramBotClient, TelegramApiError };
