const { BitfinexWS } = require("./bitfinex-ws");
const lendingEvents = require("./lending-events");

// Bitfinex WS v2 array layouts (see bfx-api-node-models)
const WALLET = { type: 0, currency: 1, balance: 2, balanceAvailable: 4 };
const FUNDING_TRADE = {
  id: 0,
  symbol: 1,
  mtsCreate: 2,
  offerId: 3,
  amount: 4,
  rate: 5,
  period: 6,
};
const FUNDING_CREDIT = {
  id: 0,
  symbol: 1,
  side: 2,
  mtsCreate: 3,
  mtsUpdate: 4,
  amount: 5,
  status: 7,
  rate: 11,
  period: 12,
  mtsOpening: 13,
  mtsLastPayout: 14,
};
const LENDER_SIDE = 1;

const symbolToCcy = (symbol) =>
  typeof symbol === "string" && symbol.startsWith("f") ? symbol.slice(1) : null;

/**
 * Translate one channel-0 WebSocket message into lending events.
 * Exported separately so it can be tested without a connection.
 */
function handleWsEvent(type, payload, { isEnabled, minToLend }) {
  if (!Array.isArray(payload)) return;

  switch (type) {
    case "wu": {
      // Funding wallet changed: repayment, interest payout, transfer, our own offers...
      const walletType = payload[WALLET.type];
      const ccy = payload[WALLET.currency];
      if (walletType !== "funding" || !isEnabled(ccy)) return;
      const available = payload[WALLET.balanceAvailable];
      // balanceAvailable can be null; only skip when we know nothing can be lent
      if (available != null && Number(available) < minToLend) return;
      lendingEvents.emitFundsChanged({
        ccy,
        reason: "wallet",
        availableBalance: available,
      });
      return;
    }

    case "fte":
    case "ftu": {
      // One of our offers was (partially) taken
      const ccy = symbolToCcy(payload[FUNDING_TRADE.symbol]);
      if (!ccy || !isEnabled(ccy)) return;
      lendingEvents.emitFilled({
        ccy,
        source: "ws",
        loans: [
          {
            id: payload[FUNDING_TRADE.id],
            amount: payload[FUNDING_TRADE.amount],
            rate: payload[FUNDING_TRADE.rate],
            period: payload[FUNDING_TRADE.period],
            time: payload[FUNDING_TRADE.mtsCreate] || Date.now(),
          },
        ],
      });
      return;
    }

    case "fcc": {
      // A lent credit was closed (borrower repaid early or it expired): money is back
      const ccy = symbolToCcy(payload[FUNDING_CREDIT.symbol]);
      if (!ccy || !isEnabled(ccy)) return;
      if (Number(payload[FUNDING_CREDIT.side]) !== LENDER_SIDE) return;
      const mtsOpening = Number(payload[FUNDING_CREDIT.mtsOpening]) || 0;
      const mtsLastPayout = Number(payload[FUNDING_CREDIT.mtsLastPayout]) || 0;
      const mtsUpdate = Number(payload[FUNDING_CREDIT.mtsUpdate]) || 0;
      const closedAt = mtsLastPayout || mtsUpdate || Date.now();
      lendingEvents.emitClosed({
        ccy,
        source: "ws",
        closedLoans: [
          {
            id: payload[FUNDING_CREDIT.id],
            amount: payload[FUNDING_CREDIT.amount],
            rate: payload[FUNDING_CREDIT.rate],
            period: payload[FUNDING_CREDIT.period],
            time: closedAt,
            status: payload[FUNDING_CREDIT.status],
            durationMs:
              mtsOpening > 0 && closedAt > 0
                ? Math.max(0, closedAt - mtsOpening)
                : 0,
          },
        ],
      });
      lendingEvents.emitFundsChanged({ ccy, reason: "credit-closed" });
      return;
    }

    case "flc": {
      // Unused lent funds returned
      const ccy = symbolToCcy(payload[FUNDING_CREDIT.symbol]);
      if (!ccy || !isEnabled(ccy)) return;
      if (Number(payload[FUNDING_CREDIT.side]) !== LENDER_SIDE) return;
      lendingEvents.emitFundsChanged({ ccy, reason: "loan-closed" });
      return;
    }

    default:
      return;
  }
}

/**
 * Start the realtime listener. Returns a controller with stop() / isConnected().
 */
function startRealtime({
  apiKey,
  apiSecret,
  nextNonce,
  runExclusive,
  enabledCurrencies,
  getMinToLend,
  WebSocketImpl,
  logger = console,
}) {
  const client = new BitfinexWS({
    apiKey,
    apiSecret,
    nextNonce,
    runExclusive,
    WebSocketImpl,
    logger,
  });

  const isEnabled = (ccy) => enabledCurrencies().includes(ccy);

  client.on("event", (type, payload) => {
    handleWsEvent(type, payload, { isEnabled, minToLend: getMinToLend() });
  });

  client.on("authenticated", () => {
    // Catch up on anything that happened while disconnected
    enabledCurrencies().forEach((ccy) =>
      lendingEvents.emitFundsChanged({ ccy, reason: "ws-connected" }),
    );
  });

  client.start();

  return {
    client,
    stop: () => client.stop(),
    isConnected: () => client.isAuthenticated(),
  };
}

module.exports = { startRealtime, handleWsEvent };
