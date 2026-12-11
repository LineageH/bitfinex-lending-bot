# Bitfinex Lending Bot

The project is written in node.js.

If you don't have Bitfinex account yet, you may [register here](https://www.bitfinex.com/sign-up?refcode=00xhxk-55).

Forked From [@huaying/bitfinex-lending-bot](https://github.com/huaying/bitfinex-lending-bot) and make the following changes:

- Upgrade to Node.js 22+
- Added a Telegram Bot
- New Strategy
- Auto Reduct Offer Rate by Time
- Remove the React Web
- Remove the Express.js API

## Prerequisite

- Node.js version 22+
- npm / pnpm / yarn

## Installation & Configuration

1. Create an API Key in Bitfinex, please note that need to have the following permissions:

> <b>Margin Funding</b>
> Get funding statuses and info. - On

> Offer, cancel and close funding. - On

> <b>Wallets</b>
> Get wallet balances and addresses. - On

If you don't have a static public IP:

> <b>IP Access restrictions</b>
> Allow access from any IP - On

2. Rename the `.env.example` to `.env` and update the variable in the file

```

API_KEY=xxx # Bitfinex API KEY

API_SECRET=xxx # Bitfinex API SECRET

TELEGRAM_BOT_TOKEN=xxx # Telegram Bot Token, Create from [@BotFather](https://t.me/botfather)

TELEGRAM_CHAT_ID=xxx # Your Telegram UserID, Can check from [@userinfobot](https://t.me/userinfobot)

LEND_USD=false # Lending USD [true/false]

LEND_USDT=true # Lending USDT [true/false]

```

3. Copy `server/custom-config.example.js` to `server/custom-config.js`, you may edit the variable of the lending strategy.

Optional: you can also set `TELEGRAM_LANGUAGE` in `server/custom-config.js` (for example `"zh-TW"`).

Optional: `TELEGRAM_IP_FAMILY` (env or `server/custom-config.js`) picks how the bot connects to Telegram: `ipv4first` (default, IPv4 first and IPv6 only as a fallback, avoids timeouts on hosts with broken IPv6), `ipv4` (IPv4 only) or `auto` (system default).

### Offer strategy notes

- **Keep queue position**: offers are no longer cancelled and re-submitted every cycle. An existing offer is kept while its rate stays within `OfferUpdate.RATE_TOLERANCE` of its tier (same period). Only offers that drift too far, or tiers holding much more than their target, are cancelled; free funds are submitted as new offers.
- **Spike reserve**: `Strategy.splitByRate.SPIKE` keeps `RATIO` of the wallet balance in one high-rate offer (`max(FRR × FRR_MULTIPLIER, MIN_APY)`, `PERIOD` days) to catch funding-rate spikes. Funds already lent at spike rates count toward the reserve, and the reserve is excluded from auto-reduce. Set `ENABLED: false` to turn it off. When every normal fund is lent and only the spike offer is left for `RELEASE_INTERVAL_MINUTES`, `RELEASE_STEP_RATIO` of the reserve is moved to the normal offers; this repeats each time the normal offers are fully lent again, until the whole wallet is lent. The full reserve comes back after the normal offers have had unlent funds for `RECOVER_AFTER_HOURS`. The release state is kept in `server/.spike-state.json`.
- **Realtime (WebSocket)**: with `Realtime.ENABLED` the bot listens to the authenticated Bitfinex WebSocket (`funding` + `wallet` events). When a borrower repays, interest is paid or an offer is taken, offers are re-submitted within seconds instead of waiting for the next `SubmitTime` cycle. Fills also drive the auto-reduce recovery directly, so it works even with Telegram notifications disabled. `LendingNotifyInterval` now only controls how often the Telegram digest is sent. REST polling remains as a fallback (`POLL_MINUTES_DISCONNECTED`) and a reconciliation (`POLL_MINUTES_CONNECTED`). Requires Node.js 22+ (built-in `WebSocket`).

## Choose one of the following method to run the bot:

1. Run by PM2 on Linux / MacOS

```bash
npm install pnpm -g
pnpm install
pnpm install pm2 -g
pm2 startup
pm2 start pnpm --name "bitfinex" -- run start
pm2 save
```

2. Run by PM2 on Windows

```bash
npm install pnpm -g
pnpm install
pnpm install pm2 -g
pnpm install pm2-windows-startup -g
pm2-startup install
pm2 start pnpm --name "bitfinex" -- run start
pm2 save
```

3. Run with Docker

```bash
docker build -t bitfinex-lending-bot .
docker run --name bitfinex-lending-bot bitfinex-lending-bot
```

4. Run with process

```bash
npm install pnpm -g
pnpm install
pnpm run start
```

## Telegram Bot Commands

The Telegram bot uses a small built-in Bot API client (`server/telegram-client.js`, long polling over `node:https`, IPv4 first), so no Telegram library is needed. If `TELEGRAM_BOT_TOKEN` is not set, the lending bot still runs and only Telegram is disabled.

Telegram messages now support English and Traditional Chinese. Set `TELEGRAM_LANGUAGE` to `en` or `zh-TW`.

All commands below are available after the bot is started, and only the configured `TELEGRAM_CHAT_ID` can use them.

```
/summary
Show lending summary (balance, available, provided, offered, effective rate, FRR, earnings)

/earnings
Show earnings details of the last 7 days

/provided
Show provided lending details grouped by period and expiry

/syncearnings
Sync funding earnings from Bitfinex immediately

/setreducerate <0~-100%> [USD|USDT]
Set auto-reduce rate manually. Examples:
/setreducerate -5%
/setreducerate -8 USD
/setreducerate -10% USDT

/submitoffers
Submit funding offers immediately for enabled currencies

/listoffer
List current open funding offers

/historys [USD|USDT]
List recent closed funding history with amount / APY / duration / position pair
```
