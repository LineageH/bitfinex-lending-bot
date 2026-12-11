const { Table } = require("voici.js");
const { TelegramBotClient } = require("./telegram-client");
const moment = require("moment-timezone");
const checkAndSubmitOffer = require("./submit-funding-offer");
const syncEarning = require("./sync-funding-earning");
const { compoundInterest, getLowRate, getFRR } = require("./utils");
const bitfinext = require("./bitfinex");
const config = require("./config");
const db = require("./db");
const { getTelegramI18n } = require("./i18n/telegram");

const client = new TelegramBotClient(config.TELEGRAM_BOT_TOKEN, {
  polling: true,
  ipFamily: config.TELEGRAM_IP_FAMILY,
});
const { t, dateLocale: DATE_LOCALE } = getTelegramI18n(
  config.TELEGRAM_LANGUAGE,
);
let configReloadListenerAttached = false;

// Bitfinex reports lent amounts as negative numbers (funding trades), show them as positive
const formatAmount = (amount) => Math.abs(Number(amount) || 0).toFixed(2);

const toSymbol = (ccy) => (ccy === "USD" ? "USD" : "USDT");
const getEnabledCurrencies = () => [
  ...(config.LEND.USD ? ["USD"] : []),
  ...(config.LEND.USDT ? ["UST"] : []),
];

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function readPathValue(source, path) {
  if (!path || path.startsWith("(")) {
    return source;
  }

  return path.split(".").reduce((acc, key) => {
    if (acc == null) {
      return undefined;
    }
    return acc[key];
  }, source);
}

function stringifyValue(value) {
  if (value === undefined) {
    return "undefined";
  }

  if (value === null) {
    return "null";
  }

  if (typeof value === "string") {
    return value;
  }

  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }

  const json = JSON.stringify(value);
  if (!json) {
    return String(value);
  }
  return json;
}

function formatValueForTelegram(value) {
  const text = stringifyValue(value);
  const shortened = text.length > 120 ? `${text.slice(0, 117)}...` : text;
  return escapeHtml(shortened);
}

function formatReduceRate(ccy) {
  if (typeof checkAndSubmitOffer.getAutoReduceStatus !== "function") {
    return null;
  }

  const status = checkAndSubmitOffer.getAutoReduceStatus(ccy);
  if (!status || !status.enabled) {
    return null;
  }

  const factor = Number(status.reduceFactor || 1);
  const pct = (factor * 100 - 100).toFixed(2);
  return t("autoReduceRateLine", { rate: pct });
}

function formatDuration(durationMs) {
  const totalMinutes = Math.max(0, Math.floor(Number(durationMs || 0) / 60000));
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  const parts = [];

  if (days > 0) {
    parts.push(`${days}d`);
  }
  if (hours > 0) {
    parts.push(`${hours}h`);
  }
  if (minutes > 0 || parts.length === 0) {
    parts.push(`${minutes}m`);
  }

  return parts.join(" ");
}

const login = async () => {
  client.setMyCommands([
    {
      command: "/summary",
      description: t("cmdSummary"),
    },
    {
      command: "/earnings",
      description: t("cmdEarnings"),
    },
    {
      command: "/provided",
      description: t("cmdProvided"),
    },
    {
      command: "/syncearnings",
      description: t("cmdSyncEarnings"),
    },
    {
      command: "/setreducerate",
      description: t("cmdSetReduceRate"),
    },
    { command: "/submitoffers", description: t("cmdSubmitOffers") },
    { command: "/listoffer", description: t("cmdListOffer") },
    { command: "/historys", description: t("cmdHistorys") },
  ]).catch((error) => {
    console.error("[Telegram] Failed to set bot commands:", error.message || error);
  });

  client.onText(/\/summary/, async (msg) => {
    try {
      if (msg.chat.id == config.TELEGRAM_CHAT_ID) {
        const data = await getData();
        for (const d of data) {
          const symbol = toSymbol(d.ccy);
          let summary = `👾 <b>${t("summaryTitle", { symbol })}</b>\n`;
          summary += `${t("balance")} : ${d.balance.toFixed(2)}\n`;
          summary += `${t("available")} : ${d.availableBalance.toFixed(2)}\n`;
          summary += `${t("marketLow")}  : ${d.rate}%\n`;
          summary += `${t("frr")} : ${d.frrRate}%\n`;
          const reduceRateLine = formatReduceRate(d.ccy);
          if (reduceRateLine) {
            summary += `${reduceRateLine}\n`;
          }

          summary += `\n📊 <b>${t("lendingStatus")}</b>\n`;
          summary += `${t("provided")}  : ${d.providedAmount} (${((d.providedAmount / (d.balance || 1)) * 100).toFixed(2)}%)\n`;
          summary += `${t("offered")} : ${d.offersBalance.toFixed(2)}\n`;
          summary += `${t("providedRate")}  : ${d.providedRate || 0}%\n`;
          summary += `${t("effective")} : ${(((d.providedRate || 0) * d.providedAmount) / (d.balance || 1)).toFixed(2)}%\n`;
          summary += `${t("earning30d")} : ${d.totalEarnings} (${t("last30Days")})\n`;
          summary += `${t("lifetime")} : ${d.lifeTimeEarnings} (${t("fromDate", { date: d.fistDate })})\n`;

          await sendMessage(summary, { parse_mode: "HTML" });
        }
      }
    } catch (error) {
      console.error("Error in /summary command:", error);
      await sendMessage(t("summaryError"));
    }
  });

  client.onText(/\/earnings/, async (msg) => {
    if (msg.chat.id == config.TELEGRAM_CHAT_ID) {
      const data = await getData();
      for (const d of data) {
        const symbol = toSymbol(d.ccy);
        let earnings = `💰 <b>${t("earningsTitle", { symbol })}</b>\n\n`;
        earnings +=
          d.earnings
            .map((e) => {
              const date = new Date(e.mts).toLocaleDateString(DATE_LOCALE, {
                month: "short",
                day: "2-digit",
              });
              return `${date}: ${e.amount.toFixed(2)}`;
            })
            .join("\n") + "\n\n";
        await sendMessage(earnings, { parse_mode: "HTML" });
      }
    }
  });

  client.onText(/\/provided/, async (msg) => {
    if (msg.chat.id == config.TELEGRAM_CHAT_ID) {
      const data = await getData();
      for (const d of data) {
        const symbol = toSymbol(d.ccy);
        let provided = `🧾 <b>${t("providedTitle", { symbol })}</b>\n\n`;
        provided += `<pre>${d.tableString}</pre>\n\n`;
        provided += `${t("total")} : ${d.providedAmount}\n`;
        provided += `${t("avgRate")}  : ${d.providedRate}%\n`;
        provided += `${t("remaining")} : ${(d.availableBalance + d.offersBalance).toFixed(2)}\n`;
        provided += `${t("frr")} : ${d.frrRate}%\n`;
        await sendMessage(provided, { parse_mode: "HTML" });
      }
    }
  });

  client.onText(/\/syncearnings/, async (msg) => {
    if (msg.chat.id == config.TELEGRAM_CHAT_ID) {
      syncEarning();
      await sendMessage(t("syncEarningsDone"));
    }
  });

  client.onText(
    /\/setreducerate(?:\s+([^\s]+))?(?:\s+([a-zA-Z]+))?/,
    async (msg, match) => {
      if (msg.chat.id != config.TELEGRAM_CHAT_ID) {
        return;
      }

      const rawPercent = match?.[1]?.trim() ?? "";
      const rawCurrency = match?.[2]?.trim() ?? "";

      if (!rawPercent) {
        await sendMessage(t("setReduceUsage"));
        return;
      }

      const normalizedPercent = rawPercent.endsWith("%")
        ? rawPercent.slice(0, -1)
        : rawPercent;
      const percent = Number(normalizedPercent);
      if (!Number.isFinite(percent) || percent > 0 || percent < -100) {
        await sendMessage(t("setReduceInvalidPercent"));
        return;
      }

      const enabledCurrencies = getEnabledCurrencies();

      let targetCurrencies = enabledCurrencies;
      if (rawCurrency) {
        const input = rawCurrency.toUpperCase();
        if (input === "USD") {
          targetCurrencies = ["USD"];
        } else if (input === "USDT" || input === "UST") {
          targetCurrencies = ["UST"];
        } else {
          await sendMessage(t("setReduceInvalidCurrency"));
          return;
        }
      }

      if (targetCurrencies.length === 0) {
        await sendMessage(t("lendingDisabled"));
        return;
      }

      if (
        typeof checkAndSubmitOffer.setManualAutoReducePercent !== "function"
      ) {
        await sendMessage(t("setReduceAutoDisabled"));
        return;
      }

      const lines = [];
      for (const ccy of targetCurrencies) {
        const result = checkAndSubmitOffer.setManualAutoReducePercent({
          ccy,
          percent,
        });

        if (!result || result.ok !== true) {
          await sendMessage(t("setReduceAutoDisabled"));
          return;
        }

        lines.push(
          t("setReduceUpdatedLine", {
            symbol: toSymbol(ccy),
            rate: result.percent.toFixed(2),
          }),
        );
      }

      const message = `${t("setReduceUpdated")}\n${lines.join("\n")}`;
      await sendMessage(message);
    },
  );

  client.onText(/\/submitoffers/, async (msg) => {
    if (msg.chat.id == config.TELEGRAM_CHAT_ID) {
      await sendMessage(t("submittingOffers"));
      if (config.LEND.USD) await checkAndSubmitOffer();
      if (config.LEND.USDT) await checkAndSubmitOffer({ ccy: "UST" });
      listOpenOffers(msg);
    }
  });

  client.onText(/\/listoffer/, async (msg) => {
    await listOpenOffers(msg);
  });

  client.onText(/\/historys(?:\s+([a-zA-Z]+))?/, async (msg, match) => {
    await listFundingHistory(msg, match?.[1]?.trim() ?? "");
  });

  async function listOpenOffers(msg) {
    try {
      if (msg.chat.id == config.TELEGRAM_CHAT_ID) {
        const currencies = getEnabledCurrencies();

        if (currencies.length === 0) {
          await sendMessage(t("lendingDisabled") + "\n");
          return;
        }

        for (const ccy of currencies) {
          const offers = await bitfinext.getCurrentFundingOffers(ccy);
          const symbol = toSymbol(ccy);

          if (offers.length === 0) {
            let content = `🎯 <b>${t("offersTitle", { symbol })}</b>\n`;
            content += t("noOpenOffers") + "\n";
            await sendMessage(content, { parse_mode: "HTML" });
            continue;
          }

          const total = offers.reduce(
            (acc, offer) => acc + Math.abs(Number(offer.amount) || 0),
            0,
          );

          let content = `🎯 <b>${t("offersTitle", { symbol })}</b>\n`;
          content += `${t("count")} : ${offers.length}\n`;
          content += `${t("total")} : ${total.toFixed(2)}\n`;

          const reduceRateLine = formatReduceRate(ccy);
          if (reduceRateLine) {
            content += `${reduceRateLine}\n\n`;
          }

          content +=
            offers
              .slice(0, 20)
              .map((offer, index) => {
                const rate = (compoundInterest(offer.rate || 0) * 100).toFixed(
                  2,
                );
                return `${index + 1}. ${formatAmount(offer.amount)} @ ${rate}% for ${offer.period}d`;
              })
              .join("\n") + "\n";

          if (offers.length > 20) {
            content += `${t("andMore", { count: offers.length - 20 })}\n`;
          }

          await sendMessage(content, { parse_mode: "HTML" });
        }
      }
    } catch (error) {
      console.error("Error in /listoffer command:", error);
      await sendMessage(t("listOfferError"));
    }
  }

  async function listFundingHistory(msg, rawCurrency = "") {
    try {
      if (msg.chat.id == config.TELEGRAM_CHAT_ID) {
        const enabledCurrencies = getEnabledCurrencies();

        let currencies = enabledCurrencies;
        if (rawCurrency) {
          const input = rawCurrency.toUpperCase();
          if (input === "USD") {
            currencies = ["USD"];
          } else if (input === "USDT" || input === "UST") {
            currencies = ["UST"];
          } else {
            await sendMessage(t("historysUsage"));
            return;
          }
        }

        if (currencies.length === 0) {
          await sendMessage(t("lendingDisabled") + "\n");
          return;
        }

        currencies = currencies.filter((ccy) =>
          enabledCurrencies.includes(ccy),
        );
        if (currencies.length === 0) {
          await sendMessage(t("lendingDisabled") + "\n");
          return;
        }

        for (const ccy of currencies) {
          const histories = await bitfinext.getFundingCreditHistory(ccy);
          const symbol = toSymbol(ccy);

          let content = `🧾 <b>${t("historysTitle", { symbol })}</b>\n`;

          if (histories.length === 0) {
            content += `${t("noFundingHistory")}\n`;
            await sendMessage(content, { parse_mode: "HTML" });
            continue;
          }

          content += "\n";
          content +=
            histories
              .slice(-10)
              .reverse()
              .map((history, index) => {
                const apy = (compoundInterest(history.rate || 0) * 100).toFixed(
                  2,
                );
                const pair = history.positionPair || "-";
                return `${index + 1}. ${formatAmount(history.amount)} @ ${apy}% dur. ${formatDuration(history.durationMs)} for ${pair}`;
              })
              .join("\n") + "\n";

          await sendMessage(content, { parse_mode: "HTML" });
        }
      }
    } catch (error) {
      console.error("Error in /historys command:", error);
      await sendMessage(t("historysError"));
    }
  }

  setupConfigReloadNotification();
};

function setupConfigReloadNotification() {
  if (configReloadListenerAttached) {
    return;
  }

  if (typeof config.onCustomConfigReload !== "function") {
    return;
  }

  config.onCustomConfigReload(async ({ changes }) => {
    if (!Array.isArray(changes) || changes.length === 0) {
      return;
    }

    const lines = [
      `⚙️ <b>${t("configReloadTitle")}</b>`,
      t("configReloadFileLine"),
      "",
    ];

    changes.forEach((change) => {
      const paths = Array.isArray(change.paths) ? change.paths : [];
      const visiblePaths = paths.slice(0, 10);

      lines.push(
        t("configReloadSectionLine", {
          section: change.section,
        }),
      );

      visiblePaths.forEach((path) => {
        const oldValue = readPathValue(change.before, path);
        const newValue = readPathValue(change.after, path);

        lines.push(
          t("configReloadValueLine", {
            path,
            old: formatValueForTelegram(oldValue),
            new: formatValueForTelegram(newValue),
          }),
        );
      });

      if (paths.length > visiblePaths.length) {
        lines.push(
          t("configReloadAndMorePaths", {
            count: paths.length - visiblePaths.length,
          }),
        );
      }
    });

    try {
      await sendMessage(lines.join("\n"), { parse_mode: "HTML" });
    } catch (error) {
      console.error(
        "Failed to send config reload Telegram notification",
        error,
      );
    }
  });

  configReloadListenerAttached = true;
}

const sendMessage = async (msg, options = {}) => {
  return await client.sendMessage(config.TELEGRAM_CHAT_ID, msg, options);
};

const notifyNewLending = async ({ ccy, loans = [], closedLoans = [] }) => {
  if (loans.length === 0 && closedLoans.length === 0) {
    return;
  }

  const symbol = toSymbol(ccy);
  const total = loans.reduce(
    (acc, loan) => acc + Math.abs(Number(loan.amount) || 0),
    0,
  );

  let message = `📊 <b>${t("lendingStatus")}</b>\n`;

  try {
    const statusData = await getDataByCurrency(ccy);
    message += `${t("balance")} : ${statusData.balance.toFixed(2)}\n`;
    message += `${t("provided")}  : ${statusData.providedAmount} (${((statusData.providedAmount / (statusData.balance || 1)) * 100).toFixed(2)}%)\n`;
    message += `${t("providedRate")}  : ${statusData.providedRate || 0}%\n`;
    message += `${t("effective")} : ${(((statusData.providedRate || 0) * statusData.providedAmount) / (statusData.balance || 1)).toFixed(2)}%\n`;

    const reduceRateLine = formatReduceRate(ccy);
    if (reduceRateLine) {
      message += `${reduceRateLine}\n`;
    }
  } catch (error) {
    console.error(
      "Error while appending lending status in notifyNewLending:",
      error,
    );
  }

  if (loans.length > 0) {
    message += `\n🔥 <b>${t("newTransactionsTitle", { symbol, count: loans.length })}</b>\n`;

    message +=
      loans
        .slice(0, 10)
        .map((loan, index) => {
          const rate = (compoundInterest(loan.rate || 0) * 100).toFixed(2);
          return `${index + 1}. ${formatAmount(loan.amount)} @ ${rate}% for ${loan.period}d`;
        })
        .join("\n") + "\n";

    if (loans.length > 10) {
      message += `${t("andMore", { count: loans.length - 10 })}\n`;
    }
  }

  if (closedLoans.length > 0) {
    message += `\n✅ <b>${t("closedTransactionsTitle", {
      symbol,
      count: closedLoans.length,
    })}</b>\n`;

    message +=
      closedLoans
        .slice(0, 10)
        .map((loan, index) => {
          const rate = (compoundInterest(loan.rate || 0) * 100).toFixed(2);
          return `${index + 1}. ${formatAmount(loan.amount)} @ ${rate}% for ${loan.period}d (${t("loanDuration")}: ${formatDuration(loan.durationMs)})`;
        })
        .join("\n") + "\n";

    if (closedLoans.length > 10) {
      message += `${t("andMore", { count: closedLoans.length - 10 })}\n`;
    }
  }
  await sendMessage(message, { parse_mode: "HTML" });
};

module.exports = {
  login,
  notifyNewLending,
};

async function getDataByCurrency(ccy) {
  const wallet = await bitfinext.getWallet(ccy); // get balance and available balance of the funding wallet
  const balance = wallet.balance;
  const availableBalance = wallet.availableBalance;
  const lending = (await bitfinext.getCurrentLending(ccy)).map((l) => ({
    amount: Math.round(Number(l.amount)),
    period: l.period,
    rate: (compoundInterest(l.rate) * 100).toFixed(2),
    exp: l.time + l.period * 86400000,
    fromNow: moment(l.time + l.period * 86400000).fromNow(),
  })); // get current provided lending

  const acc = {};
  lending.forEach((l) => {
    const key = l.period + l.fromNow;
    if (!(key in acc)) {
      acc[key] = l;
      acc[key].count = 1;
    } else {
      acc[key].amount += l.amount;
      acc[key].rate = (
        (Number(acc[key].rate) * acc[key].amount + Number(l.rate) * l.amount) /
        (acc[key].amount + l.amount)
      ).toFixed(2);
      acc[key].count++;
    }
  }); // group by period and time
  const reducedLending = Object.values(acc);
  reducedLending.sort((a, b) => {
    return a.exp - b.exp || a.period - b.period;
  });

  const tableConfig = {
    padding: {
      size: 1,
    },
    header: {
      include: ["amount", "period", "rate", "count", "fromNow"],
      displayNames: {
        amount: t("tableAmount"),
        period: t("tablePeriod"),
        rate: t("tableRate"),
        count: t("tableCount"),
        fromNow: t("tableExpires"),
      },
    },
  };

  const table = new Table(reducedLending, tableConfig);
  const tableString = table.toPlainString();

  const { total, interest } = reducedLending.reduce(
    ({ total, interest }, l) => ({
      total: total + l.amount,
      interest: interest + l.amount * l.rate,
    }),
    { total: 0, interest: 0 },
  );
  const providedRate =
    total > 0 && Number.isFinite(interest / total)
      ? (interest / total).toFixed(2)
      : "0"; // interest rate of provided lending
  const providedAmount = total.toFixed(2); // total amount of provided lending
  const offersBalance = balance - availableBalance - providedAmount; // total amount of open offers
  const rate = (compoundInterest(await getLowRate(ccy)) * 100).toFixed(2); // interest rate of the lowest public offer

  const frrRate = (compoundInterest(await getFRR(ccy)) * 100).toFixed(2); // interest rate of the FRR

  // take only recently 30 days
  const day30diff = 30 * 24 * 3600 * 1000;
  const day30ago = Date.now() - day30diff;
  const earnings30 = await db.earnings
    .find({
      mts: { $gt: day30ago },
      currency: ccy,
    })
    .sort({ _id: -1 });

  const totalEarnings = earnings30
    .reduce((sum, e) => sum + e.amount, 0)
    .toFixed(2); // total earnings of the last 30 days

  const day7diff = 7 * 24 * 3600 * 1000;
  const day7ago = Date.now() - day7diff;
  const earnings = await db.earnings
    .find({
      mts: { $gt: day7ago },
      currency: ccy,
    })
    .sort({ _id: -1 });

  const lifeEarnings = await db.earnings
    .find({ currency: ccy })
    .sort({ _id: -1 });
  const lifeTimeEarnings = lifeEarnings.reduce((sum, e) => sum + e.amount, 0);
  const lastRecord = lifeEarnings[lifeEarnings.length - 1];
  const fistDate = lastRecord
    ? new Date(lastRecord.mts).toLocaleDateString(DATE_LOCALE, {
        month: "short",
        day: "2-digit",
        year: "2-digit",
      })
    : "";

  return {
    ccy,
    balance,
    availableBalance,
    providedAmount,
    offersBalance,
    earnings,
    totalEarnings,
    providedRate,
    rate,
    frrRate,
    tableString,
    lifeTimeEarnings: lifeTimeEarnings.toFixed(2),
    fistDate,
  };
}

async function getData() {
  if (!config.LEND.USD && !config.LEND.USDT) {
    return [];
  }

  const data = [];
  for (const ccy of getEnabledCurrencies()) {
    data.push(await getDataByCurrency(ccy));
  }
  return data;
}
