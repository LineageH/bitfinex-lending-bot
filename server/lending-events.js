const { EventEmitter } = require("events");

/**
 * Shared event bus between the detectors (WebSocket / REST polling) and the
 * consumers (offer resubmission, auto-reduce recovery, Telegram notifications).
 *
 * Events:
 * - "lending:filled"  { ccy, loans: [{ id, amount, rate, period, time }], source }
 * - "lending:closed"  { ccy, closedLoans: [{ id, amount, rate, period, time, status, durationMs }], source }
 * - "funds:changed"   { ccy, reason, availableBalance }
 *
 * Fills and closed loans are de-duplicated by id, so the WebSocket and the
 * fallback polling can both report the same record without double counting.
 */

const MAX_SEEN_IDS = 5000;
const bus = new EventEmitter();
bus.setMaxListeners(50);

const seenByKind = {
  filled: new Map(),
  closed: new Map(),
};

function markNew(kind, ccy, id) {
  if (id == null) {
    return true;
  }

  const byCcy = seenByKind[kind];
  let entry = byCcy.get(ccy);
  if (!entry) {
    entry = { set: new Set(), order: [] };
    byCcy.set(ccy, entry);
  }

  const key = String(id);
  if (entry.set.has(key)) {
    return false;
  }

  entry.set.add(key);
  entry.order.push(key);
  if (entry.order.length > MAX_SEEN_IDS) {
    entry.set.delete(entry.order.shift());
  }
  return true;
}

function emitFilled({ ccy, loans = [], source = "unknown" }) {
  const fresh = loans.filter((loan) => markNew("filled", ccy, loan.id));
  if (fresh.length > 0) {
    bus.emit("lending:filled", { ccy, loans: fresh, source });
  }
  return fresh.length;
}

function emitClosed({ ccy, closedLoans = [], source = "unknown" }) {
  const fresh = closedLoans.filter((loan) => markNew("closed", ccy, loan.id));
  if (fresh.length > 0) {
    bus.emit("lending:closed", { ccy, closedLoans: fresh, source });
  }
  return fresh.length;
}

function emitFundsChanged({ ccy, reason = "unknown", availableBalance = null }) {
  bus.emit("funds:changed", { ccy, reason, availableBalance });
}

module.exports = {
  on: (...args) => bus.on(...args),
  off: (...args) => bus.off(...args),
  emitFilled,
  emitClosed,
  emitFundsChanged,
};
