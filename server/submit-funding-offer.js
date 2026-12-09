const bitfinext = require("./bitfinex");
const {
  getWallet,
  getCurrentLending,
  getCurrentFundingOffers,
  cancelFundingOffer,
  submitFundingOffer,
} = bitfinext;
const { readableLend, toTime, readableOffer, sleep } = require("./utils");
const Stratege = require("./strategy");
const config = require("./config");

const autoReduceStateByCurrency = new Map();

function clampNumber(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function toFiniteNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function getAutoReduceSettings() {
  const autoReduce = config.AutoReduce || {};
  const strategy = config.Strategy?.splitByRate || {};
  const minToLend = Math.max(toFiniteNumber(strategy.MIN_TO_LEND, 150), 150);

  return {
    enabled: autoReduce.AUTO_REDUCE_RATE === true,
    timeGapMinutes: Math.max(
      1,
      toFiniteNumber(autoReduce.AUTO_REDUCE_TIME_GAP, 60),
    ),
    rateStep: clampNumber(
      toFiniteNumber(autoReduce.AUTO_REDUCE_RATE_STEP, 0.95),
      0.000001,
      1,
    ),
    untilFilled: clampNumber(
      toFiniteNumber(autoReduce.AUTO_REDUCE_UNTIL_FILLED, 0.9),
      0,
      1,
    ),
    // 0.5 means every 2 filled trades approximately undo 1 reduce step
    recoverPerFill: clampNumber(
      toFiniteNumber(autoReduce.AUTO_REDUCE_RECOVER_PER_FILL, 0.5),
      0,
      1,
    ),
    minToLend,
  };
}

function getAutoReduceFactor({
  ccy,
  balance,
  availableBalance,
  currentOfferAmount,
  reservedAmount = 0,
}) {
  const settings = getAutoReduceSettings();
  const AUTO_REDUCE_RATE = settings.enabled;

  if (!AUTO_REDUCE_RATE || balance <= 0) {
    autoReduceStateByCurrency.delete(ccy);
    return 1;
  }

  const AUTO_REDUCE_TIME_GAP_MINUTES = settings.timeGapMinutes;
  const AUTO_REDUCE_RATE_STEP = settings.rateStep;
  const AUTO_REDUCE_UNTIL_FILLED = settings.untilFilled;
  const MIN_TO_LEND = settings.minToLend;

  const shouldHaveUnfilledRatio = Math.max(0, 1 - AUTO_REDUCE_UNTIL_FILLED);
  // The spike reserve is expected to stay unfilled, so it must not trigger auto-reduce
  const unfilledAmount = Math.max(
    0,
    availableBalance + currentOfferAmount - Math.max(0, reservedAmount),
  );
  const effectiveUnfilledAmount = Math.max(0, unfilledAmount - MIN_TO_LEND);
  const unfilledRatio = effectiveUnfilledAmount / balance;
  const lentAmount = Math.max(
    0,
    balance - Math.max(0, availableBalance + currentOfferAmount),
  );

  if (unfilledRatio <= shouldHaveUnfilledRatio) {
    autoReduceStateByCurrency.delete(ccy);
    return 1;
  }

  const now = Date.now();
  const gapMs = Math.max(1, AUTO_REDUCE_TIME_GAP_MINUTES) * 60 * 1000;
  const state = autoReduceStateByCurrency.get(ccy) || {
    reduceFactor: 1,
    lastProgressMts: now,
    lastLentAmount: lentAmount,
  };

  if (lentAmount > state.lastLentAmount + 1e-8) {
    state.lastProgressMts = now;
    state.lastLentAmount = lentAmount;
  }

  const elapsed = now - state.lastProgressMts;
  if (elapsed >= gapMs) {
    state.reduceFactor *= AUTO_REDUCE_RATE_STEP;
    state.lastProgressMts = now;
    state.lastLentAmount = lentAmount;
  }

  autoReduceStateByCurrency.set(ccy, state);
  return state.reduceFactor;
}

function onNewLendingFilled({ ccy, fillCount }) {
  const settings = getAutoReduceSettings();
  if (!settings.enabled) {
    return;
  }

  const count = Math.max(0, Math.floor(Number(fillCount) || 0));
  if (count <= 0) {
    return;
  }

  const state = autoReduceStateByCurrency.get(ccy);
  if (!state) {
    return;
  }

  const recoverPower = count * settings.recoverPerFill;
  const recoverMultiplier = Math.pow(1 / settings.rateStep, recoverPower);
  state.reduceFactor = clampNumber(
    state.reduceFactor * recoverMultiplier,
    0,
    1,
  );
  state.lastProgressMts = Date.now();

  autoReduceStateByCurrency.set(ccy, state);
}

function getAutoReduceStatus(ccy) {
  const autoReduce = config.AutoReduce || {};
  const enabled = autoReduce.AUTO_REDUCE_RATE === true;
  if (!enabled) {
    return { enabled: false };
  }

  const state = autoReduceStateByCurrency.get(ccy);
  const reduceFactor = state ? Number(state.reduceFactor || 1) : 1;

  return {
    enabled: true,
    reduceFactor,
  };
}

function setManualAutoReducePercent({ ccy, percent }) {
  const settings = getAutoReduceSettings();
  if (!settings.enabled) {
    return { ok: false, reason: "disabled" };
  }

  const p = Number(percent);
  if (!Number.isFinite(p) || p > 0 || p < -100) {
    return { ok: false, reason: "invalid_percent" };
  }

  const reduceFactor = clampNumber(1 + p / 100, 0, 1);
  const now = Date.now();
  const state = autoReduceStateByCurrency.get(ccy) || {
    reduceFactor: 1,
    lastProgressMts: now,
    lastLentAmount: 0,
  };

  state.reduceFactor = reduceFactor;
  state.lastProgressMts = now; // reset next reduce countdown
  autoReduceStateByCurrency.set(ccy, state);

  return {
    ok: true,
    reduceFactor,
    percent: (reduceFactor - 1) * 100,
  };
}

async function getFundingOffers(
  ccy,
  avaliableBalance,
  currentOfferAmount,
  currentOfferRateMin,
  options = {},
) {
  return Stratege.splitByRate(
    ccy,
    avaliableBalance,
    currentOfferAmount,
    currentOfferRateMin,
    options,
  ); // You can change the strategy here
}

function getOfferUpdateSettings() {
  const update = config.OfferUpdate || {};
  return {
    rateTolerance: clampNumber(
      toFiniteNumber(update.RATE_TOLERANCE, 0.03),
      0,
      0.5,
    ),
    amountTolerance: clampNumber(
      toFiniteNumber(update.AMOUNT_TOLERANCE, 0.2),
      0,
      10,
    ),
    maxOffersPerLevel: Math.max(
      1,
      Math.floor(toFiniteNumber(update.MAX_OFFERS_PER_LEVEL, 3)),
    ),
  };
}

function relativeDiff(value, base) {
  return Math.abs(value - base) / Math.max(Math.abs(base), 1e-12);
}

/**
 * Group target offers into price levels (same rate & period) and work out the
 * rate tolerance actually used: it is capped below half of the smallest gap
 * between neighbouring levels, so an offer can never be matched to the wrong tier.
 */
function buildTargetLevels(targetOffers, rateTolerance) {
  const levels = [];
  targetOffers.forEach((offer) => {
    const rate = Number(offer.rate);
    const period = Number(offer.period);
    const amount = Math.abs(Number(offer.amount) || 0);
    const existing = levels.find(
      (level) =>
        level.period === period && relativeDiff(rate, level.rate) < 1e-9,
    );
    if (existing) {
      existing.target += amount;
      existing.spike = existing.spike || offer.spike === true;
      return;
    }
    levels.push({
      rate,
      period,
      ccy: offer.ccy,
      spike: offer.spike === true,
      target: amount,
      kept: [],
    });
  });

  const sortedRates = levels.map((level) => level.rate).sort((a, b) => a - b);
  let minGap = Infinity;
  for (let i = 1; i < sortedRates.length; i++) {
    const gap = relativeDiff(sortedRates[i], sortedRates[i - 1]);
    if (gap > 1e-9) {
      minGap = Math.min(minGap, gap);
    }
  }

  return {
    levels,
    effectiveRateTolerance: Math.min(rateTolerance, minGap * 0.45),
  };
}

/**
 * Diff current offers against the target offers.
 * - Offers whose rate is close enough to a target level (same period) are kept,
 *   so they keep their place in the funding book queue.
 * - Offers that match no level, or levels that are heavily over-allocated, are cancelled.
 * Returns the levels (with `need` = amount still to submit) and the offers to cancel.
 */
function planOfferUpdates(
  currentOffers,
  targetOffers,
  { settings, minToLend, availableBalance = 0 },
) {
  const { levels, effectiveRateTolerance } = buildTargetLevels(
    targetOffers,
    settings.rateTolerance,
  );
  const toCancel = [];

  currentOffers.forEach((offer) => {
    const rate = Number(offer.rate);
    const period = Number(offer.period);
    let best = null;
    let bestDiff = Infinity;
    levels.forEach((level) => {
      if (level.period !== period) return;
      const diff = relativeDiff(rate, level.rate);
      if (diff <= effectiveRateTolerance && diff < bestDiff) {
        best = level;
        bestDiff = diff;
      }
    });

    if (best) {
      best.kept.push(offer);
    } else {
      toCancel.push(offer);
    }
  });

  levels.forEach((level) => {
    const keptAmount = level.kept.reduce(
      (sum, offer) => sum + Math.abs(Number(offer.amount) || 0),
      0,
    );
    const overAmount = keptAmount - level.target;
    // The spike offer is resized exactly (it is released to the normal tiers
    // step by step), normal tiers keep a tolerance to protect queue position
    const overLimit = level.spike
      ? minToLend - 1e-8
      : Math.max(level.target * settings.amountTolerance, 2 * minToLend);

    if (
      overAmount > overLimit ||
      level.kept.length > settings.maxOffersPerLevel
    ) {
      // Too much money sitting at this level (e.g. after other tiers got filled),
      // or too many small offers piled up: merge them back into one offer
      toCancel.push(...level.kept);
      level.kept = [];
      level.need = level.target;
    } else {
      level.need = level.target - keptAmount;
    }
  });

  // A level that needs one more offer but is already at the offer limit is merged now
  // (instead of next cycle), but only when there are free funds to actually top it up.
  const freeEstimate =
    Math.max(0, Number(availableBalance) || 0) +
    toCancel.reduce(
      (sum, offer) => sum + Math.abs(Number(offer.amount) || 0),
      0,
    );
  levels.forEach((level) => {
    if (
      freeEstimate >= minToLend &&
      level.need >= minToLend &&
      level.kept.length >= settings.maxOffersPerLevel
    ) {
      toCancel.push(...level.kept);
      level.kept = [];
      level.need = level.target;
    }
    level.count = level.kept.length;
  });

  return { levels, toCancel, effectiveRateTolerance };
}

/**
 * Turn the remaining need of each level into new offers within the free budget.
 * Leftover funds that are too small to fill a level on their own are added to the
 * level with the largest remaining need (at least MIN_TO_LEND per offer).
 */
function allocateNewOffers(levels, budget, minToLend, maxOffersPerLevel = 3) {
  const submissions = [];
  let remaining = Math.floor(Math.max(0, budget));

  const push = (level, amount) => {
    submissions.push({
      amount,
      rate: level.rate,
      period: level.period,
      ccy: level.ccy,
      spike: level.spike,
    });
    level.need -= amount;
    level.count = (level.count || 0) + 1;
    remaining -= amount;
  };

  levels.forEach((level) => {
    if (level.need < minToLend || remaining < minToLend) return;
    let amount = Math.floor(Math.min(level.need, remaining));
    if (remaining - amount > 0 && remaining - amount < minToLend) {
      amount = remaining;
    }
    if (amount >= minToLend) push(level, amount);
  });

  const normalLevels = levels.filter((level) => !level.spike);
  const candidates = normalLevels.length > 0 ? normalLevels : levels;
  while (remaining >= minToLend && candidates.length > 0) {
    // Prefer levels that still have room for another offer
    const withRoom = candidates.filter(
      (level) => (level.count || 0) < maxOffersPerLevel,
    );
    const pool = withRoom.length > 0 ? withRoom : candidates;
    const level = pool.reduce((best, current) =>
      current.need > best.need ? current : best,
    );
    let amount = Math.floor(Math.max(level.need, minToLend));
    amount = Math.min(amount, remaining);
    if (remaining - amount < minToLend) {
      amount = remaining;
    }
    push(level, amount);
  }

  return submissions;
}

function printStatus(balance, lending, offers) {
  console.log("=========================================================");
  const time = toTime();
  console.log(`Time: ${time}`);
  console.log(`Balance: $${balance}`);
  console.log("Status:");
  const items = lending.map((l) => ({
    ...readableLend(l),
    executed: true,
  }));

  offers.forEach((o) => {
    items.push({
      ...readableOffer(o),
      exp: null,
      executed: false,
    });
  });
  if (lending.length) {
    console.table(items);
  }
}

async function syncFundingOffers({
  ccy,
  currentOffers,
  targetOffers,
  availableBalance,
}) {
  const minToLend = Stratege.getMinToLend();
  const settings = getOfferUpdateSettings();
  const { levels, toCancel } = planOfferUpdates(currentOffers, targetOffers, {
    settings,
    minToLend,
    availableBalance,
  });

  const keptCount = levels.reduce((sum, level) => sum + level.kept.length, 0);
  const freeBefore = Math.floor(Math.max(0, availableBalance));
  if (toCancel.length === 0 && freeBefore < minToLend) {
    return; // Nothing to cancel and no free funds to place: keep the queue position
  }

  let cancelledCount = 0;
  for (const offer of toCancel) {
    try {
      await cancelFundingOffer(offer.id);
      cancelledCount++;
    } catch (error) {
      console.error(
        `${toTime()}: Failed to cancel funding offer ${offer.id} (${ccy})`,
        error?.message || error,
      );
    }
  }

  let budget = availableBalance;
  if (cancelledCount > 0) {
    await sleep(1000);
    budget = (await getWallet(ccy)).availableBalance;
  }

  const submissions = allocateNewOffers(
    levels,
    budget,
    minToLend,
    settings.maxOffersPerLevel,
  );
  let submittedCount = 0;
  for (const offer of submissions) {
    try {
      await submitFundingOffer(offer);
      submittedCount++;
      await sleep(500);
    } catch (error) {
      console.error(
        `${toTime()}: Failed to submit funding offer (${ccy})`,
        error?.message || error,
      );
    }
  }

  console.log(
    `${toTime()}: [${ccy}] offers kept ${keptCount}, cancelled ${cancelledCount}, submitted ${submittedCount}`,
  );
}

async function main({ showDetail = false, ccy = "USD" } = {}) {
  try {
    const wallet = await getWallet(ccy);
    const balance = wallet.balance;
    const avaliableBalance = wallet.availableBalance;
    const lending = await getCurrentLending(ccy);
    const currentOffers = await getCurrentFundingOffers(ccy);
    const currentOfferAmount = currentOffers.reduce(
      (sum, offer) => sum + Math.abs(Number(offer.amount || 0)),
      0,
    );
    const currentOfferRateMin = currentOffers.reduce(
      (min, offer) =>
        Math.min(min, Number(offer.rate || Number.POSITIVE_INFINITY)),
      Number.POSITIVE_INFINITY,
    );
    const spike = await Stratege.getSpikePlan({
      ccy,
      balance,
      totalAvailable: avaliableBalance + currentOfferAmount,
      lending,
    });
    const reduceRateFactor = getAutoReduceFactor({
      ccy,
      balance,
      availableBalance: avaliableBalance,
      currentOfferAmount,
      reservedAmount: spike.amount,
    });

    const offers = await getFundingOffers(
      ccy,
      avaliableBalance,
      currentOfferAmount,
      currentOfferRateMin,
      { reduceRateFactor, spike, frr: spike.frr },
    );

    if (offers.length > 0) {
      await syncFundingOffers({
        ccy,
        currentOffers,
        targetOffers: offers,
        availableBalance: avaliableBalance,
      });
    }

    if (showDetail) {
      printStatus(balance, lending, offers);
    }
  } catch (error) {
    console.error(
      `${toTime()}: Failed to submit funding offers for ${ccy}`,
      error,
    );
  }
}

module.exports = main;
module.exports.getAutoReduceStatus = getAutoReduceStatus;
module.exports.onNewLendingFilled = onNewLendingFilled;
module.exports.setManualAutoReducePercent = setManualAutoReducePercent;
module.exports.planOfferUpdates = planOfferUpdates;
module.exports.allocateNewOffers = allocateNewOffers;

if (require.main === module) {
  let ccy = "USD";
  if (process.argv.length > 2 && process.argv[2] === "ust") {
    ccy = "UST";
  }
  main({ showDetail: true, ccy });
}
