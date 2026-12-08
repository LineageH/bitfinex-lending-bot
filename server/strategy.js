const { getPeriod, compoundInterest, getFRR } = require("./utils");
const config = require("./config");

const MIN_PERIOD_DAYS = 2;
const MAX_PERIOD_DAYS = 120;
// A lent credit counts as "spike-filled" when its rate is at least this
// fraction of the current spike rate (FRR moves after the loan was taken).
const SPIKE_FILLED_RATE_RATIO = 0.9;

function toFiniteNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clampNumber(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function apyToDailyRate(apy) {
  return Math.pow(1 + apy, 1 / 365) - 1;
}

function getMinToLend() {
  const CONFIG = config.Strategy?.splitByRate || {};
  return Math.max(toFiniteNumber(CONFIG.MIN_TO_LEND, 150), 150);
}

function getSpikeSettings() {
  const SPIKE = config.Strategy?.splitByRate?.SPIKE || {};
  return {
    enabled: SPIKE.ENABLED !== false,
    ratio: clampNumber(toFiniteNumber(SPIKE.RATIO, 0.15), 0, 0.9),
    frrMultiplier: Math.max(1, toFiniteNumber(SPIKE.FRR_MULTIPLIER, 3)),
    minApy: Math.max(0, toFiniteNumber(SPIKE.MIN_APY, 0.3)),
    period: clampNumber(
      Math.round(toFiniteNumber(SPIKE.PERIOD, MAX_PERIOD_DAYS)),
      MIN_PERIOD_DAYS,
      MAX_PERIOD_DAYS,
    ),
  };
}

/**
 * Decide how much of the funds should be parked in a high-rate "spike" offer
 * that waits for funding-rate spikes (liquidation cascades, volatile markets).
 *
 * The reserve is SPIKE.RATIO of the whole wallet balance, minus whatever is
 * already lent out at spike-level rates. It has priority over the normal tiers.
 */
async function getSpikePlan({
  ccy,
  balance,
  totalAvailable,
  lending = [],
  frr,
}) {
  const settings = getSpikeSettings();
  const minToLend = getMinToLend();
  const plan = {
    amount: 0,
    rate: 0,
    period: settings.period,
    lentAmount: 0,
    frr,
  };

  if (!settings.enabled || settings.ratio <= 0 || !(balance > 0)) {
    return plan;
  }

  if (plan.frr == null) {
    plan.frr = await getFRR(ccy);
  }

  plan.rate = Math.max(
    plan.frr * settings.frrMultiplier,
    apyToDailyRate(settings.minApy),
  );

  const filledThreshold = plan.rate * SPIKE_FILLED_RATE_RATIO;
  plan.lentAmount = lending
    .filter((l) => Number(l.rate) >= filledThreshold)
    .reduce((sum, l) => sum + Math.abs(Number(l.amount) || 0), 0);

  const free = Math.max(0, Number(totalAvailable) || 0);
  const target = Math.max(0, balance * settings.ratio - plan.lentAmount);
  let amount = Math.min(target, free);

  if (amount < minToLend) {
    amount = 0;
  } else if (free - amount > 0 && free - amount < minToLend) {
    // The remainder is too small for a normal offer, keep it in the spike offer
    amount = free;
  }

  plan.amount = Math.floor(amount);
  return plan;
}

const splitByRate = async (
  ccy,
  availableBalance,
  currentOfferAmount,
  currentOfferRateMin,
  options = {},
) => {
  const strategyConfig = config.Strategy || {};
  const CONFIG = strategyConfig.splitByRate || {};
  const MIN_TO_LEND = getMinToLend();
  const MIN_APY = CONFIG.MIN_APY || 0.1;
  const FRR_FACTOR = CONFIG.FRR_FACTOR || 0.95;
  const TIER_RATE_MULTIPLIERS = CONFIG.TIER_RATE_MULTIPLIERS || [
    1.0, 1.04, 1.09, 1.14, 1.19, 1.25, 1.35, 1.45,
  ];
  const TIER_WEIGHTS = CONFIG.TIER_WEIGHTS || [
    1.0, 1.5, 2.0, 2.5, 2.5, 2.0, 1.5, 1.0,
  ];

  const offers = [];
  let i = 0;

  const frr = options.frr != null ? options.frr : await getFRR(ccy);
  const minDailyRate = apyToDailyRate(MIN_APY);
  let baseRate = frr * FRR_FACTOR;
  if (compoundInterest(baseRate) < MIN_APY) {
    baseRate = minDailyRate;
  }

  const reduceRateFactor = Number(options.reduceRateFactor || 1);
  if (Number.isFinite(reduceRateFactor) && reduceRateFactor > 0) {
    baseRate *= reduceRateFactor;
  }
  if (baseRate < minDailyRate) {
    baseRate = minDailyRate;
  }

  if (TIER_RATE_MULTIPLIERS.length < TIER_WEIGHTS.length) {
    console.warn(
      `The length of TIER_RATE_MULTIPLIERS is less than TIER_WEIGHTS, the first multiplier will be used for the remaining tiers`,
    );
  }

  if (currentOfferRateMin == baseRate && availableBalance < MIN_TO_LEND) {
    return [];
  }

  const spike =
    options.spike && Number(options.spike.amount) >= MIN_TO_LEND
      ? options.spike
      : null;

  let amount;
  let rate;

  // Spike reserve is taken out first, the rest goes to the normal tiers
  const totalBalance = Math.max(
    0,
    availableBalance + currentOfferAmount - (spike ? spike.amount : 0),
  );
  let reminingBalance = totalBalance;
  const WEIGHT_SUM = TIER_WEIGHTS.reduce((a, b) => a + b, 0);

  while (reminingBalance >= MIN_TO_LEND) {
    amount = Math.min(
      reminingBalance,
      Math.max(MIN_TO_LEND, totalBalance * (TIER_WEIGHTS[i] / WEIGHT_SUM)),
    );
    amount = Math.floor(amount);
    reminingBalance -= amount;
    if (reminingBalance < MIN_TO_LEND && Math.floor(reminingBalance) > 0) {
      amount += reminingBalance;
      amount = Math.floor(amount);
      reminingBalance = 0;
    }
    if (amount < MIN_TO_LEND) break;
    rate = baseRate * (TIER_RATE_MULTIPLIERS[i] || TIER_RATE_MULTIPLIERS[0]);
    if (rate < baseRate) rate = baseRate;

    offers.push({
      amount,
      rate,
      period: getPeriod(rate),
      ccy,
    });
    i++;
  }

  if (spike) {
    offers.push({
      amount: Math.floor(spike.amount),
      rate: spike.rate,
      period: spike.period,
      ccy,
      spike: true,
    });
  }

  return offers;
};

module.exports = {
  splitByRate,
  getSpikePlan,
  getSpikeSettings,
  getMinToLend,
};
