const moment = require("moment-timezone");
const bitfinex = require("./bitfinex");
const checkAndSubmitOffer = require("./submit-funding-offer");
const syncEarning = require("./sync-funding-earning");
const telegram = require("./telegram");
const { toTime } = require("./utils");
const config = require("./config");
const Strategy = require("./strategy");
const lendingEvents = require("./lending-events");
const { createLendingNotifier } = require("./lending-notifier");
const { startRealtime } = require("./realtime");

const latestCreditMtsByCurrency = new Map();
const latestCreditIdsAtMtsByCurrency = new Map();
const latestClosedCreditMtsByCurrency = new Map();
const latestClosedCreditIdsAtMtsByCurrency = new Map();
const submitStateByCurrency = new Map();
let isPollingLending = false;
let lastLendingPollAt = 0;
let schedulerStarted = false;
let submitIntervalId = null;
let notifyIntervalId = null;
let syncIntervalId = null;
let pollTickId = null;
let lastSyncRunKey = null;
let isSyncEarning = false;
let realtime = null;
let notifier = null;

const enabledCurrencies = () => {
  const list = [];
  if (config.LEND?.USD) list.push("USD");
  if (config.LEND?.USDT) list.push("UST");
  return list;
};

function parsePositiveMinutes(value, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return parsed;
}

function getSubmitIntervalMinutes() {
  return parsePositiveMinutes(config.SubmitTime, 5);
}

function getNotifyIntervalMinutes() {
  const parsed = Number(config.LendingNotifyInterval);
  if (!Number.isFinite(parsed)) {
    return 5;
  }
  return parsed;
}

function getRealtimeSettings() {
  const realtimeConfig = config.Realtime || {};
  const nonNegative = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  return {
    enabled: realtimeConfig.ENABLED !== false,
    debounceMs: nonNegative(realtimeConfig.RESUBMIT_DEBOUNCE_MS, 1500),
    minIntervalMs: nonNegative(realtimeConfig.MIN_RESUBMIT_INTERVAL_MS, 5000),
    pollConnectedMinutes: parsePositiveMinutes(
      realtimeConfig.POLL_MINUTES_CONNECTED,
      30,
    ),
    pollDisconnectedMinutes: parsePositiveMinutes(
      realtimeConfig.POLL_MINUTES_DISCONNECTED,
      5,
    ),
  };
}

// ---------------------------------------------------------------------------
// Offer submission: periodic + event driven, one run at a time per currency
// ---------------------------------------------------------------------------

function getSubmitState(ccy) {
  if (!submitStateByCurrency.has(ccy)) {
    submitStateByCurrency.set(ccy, {
      running: false,
      pending: false,
      timer: null,
      lastRunAt: 0,
    });
  }
  return submitStateByCurrency.get(ccy);
}

async function runSubmit(ccy, reason) {
  const state = getSubmitState(ccy);
  if (state.running) {
    state.pending = true;
    return;
  }

  clearTimeout(state.timer);
  state.timer = null;
  state.running = true;
  try {
    if (reason !== "interval") {
      console.log(`${toTime()}: [${ccy}] Resubmit triggered by ${reason}`);
    }
    await checkAndSubmitOffer({ ccy });
  } catch (error) {
    console.error(`${toTime()}: Failed to submit funding offers (${ccy})`, error);
  } finally {
    state.running = false;
    state.lastRunAt = Date.now();
    if (state.pending) {
      state.pending = false;
      requestSubmit(ccy, "pending");
    }
  }
}

/**
 * Ask for a resubmit soon. Events arriving within the debounce window are merged,
 * and runs are at least MIN_RESUBMIT_INTERVAL_MS apart.
 */
function requestSubmit(ccy, reason) {
  if (!enabledCurrencies().includes(ccy)) {
    return;
  }

  const state = getSubmitState(ccy);
  if (state.running) {
    state.pending = true;
    return;
  }
  if (state.timer) {
    return; // Already scheduled, this event will be handled by that run
  }

  const { debounceMs, minIntervalMs } = getRealtimeSettings();
  const wait = Math.max(
    debounceMs,
    state.lastRunAt + minIntervalMs - Date.now(),
  );
  state.timer = setTimeout(() => {
    state.timer = null;
    runSubmit(ccy, reason);
  }, wait);
}

async function submitOffersForEnabledCurrencies(reason = "interval") {
  await Promise.all(enabledCurrencies().map((ccy) => runSubmit(ccy, reason)));
}

// ---------------------------------------------------------------------------
// Timers
// ---------------------------------------------------------------------------

function clearSchedulerTimer(timerId) {
  if (timerId) {
    clearInterval(timerId);
  }
  return null;
}

function restartSubmitInterval() {
  submitIntervalId = clearSchedulerTimer(submitIntervalId);

  const submitMinutes = getSubmitIntervalMinutes();
  const submitMs = Math.max(1000, Math.floor(submitMinutes * 60 * 1000));
  submitIntervalId = setInterval(() => {
    submitOffersForEnabledCurrencies("interval");
  }, submitMs);

  console.log(
    `${toTime()}: Submit scheduler updated to every ${submitMinutes} minute(s)`,
  );
}

function restartNotifyInterval() {
  notifyIntervalId = clearSchedulerTimer(notifyIntervalId);

  const notifyMinutes = getNotifyIntervalMinutes();
  if (notifyMinutes <= 0) {
    if (notifier) notifier.clear();
    console.log(`${toTime()}: New lending Telegram notification is disabled`);
    return;
  }

  const notifyMs = Math.max(1000, Math.floor(notifyMinutes * 60 * 1000));
  notifyIntervalId = setInterval(() => {
    if (notifier) notifier.flush();
  }, notifyMs);

  console.log(
    `${toTime()}: Lending notify scheduler updated to every ${notifyMinutes} minute(s)`,
  );
}

function restartSyncInterval() {
  syncIntervalId = clearSchedulerTimer(syncIntervalId);

  syncIntervalId = setInterval(() => {
    runScheduledSyncEarning();
  }, 30000);
}

/**
 * Lending polling is the fallback detector: every POLL_MINUTES_DISCONNECTED while the
 * WebSocket is down, and every POLL_MINUTES_CONNECTED as a reconciliation otherwise.
 */
function restartLendingPollTick() {
  pollTickId = clearSchedulerTimer(pollTickId);
  pollTickId = setInterval(() => {
    const settings = getRealtimeSettings();
    const connected = Boolean(realtime && realtime.isConnected());
    const minutes = connected
      ? settings.pollConnectedMinutes
      : settings.pollDisconnectedMinutes;
    if (Date.now() - lastLendingPollAt >= minutes * 60 * 1000) {
      pollLendingEvents();
    }
  }, 60 * 1000);
}

function restartRealtime() {
  const settings = getRealtimeSettings();

  if (!settings.enabled) {
    if (realtime) {
      realtime.stop();
      realtime = null;
      console.log(`${toTime()}: Realtime WebSocket disabled, polling only`);
    }
    return;
  }

  if (realtime) {
    return;
  }

  realtime = startRealtime({
    apiKey: config.API_KEY,
    apiSecret: config.API_SECRET,
    nextNonce: bitfinex.nextNonce,
    runExclusive: bitfinex.runExclusive,
    enabledCurrencies,
    getMinToLend: Strategy.getMinToLend,
  });
}

async function runScheduledSyncEarning() {
  const now = moment().tz(Intl.DateTimeFormat().resolvedOptions().timeZone);
  const hour = moment
    .utc("2025-05-16 01:30")
    .tz(Intl.DateTimeFormat().resolvedOptions().timeZone)
    .hour();
  const minute = now.minute();

  if (now.hour() !== hour || (minute !== 35 && minute !== 40)) {
    return;
  }

  const runKey = `${now.format("YYYY-MM-DD")}-${hour}-${minute}`;
  if (lastSyncRunKey === runKey || isSyncEarning) {
    return;
  }

  lastSyncRunKey = runKey;
  isSyncEarning = true;

  try {
    console.log(`${toTime()}: Sync Earning`);
    await syncEarning();
  } catch (error) {
    console.error(`${toTime()}: Failed to sync earning`, error);
  } finally {
    isSyncEarning = false;
  }
}

function rebuildDynamicSchedulers() {
  restartSubmitInterval();
  restartNotifyInterval();
}

// ---------------------------------------------------------------------------
// Fallback detection by REST polling (emits the same events as the WebSocket)
// ---------------------------------------------------------------------------

async function pollLendingEvents() {
  if (isPollingLending) {
    return;
  }

  isPollingLending = true;
  lastLendingPollAt = Date.now();
  const currencies = enabledCurrencies();
  if (currencies.length === 0) {
    isPollingLending = false;
    return;
  }

  try {
    for (const ccy of currencies) {
      const lastMtsCreate = latestCreditMtsByCurrency.get(ccy);
      const lastIdsAtMts = latestCreditIdsAtMtsByCurrency.get(ccy) || new Set();
      const credits = await bitfinex.getFundingTrades(ccy, lastMtsCreate);
      const lastClosedMts = latestClosedCreditMtsByCurrency.get(ccy);
      const lastClosedIdsAtMts =
        latestClosedCreditIdsAtMtsByCurrency.get(ccy) || new Set();
      const closedCredits = await bitfinex.getFundingCreditHistory(ccy);

      const newCredits = credits.filter((credit) => {
        if (lastMtsCreate == null) {
          return true;
        }

        if (credit.mtsCreate > lastMtsCreate) {
          return true;
        }

        if (credit.mtsCreate < lastMtsCreate) {
          return false;
        }

        return !lastIdsAtMts.has(String(credit.id));
      });

      const newClosedCredits = closedCredits.filter((credit) => {
        const recordTime = Number(credit.time || credit.mtsLastPayout || 0);

        if (lastClosedMts == null) {
          return true;
        }

        if (recordTime > lastClosedMts) {
          return true;
        }

        if (recordTime < lastClosedMts) {
          return false;
        }

        return !lastClosedIdsAtMts.has(String(credit.id));
      });

      if (credits.length > 0) {
        const latestMtsCreate = credits[credits.length - 1].mtsCreate;
        const latestIdsAtMts = new Set(
          credits
            .filter((credit) => credit.mtsCreate === latestMtsCreate)
            .map((credit) => String(credit.id)),
        );

        latestCreditMtsByCurrency.set(ccy, latestMtsCreate);
        latestCreditIdsAtMtsByCurrency.set(ccy, latestIdsAtMts);
      }

      if (closedCredits.length > 0) {
        const sortedClosedCredits = [...closedCredits].sort(
          (a, b) =>
            Number(a.time || a.mtsLastPayout || 0) -
            Number(b.time || b.mtsLastPayout || 0),
        );
        const latestClosedTime = Number(
          sortedClosedCredits[sortedClosedCredits.length - 1].time ||
            sortedClosedCredits[sortedClosedCredits.length - 1].mtsLastPayout ||
            0,
        );
        const latestClosedIdsAtMts = new Set(
          sortedClosedCredits
            .filter(
              (credit) =>
                Number(credit.time || credit.mtsLastPayout || 0) ===
                latestClosedTime,
            )
            .map((credit) => String(credit.id)),
        );

        latestClosedCreditMtsByCurrency.set(ccy, latestClosedTime);
        latestClosedCreditIdsAtMtsByCurrency.set(ccy, latestClosedIdsAtMts);
      }

      if (lastMtsCreate == null && lastClosedMts == null) {
        if (credits.length === 0) {
          latestCreditMtsByCurrency.set(ccy, Date.now());
          latestCreditIdsAtMtsByCurrency.set(ccy, new Set());
        }

        if (closedCredits.length === 0) {
          latestClosedCreditMtsByCurrency.set(ccy, Date.now());
          latestClosedCreditIdsAtMtsByCurrency.set(ccy, new Set());
        }
        continue;
      }

      if (newCredits.length > 0) {
        lendingEvents.emitFilled({
          ccy,
          source: "poll",
          loans: newCredits.map((credit) => ({
            id: credit.id,
            amount: credit.amount,
            rate: credit.rate,
            period: credit.period,
            time: credit.mtsCreate,
          })),
        });
      }

      if (newClosedCredits.length > 0) {
        lendingEvents.emitClosed({
          ccy,
          source: "poll",
          closedLoans: newClosedCredits.map((credit) => ({
            id: credit.id,
            amount: credit.amount,
            rate: credit.rate,
            period: credit.period,
            time: credit.time,
            status: credit.status,
            durationMs: credit.durationMs,
          })),
        });
      }
    }
  } catch (error) {
    console.error(`${toTime()}: Failed to poll lending events`, error);
  } finally {
    isPollingLending = false;
  }
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

function attachEventHandlers() {
  // Auto-reduce recovery reacts to fills directly, independent of Telegram settings
  lendingEvents.on("lending:filled", ({ ccy, loans }) => {
    if (typeof checkAndSubmitOffer.onNewLendingFilled === "function") {
      checkAndSubmitOffer.onNewLendingFilled({ ccy, fillCount: loans.length });
    }
    requestSubmit(ccy, "filled");
  });

  lendingEvents.on("lending:closed", ({ ccy }) => {
    requestSubmit(ccy, "closed");
  });

  lendingEvents.on("funds:changed", ({ ccy, reason }) => {
    requestSubmit(ccy, reason);
  });

  notifier = createLendingNotifier({
    notify: (payload) => telegram.notifyNewLending(payload),
    isEnabled: () => getNotifyIntervalMinutes() > 0,
  });
}

module.exports = () => {
  if (schedulerStarted) {
    return;
  }

  schedulerStarted = true;
  console.log("start scheduler");

  attachEventHandlers();
  rebuildDynamicSchedulers();
  restartSyncInterval();
  restartLendingPollTick();
  submitOffersForEnabledCurrencies("startup");
  pollLendingEvents();
  restartRealtime();

  if (typeof config.onCustomConfigReload === "function") {
    config.onCustomConfigReload(({ changes }) => {
      const changeSections = Array.isArray(changes)
        ? changes.map((change) => change.section)
        : [];
      const shouldRestartDynamicSchedulers = Array.isArray(changes)
        ? changeSections.some(
            (section) =>
              section === "SubmitTime" || section === "LendingNotifyInterval",
          )
        : true;

      if (shouldRestartDynamicSchedulers) {
        rebuildDynamicSchedulers();
      }

      if (!Array.isArray(changes) || changeSections.includes("Realtime")) {
        restartRealtime();
      }
    });
  }
};

module.exports.requestSubmit = requestSubmit;
