const crypto = require("crypto");
const { EventEmitter } = require("events");

const WS_URL = "wss://api.bitfinex.com/ws/2";
const INFO_RECONNECT = 20051; // Server asks clients to reconnect
const INFO_MAINTENANCE_END = 20061; // Maintenance ended, resubscribe

/**
 * Minimal authenticated Bitfinex WebSocket v2 client (channel 0 only).
 * Uses Node.js built-in WebSocket (Node 22+), reconnects with exponential backoff
 * and a heartbeat watchdog.
 *
 * Emits:
 * - "authenticated"            after a successful auth (also after every reconnect)
 * - "disconnected"             when an authenticated connection is lost
 * - "event" (type, payload)    every channel-0 message except heartbeats
 * - "unavailable"              when WebSocket is not supported by this Node.js
 */
class BitfinexWS extends EventEmitter {
  constructor({
    apiKey,
    apiSecret,
    nextNonce,
    runExclusive = (fn) => fn(),
    WebSocketImpl = globalThis.WebSocket,
    url = WS_URL,
    filter = ["funding", "wallet"],
    heartbeatTimeoutMs = 45000,
    authTimeoutMs = 10000,
    minBackoffMs = 1000,
    maxBackoffMs = 60000,
    logger = console,
  } = {}) {
    super();
    this.apiKey = apiKey;
    this.apiSecret = apiSecret;
    this.nextNonce = nextNonce;
    this.runExclusive = runExclusive;
    this.WebSocketImpl = WebSocketImpl;
    this.url = url;
    this.filter = filter;
    this.heartbeatTimeoutMs = heartbeatTimeoutMs;
    this.authTimeoutMs = authTimeoutMs;
    this.minBackoffMs = minBackoffMs;
    this.maxBackoffMs = maxBackoffMs;
    this.logger = logger;

    this.ws = null;
    this.stopped = true;
    this.authenticated = false;
    this.backoffMs = minBackoffMs;
    this.reconnectTimer = null;
    this.watchdogTimer = null;
    this.pendingAuth = null;
  }

  isAuthenticated() {
    return this.authenticated;
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;

    if (typeof this.WebSocketImpl !== "function") {
      this.logger.warn(
        "[WS] WebSocket is not available in this Node.js version (needs 22+), using polling only",
      );
      this.stopped = true;
      this.emit("unavailable");
      return;
    }
    if (!this.apiKey || !this.apiSecret) {
      this.logger.warn("[WS] API key/secret missing, using polling only");
      this.stopped = true;
      this.emit("unavailable");
      return;
    }

    this._connect();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const ws = this.ws;
    this._handleClosed(ws);
    if (ws) {
      try {
        ws.close();
      } catch (_) {}
    }
  }

  _connect() {
    if (this.stopped) return;

    let ws;
    try {
      ws = new this.WebSocketImpl(this.url);
    } catch (error) {
      this.logger.error("[WS] Failed to create connection", error?.message || error);
      this._scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.addEventListener("open", () => {
      if (ws !== this.ws) return;
      this._resetWatchdog(ws);
      this._authenticate(ws);
    });
    ws.addEventListener("message", (event) => {
      if (ws !== this.ws) return;
      this._resetWatchdog(ws);
      this._onMessage(ws, event.data);
    });
    ws.addEventListener("error", (event) => {
      if (ws !== this.ws) return;
      this.logger.warn("[WS] Connection error", event?.message || "");
    });
    ws.addEventListener("close", () => {
      if (ws !== this.ws) return;
      this._handleClosed(ws);
      this._scheduleReconnect();
    });
  }

  _authenticate(ws) {
    // The auth nonce shares the API key's nonce sequence with REST calls,
    // so authenticate while no REST request is in flight and wait for the answer.
    this.runExclusive(
      () =>
        new Promise((resolve) => {
          if (ws !== this.ws || this.stopped) {
            resolve();
            return;
          }

          const finish = () => {
            if (this.pendingAuth && this.pendingAuth.ws === ws) {
              clearTimeout(this.pendingAuth.timer);
              this.pendingAuth = null;
            }
            resolve();
          };
          const timer = setTimeout(() => {
            this.logger.warn("[WS] Auth timeout, reconnecting");
            finish();
            this._forceReconnect(ws);
          }, this.authTimeoutMs);
          this.pendingAuth = { ws, finish, timer };

          try {
            const authNonce = this.nextNonce();
            const authPayload = `AUTH${authNonce}`;
            const authSig = crypto
              .createHmac("sha384", this.apiSecret)
              .update(authPayload)
              .digest("hex");
            ws.send(
              JSON.stringify({
                event: "auth",
                apiKey: this.apiKey,
                authSig,
                authNonce,
                authPayload,
                filter: this.filter,
              }),
            );
          } catch (error) {
            this.logger.error("[WS] Failed to send auth", error?.message || error);
            finish();
            this._forceReconnect(ws);
          }
        }),
    ).catch(() => {});
  }

  _onMessage(ws, raw) {
    let msg;
    try {
      msg = JSON.parse(typeof raw === "string" ? raw : String(raw));
    } catch (_) {
      return;
    }

    if (Array.isArray(msg)) {
      const [chanId, type, payload] = msg;
      if (chanId !== 0 || type === "hb") return;
      if (!this.authenticated) return;
      try {
        this.emit("event", type, payload);
      } catch (error) {
        this.logger.error(`[WS] Handler error for "${type}"`, error);
      }
      return;
    }

    if (!msg || typeof msg !== "object") return;

    if (msg.event === "auth") {
      const pending = this.pendingAuth;
      if (msg.status === "OK") {
        this.authenticated = true;
        this.backoffMs = this.minBackoffMs;
        if (pending) pending.finish();
        this.logger.log("[WS] Authenticated, listening to funding & wallet events");
        this.emit("authenticated");
      } else {
        if (pending) pending.finish();
        this.logger.error(`[WS] Auth failed: ${msg.msg || msg.code || "unknown"}`);
        this._forceReconnect(ws);
      }
      return;
    }

    if (msg.event === "info" && msg.code != null) {
      if (msg.code === INFO_RECONNECT || msg.code === INFO_MAINTENANCE_END) {
        this.logger.log(`[WS] Server info ${msg.code}, reconnecting`);
        this.backoffMs = this.minBackoffMs;
        this._forceReconnect(ws);
      }
      return;
    }

    if (msg.event === "error") {
      this.logger.warn(`[WS] Server error: ${msg.msg || msg.code}`);
    }
  }

  _resetWatchdog(ws) {
    clearTimeout(this.watchdogTimer);
    this.watchdogTimer = setTimeout(() => {
      this.logger.warn("[WS] No heartbeat, reconnecting");
      this._forceReconnect(ws);
    }, this.heartbeatTimeoutMs);
  }

  _forceReconnect(ws) {
    if (ws !== this.ws) return;
    this._handleClosed(ws);
    try {
      ws.close();
    } catch (_) {}
    this._scheduleReconnect();
  }

  _handleClosed(ws) {
    if (ws && ws !== this.ws) return;
    clearTimeout(this.watchdogTimer);
    this.watchdogTimer = null;
    if (this.pendingAuth) {
      this.pendingAuth.finish();
    }
    this.ws = null;
    if (this.authenticated) {
      this.authenticated = false;
      this.logger.warn("[WS] Disconnected");
      this.emit("disconnected");
    }
  }

  _scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return;
    const delay = Math.round(this.backoffMs * (0.8 + Math.random() * 0.4));
    this.backoffMs = Math.min(this.maxBackoffMs, this.backoffMs * 2);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this._connect();
    }, delay);
  }
}

module.exports = { BitfinexWS, WS_URL };
