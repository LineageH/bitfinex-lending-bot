module.exports = {
  SubmitTime: 5, // The time gap to submit the funding offer (in minutes)
  LendingNotifyInterval: 30, // Send a Telegram digest of new / closed lending every N minutes, set 0 to disable (detection itself is real-time)
  TELEGRAM_LANGUAGE: "en", // Telegram message language: en or zh-TW
  TELEGRAM_IP_FAMILY: "ipv4first", // Telegram connection: ipv4first (IPv4, IPv6 as fallback), ipv4 (IPv4 only) or auto (system default)
  BITFINEX_REQUEST_INTERVAL_MS: 200, // Minimum gap between Bitfinex API requests
  Strategy: {
    // The default strategy is splitByRate, you need to edit the code in server/submit-funding-offer.js to change the strategy
    splitByRate: {
      MIN_TO_LEND: 160, // The minimum amount to lend (Bitfinex API minimum offer size is 150 USD)
      MIN_APY: 0.05, // 0.05 = 5%, if the minimum APY is not met, the bot will not lend
      FRR_FACTOR: 0.95, // Offers rate = FRR * FRR_FACTOR * TIER_RATE_MULTIPLIERS
      TIER_RATE_MULTIPLIERS: [1.0, 1.04, 1.09, 1.14, 1.19, 1.25, 1.35, 1.45], // The multiplier for each tier to determine the offer rate
      TIER_WEIGHTS: [1.0, 1.5, 2.0, 2.5, 2.5, 2.0, 1.5, 1.0], // The weight for each tier
      SPIKE: {
        // Keep part of the funds in a high-rate offer to catch funding-rate spikes
        ENABLED: true,
        RATIO: 0.15, // 0.15 = 15% of the wallet balance (minus what is already lent at spike rates)
        FRR_MULTIPLIER: 3, // Spike rate = max(FRR * FRR_MULTIPLIER, MIN_APY)
        MIN_APY: 0.3, // 0.3 = 30%, the lowest APY for the spike offer
        PERIOD: 120, // Lending period of the spike offer (2 ~ 120 days)
        // When all normal funds are lent, give the spike funds back to the normal offers step by step:
        RELEASE_STEP_RATIO: 0.25, // 0.25 = release 25% of the reserve per step (0 = never release)
        RELEASE_INTERVAL_MINUTES: 30, // Normal funds must stay fully lent this long before each step
        RECOVER_AFTER_HOURS: 24, // Rebuild the full reserve after normal offers stay unfilled this long
      },
    },
  },
  AutoReduce: {
    AUTO_REDUCE_RATE: true, // Whether to automatically reduce the offer rate when no offer filled after some time
    AUTO_REDUCE_TIME_GAP: 60, // The time gap to reduce the offer rate (in minutes)
    AUTO_REDUCE_RATE_STEP: 0.95, // The reduction step of the offer rate, 0.95 means reducing 5% each time
    AUTO_REDUCE_UNTIL_FILLED: 0.9, // Stop reducing after this wallet ratio is lent out, 0.9 means 90% lent
    AUTO_REDUCE_RECOVER_PER_FILL: 0.5, // Recover reduceFactor by fills: every 2 fills approximately undo 1 reduce step
  },
  OfferUpdate: {
    // Keep existing offers (and their queue position) when they are close enough to the target
    RATE_TOLERANCE: 0.02, // 0.02 = 2%, auto-capped below half of the gap between tiers
    AMOUNT_TOLERANCE: 0.2, // Rebalance a tier only when it holds 20% (and at least 2x MIN_TO_LEND) more than its target
    MAX_OFFERS_PER_LEVEL: 3, // Merge a tier back into one offer when it is split into more offers than this
  },
  Realtime: {
    // Listen to Bitfinex WebSocket wallet / funding events and re-submit offers within seconds
    // (e.g. right after a borrower repays early). Needs Node.js 22+. Polling stays as a fallback.
    ENABLED: true,
    RESUBMIT_DEBOUNCE_MS: 1500, // Merge events arriving within this window into one resubmit
    MIN_RESUBMIT_INTERVAL_MS: 5000, // Minimum gap between two event-triggered resubmits
    POLL_MINUTES_CONNECTED: 30, // REST polling for fills / closed loans while WebSocket is connected (reconciliation)
    POLL_MINUTES_DISCONNECTED: 5, // REST polling while WebSocket is down
  },
  Period: {
    PERIOD_MAP: [
      [0.3, 60],
      [0.25, 30],
      [0.2, 10],
      [0.15, 5],
      [0.12, 3],
    ],
  }, // The lending period of the funding offer [APY, Days]
};
