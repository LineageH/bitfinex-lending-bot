const lendingEvents = require("./lending-events");

/**
 * Collects lending events and sends them to Telegram as a digest.
 * Detection happens in real time (WebSocket / polling); this module only decides
 * when to tell the user, so turning notifications off no longer affects trading logic.
 */
function createLendingNotifier({ notify, isEnabled = () => true }) {
  const pendingByCcy = new Map();
  let flushing = false;

  const bucket = (ccy) => {
    if (!pendingByCcy.has(ccy)) {
      pendingByCcy.set(ccy, { loans: [], closedLoans: [] });
    }
    return pendingByCcy.get(ccy);
  };

  const onFilled = ({ ccy, loans }) => {
    if (!isEnabled()) return;
    bucket(ccy).loans.push(...loans);
  };

  const onClosed = ({ ccy, closedLoans }) => {
    if (!isEnabled()) return;
    bucket(ccy).closedLoans.push(...closedLoans);
  };

  lendingEvents.on("lending:filled", onFilled);
  lendingEvents.on("lending:closed", onClosed);

  async function flush() {
    if (flushing) return;
    flushing = true;
    try {
      for (const [ccy, pending] of Array.from(pendingByCcy.entries())) {
        if (pending.loans.length === 0 && pending.closedLoans.length === 0) {
          continue;
        }
        pendingByCcy.delete(ccy);
        const byTime = (a, b) => Number(a.time || 0) - Number(b.time || 0);
        try {
          await notify({
            ccy,
            loans: pending.loans.sort(byTime),
            closedLoans: pending.closedLoans.sort(byTime),
          });
        } catch (error) {
          console.error(`Failed to send lending notification (${ccy})`, error);
        }
      }
    } finally {
      flushing = false;
    }
  }

  function clear() {
    pendingByCcy.clear();
  }

  function stop() {
    lendingEvents.off("lending:filled", onFilled);
    lendingEvents.off("lending:closed", onClosed);
  }

  return { flush, clear, stop };
}

module.exports = { createLendingNotifier };
