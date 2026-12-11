const { EventEmitter } = require("events");
const dns = require("dns");
const https = require("https");

const API_BASE = "https://api.telegram.org";
const IP_FAMILY_MODES = ["ipv4first", "ipv4", "auto"];
const DEFAULT_REQUEST_TIMEOUT_MS = 75000;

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

function normalizeIpFamily(value) {
  const mode = String(value || "ipv4first").toLowerCase();
  return IP_FAMILY_MODES.includes(mode) ? mode : "ipv4first";
}

/**
 * dns.lookup replacement used by the Telegram connection.
 * - "ipv4first": IPv4 addresses are tried first, IPv6 only as a fallback
 *   (Node tries the addresses in this order, see net autoSelectFamily).
 * - "ipv4": IPv4 only.
 */
function createLookup(mode) {
  return function lookup(hostname, options, callback) {
    if (typeof options === "function") {
      callback = options;
      options = {};
    }
    const opts = typeof options === "number" ? { family: options } : { ...options };
    const wantAll = opts.all === true;
    const family = mode === "ipv4" ? 4 : opts.family || 0;

    dns.lookup(hostname, { ...opts, family, all: true }, (error, addresses) => {
      if (error) return callback(error);
      const list = (addresses || [])
        .filter((a) => mode !== "ipv4" || a.family === 4)
        .sort((a, b) => (a.family === 4 ? 0 : 1) - (b.family === 4 ? 0 : 1));
      if (list.length === 0) {
        const notFound = new Error(`No IPv4 address found for ${hostname}`);
        notFound.code = "ENOTFOUND";
        return callback(notFound);
      }
      if (wantAll) return callback(null, list);
      return callback(null, list[0].address, list[0].family);
    });
  };
}

/**
 * Small fetch-like helper on node:https, so the address family can be chosen
 * (the global fetch has no such option without the undici package).
 * Returns { ok, status, json() } which is all TelegramBotClient needs.
 */
function createHttpsFetch(mode, { timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = {}) {
  const agent = new https.Agent({ keepAlive: true, lookup: createLookup(mode) });

  const fetchFn = (url, { method = "GET", headers = {}, body, signal } = {}) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason || new Error("The operation was aborted"));
        return;
      }
      const payload = body == null ? null : Buffer.from(String(body));
      const req = https.request(
        url,
        {
          method,
          agent,
          signal,
          headers: {
            ...headers,
            ...(payload ? { "Content-Length": payload.length } : {}),
          },
        },
        (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("error", reject);
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            resolve({
              ok: res.statusCode >= 200 && res.statusCode < 300,
              status: res.statusCode,
              json: async () => JSON.parse(text),
              text: async () => text,
            });
          });
        },
      );
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`Telegram request timed out after ${timeoutMs} ms`));
      });
      req.on("error", reject);
      if (payload) req.write(payload);
      req.end();
    });

  fetchFn.agent = agent;
  fetchFn.ipFamily = mode;
  return fetchFn;
}

/**
 * Minimal Telegram Bot API client (Node.js 18+).
 * By default it connects over IPv4 first (ipFamily "ipv4first"), which avoids
 * hangs on hosts where IPv6 to api.telegram.org is broken. "ipv4" forces IPv4,
 * "auto" uses the global fetch with the system default.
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
      ipFamily = "ipv4first",
      fetchImpl,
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
    this.ipFamily = normalizeIpFamily(ipFamily);
    if (fetchImpl) {
      this.fetchImpl = fetchImpl;
    } else if (this.ipFamily === "auto") {
      this.fetchImpl = globalThis.fetch;
    } else {
      this.fetchImpl = createHttpsFetch(this.ipFamily);
    }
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

module.exports = {
  TelegramBotClient,
  TelegramApiError,
  createHttpsFetch,
  createLookup,
};
