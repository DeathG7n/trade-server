/* eslint-disable no-undef */
import WebSocket from "ws";
import express from "express";
import cors from "cors";
import axios from "axios";
import { MongoClient } from "mongodb";
import dotenv from "dotenv";

import {
  calculateEMA,
  getTrend,
  anyOfLastFourBeyondPrice,
  countTrendChanges,
  calculateHeikinAshi,
  strongHaEntry,
  closedNearPrice,
  calculateATR,
  deepPullbackToEma,
} from "./util.js";

dotenv.config();

const app = express();

let ws = null;
let reconnectTimer = null;
let reconnectAttempts = 0;
let intentionalClose = false;
let pingTimer = null;
let lastActivityAt = 0; // any server message counts as alive
const PING_INTERVAL_MS = 30000; // Deriv keep-alive: send { ping: 1 }
const STALE_CONNECTION_MS = 90000; // only force-close if fully silent
const RECONNECT_MIN_GAP_MS = 15000; // avoid tight reconnect loops
let lastReconnectScheduledAt = 0;
let connecting = false; // prevent concurrent connectWebSocket

const API_TOKEN = process.env.API_TOKEN;
const BOT_TOKEN = process.env.BOT_TOKEN;
const CHAT_ID = process.env.CHAT_ID;
const APP_ID = process.env.APP_ID;
const ACCOUNT_ID = process.env.ACCOUNT_ID;
const uri = process.env.MONGODB_URI;

const client = new MongoClient(uri);

let positions = [];
let amount = null;
let balance = null;
let now = new Date();
let connection = false;
let authorized = false;
let portfolioSynced = false;
let lastBalance = null;

// Strategy: single pair 30m → 1m
// HTF (normal candles): EMA 21 / EMA 50 trend
//   - pullback: current OR previous 30m bar extreme at least trunc(2×1m ATR)
//     away from EMA 50 (up: ema-low, down: high-ema) — not a shallow touch
//   - skip NEW entries if >1 EMA trend flip in last 15 closed 30m bars (ranging filter)
//   - opposite EMA21/50 trend closes open multipliers on that symbol
// LTF (1m): entries only on a NEW 1m candle
//   - strong Heikin Ashi entry in HTF direction (strongHaEntry)
//   - any of last 4 ×1m bars on trend side of current HTF EMA 50
//   - previous 1m bar closed near HTF EMA 50 (within 2×1m ATR)
// Maximum ONE open trade (or in-flight proposal) per symbol
// portion = 4, RR = 1:5

const PAIRS = [
  {
    id: "30m_1m",
    htf: 1800,
    ltf: 60,
    emaFast: 21,
    emaSlow: 50,
    portion: 2,
    rr: 2.5,
  },
];

const ALL_TFS = [...new Set(PAIRS.flatMap((p) => [p.htf, p.ltf]))];
const HISTORY_RESYNC_MS = 15 * 60 * 1000;
const HISTORY_PENDING_TIMEOUT_MS = 45 * 1000; // unblock if history never returns
const PENDING_TRADE_TIMEOUT_MS = 45 * 1000; // clear stuck PROPOSAL/BUY pending
const MIN_LTF_BARS = 30; // enough bars for HA / entry patterns
const TREND_CHANGE_LOOKBACK = 15; // HTF closed bars for ranging check
const MAX_TREND_CHANGES = 1; // block entries if more flips than this
const subscribedContracts = new Set();
const contractStates = new Map();
const pendingTrades = new Map(); // key: `${symbol}::${pairId}`

function pairKey(symbol, pairId) {
  return `${symbol}::${pairId}`;
}

// function getPairById(pairId) {
//   return PAIRS.find((p) => p.id === pairId) || null;
// }

function emptySeries() {
  return {
    close: [],
    open: [],
    high: [],
    low: [],
    openTime: 0,
    historyPending: false,
    historyPendingSince: 0,
    lastHistoryAt: 0,
  };
}

/** If history has been pending too long, clear the flag so trading can resume */
function clearStaleHistoryPending(series) {
  if (
    series?.historyPending &&
    series.historyPendingSince &&
    Date.now() - series.historyPendingSince > HISTORY_PENDING_TIMEOUT_MS
  ) {
    console.warn("⚠️ historyPending timed out — clearing flag");
    series.historyPending = false;
    series.historyPendingSince = 0;
  }
}

/** Drop PROPOSAL/BUY pending rows older than PENDING_TRADE_TIMEOUT_MS */
function clearStalePendingTrades() {
  const now = Date.now();
  for (const [key, meta] of pendingTrades.entries()) {
    const age = now - (meta.updatedAt || 0);
    if (
      age > PENDING_TRADE_TIMEOUT_MS &&
      (meta.state === "PROPOSAL_PENDING" || meta.state === "BUY_PENDING")
    ) {
      console.warn(
        `⚠️ Stale pending ${meta.symbol} [${meta.pairId}] (${meta.state}) — clearing with a key of ${key}`,
      );
      clearPairPending(meta.symbol, meta.pairId);
    }
  }
}

function subscribeCandles(symbol, granularity) {
  send({
    ticks_history: symbol,
    style: "candles",
    count: 500,
    granularity,
    end: "latest",
    subscribe: 1,
  });
  console.log(`📡 Subscribed ${symbol} granularity=${granularity}`);
}

const symbols = [
  // "stpRNG",
  // "stpRNG2",
  // "stpRNG3",
  // "stpRNG4",
  // "stpRNG5",
  // "1HZ10V",
  // "R_10",
  // "1HZ15V",
  // "1HZ25V",
  // "R_25",
  // "1HZ30V",
  // "1HZ50V",
  // "R_50",
  "1HZ75V",
  // "R_75",
  // "1HZ90V",
  // "1HZ100V",
  // "R_100",
  // "JD10",
  // "JD25",
  // "JD50",
  // "JD75",
  // "JD100",
];

const tradeSymbols = [
  "stpRNG",
  "stpRNG2",
  "stpRNG3",
  "stpRNG4",
  "stpRNG5",
  "1HZ10V",
  "R_10",
  "1HZ15V",
  "1HZ25V",
  "R_25",
  "1HZ30V",
  "1HZ50V",
  "R_50",
  "1HZ75V",
  "R_75",
  "1HZ90V",
  "1HZ100V",
  "R_100",
  "JD10",
  "JD25",
  "JD50",
  "JD75",
  "JD100",
];

const alertSymbols = [
  // "stpRNG",
  // "stpRNG2",
  // "stpRNG3",
  // "stpRNG4",
  // "stpRNG5",
  // "1HZ10V",
  // "R_10",
  // "1HZ25V",
  // "R_25",
  // "1HZ50V",
  // "R_50",
  "1HZ75V",
  // "R_75",
  // "1HZ100V",
  // "R_100",
  // "JD10",
  // "JD25",
  // "JD50",
  // "JD75",
];

const marketData = {};

symbols.forEach((symbol) => {
  const series = {};
  for (const tf of ALL_TFS) {
    series[tf] = emptySeries();
  }
  marketData[symbol] = {
    series,
    multiplier_range: [],
    pairStates: Object.fromEntries(PAIRS.map((p) => [p.id, "IDLE"])),
    canAlert: true,
  };
});

app.use(cors());

app.get("/", (req, res) => {
  res.json("Hi");
});

app.listen(3000, () => {
  console.log("Server is running");
});

function send(message) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    console.log("⚠️ Cannot send message: WebSocket is not open");
    return false;
  }

  try {
    ws.send(JSON.stringify(message));
    return true;
  } catch (error) {
    console.error("❌ WebSocket send error:", error.message);
    return false;
  }
}

const sendMessage = async (message) => {
  try {
    const url = `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`;

    await axios.post(url, {
      chat_id: CHAT_ID,
      text: message,
    });

    console.log("Message sent successfully!");
  } catch (error) {
    console.error(
      "Error sending message:",
      error.response?.data || error?.message,
    );
  }
};

function getContractState(contractId) {
  return contractStates.get(contractId);
}

function setContractState(contractId, state, extra = {}) {
  if (!contractId) return;

  const current = contractStates.get(contractId) || {};

  contractStates.set(contractId, {
    ...current,
    state,
    ...extra,
    updatedAt: Date.now(),
  });

  console.log(`🔄 Contract ${contractId} state -> ${state}`);
}

function deleteContractState(contractId) {
  if (!contractId) return;

  contractStates.delete(contractId);
}

function setPairPending(symbol, pairId, state, proposalId = null) {
  const md = marketData[symbol];
  if (!md || !pairId) return;
  if (!md.pairStates) md.pairStates = {};
  md.pairStates[pairId] = state;
  pendingTrades.set(pairKey(symbol, pairId), {
    symbol,
    pairId,
    state,
    proposalId,
    updatedAt: Date.now(),
  });
  console.log(`🔄 ${symbol} [${pairId}] state -> ${state}`);
}

function clearPairPending(symbol, pairId) {
  const md = marketData[symbol];
  if (!md || !pairId) return;
  if (!md.pairStates) md.pairStates = {};
  md.pairStates[pairId] = "IDLE";
  pendingTrades.delete(pairKey(symbol, pairId));
  console.log(`🔄 ${symbol} [${pairId}] state -> IDLE`);
}

// function isPairPending(symbol, pairId) {
//   const meta = pendingTrades.get(pairKey(symbol, pairId));
//   return (
//     !!meta &&
//     (meta.state === "PROPOSAL_PENDING" || meta.state === "BUY_PENDING")
//   );
// }

function findPairPendingProposal(symbol) {
  for (const meta of pendingTrades.values()) {
    if (
      meta.symbol === symbol &&
      (meta.state === "PROPOSAL_PENDING" || meta.state === "BUY_PENDING")
    ) {
      return meta;
    }
  }
  return null;
}

/** Max one open multiplier per symbol (any pair / direction) */
function hasOpenForSymbol(symbol) {
  return positions.some(
    (p) => p?.name === symbol && (p.type === "MULTUP" || p.type === "MULTDOWN"),
  );
}

/** True if this symbol already has a proposal/buy in flight */
function hasPendingForSymbol(symbol) {
  return !!findPairPendingProposal(symbol);
}

async function getMultiProposal(
  direction,
  symbol,
  stake,
  multiplier,
  portion,
  pairId,
  rr,
) {
  const stopLoss = Math.trunc((stake / portion) * 100) / 100;
  const takeProfit = stopLoss * rr;

  const request = {
    proposal: 1,
    amount: stake,
    contract_type: direction,
    currency: "USD",
    underlying_symbol: symbol,
    multiplier: multiplier,
    basis: "stake",
    limit_order: {
      stop_loss: stopLoss,
      take_profit: takeProfit,
    },
    passthrough: {
      pairId,
      symbol,
    },
  };

  send(request);
}

function buyContract(direction, id, stake) {
  console.log(`📈 Buying ${direction} contract...`);

  send({
    buy: id,
    price: stake,
  });
}

function closePosition(symbol, contractId, reason) {
  if (!contractId) return;

  const state = getContractState(contractId);

  if (state?.state === "CLOSING") {
    console.log(`⏳ Contract ${contractId} is already CLOSING`);
    return;
  }

  const position = positions.find((p) => p.contract_id === contractId);

  if (!position) {
    console.log(`⚠️ Cannot close unknown contract ${contractId}`);
    return;
  }

  setContractState(contractId, "CLOSING", {
    symbol,
    reason,
  });

  position.reason = reason;

  console.log(`❌ Closing position ${contractId} on ${symbol}`);

  send({
    sell: contractId,
    price: 0,
  });

  sendMessage(
    `❌ Closing contract ${contractId} on ${symbol} because ${reason}`,
  );
}

async function connect() {
  try {
    await client.connect();

    console.log("Connected successfully to MongoDB");

    connection = true;
    authorized = false;
  } catch (error) {
    console.error("MongoDB connection error:", error);
  }
}

async function update(stop, id, symbol) {
  try {
    if (!symbol || !id) return;

    const database = client.db("trading");
    const collection = database.collection("trade");

    await collection.findOneAndUpdate(
      {
        contract_id: id,
      },
      {
        $set: {
          stoploss: stop,
        },
      },
    );

    send({
      portfolio: 1,
    });
  } catch (error) {
    console.error(error);
  }
}

await connect();

/*
|--------------------------------------------------------------------------
| FRESH DERIV OTP (new trading API)
| Demo or real: POST /trading/v1/options/accounts/{accountId}/otp
| Connect to returned URL. Do NOT send authorize after connect.
|--------------------------------------------------------------------------
*/

async function getFreshWsUrl() {
  if (!APP_ID) {
    throw new Error("APP_ID is missing");
  }

  if (!ACCOUNT_ID) {
    throw new Error("ACCOUNT_ID is missing");
  }

  if (!API_TOKEN) {
    throw new Error("API_TOKEN is missing");
  }

  const url = `https://api.derivws.com/trading/v1/options/accounts/${ACCOUNT_ID}/otp`;

  console.log("🔐 Requesting fresh Deriv OTP...");
  console.log("Account ID:", ACCOUNT_ID);

  const otpResponse = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${API_TOKEN}`,
      "Deriv-App-ID": APP_ID,
      "Content-Type": "application/json",
    },
  });

  const responseText = await otpResponse.text();

  console.log("OTP Status:", otpResponse.status);

  if (!otpResponse.ok) {
    throw new Error(
      `Deriv OTP request failed (${otpResponse.status}): ${responseText}`,
    );
  }

  let otpResult;

  try {
    otpResult = JSON.parse(responseText);
  } catch {
    throw new Error(
      `Deriv returned non-JSON response: ${responseText.substring(0, 300)}`,
    );
  }

  const freshWsUrl = otpResult?.data?.url;

  if (!freshWsUrl) {
    throw new Error(
      `WebSocket URL was not returned by Deriv: ${JSON.stringify(otpResult)}`,
    );
  }

  console.log("✅ Fresh WebSocket URL obtained");

  return freshWsUrl;
}

/*
|--------------------------------------------------------------------------
| WEBSOCKET CONNECTION MANAGEMENT
|--------------------------------------------------------------------------
*/

const reconnectBaseDelay = 5000;
const reconnectMaxDelay = 300000;

function stopPing() {
  if (pingTimer) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
}

function startPing() {
  stopPing();
  lastActivityAt = Date.now();

  pingTimer = setInterval(() => {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return;
    }

    // Only force-close if the socket is fully silent.
    // Deriv replies to { ping: 1 } with msg_type "ping" and ping: "pong"
    // (NOT msg_type "pong"). Any inbound message updates lastActivityAt.
    if (lastActivityAt && Date.now() - lastActivityAt > STALE_CONNECTION_MS) {
      console.warn("⚠️ Socket silent (no messages) — closing for reconnect");
      stopPing();
      try {
        ws.close();
      } catch (error) {
        sendMessage(`❌ Error closing WebSocket: ${error.message}`);
      }
      return;
    }

    try {
      send({ ping: 1 });
      if (typeof ws.ping === "function") {
        ws.ping();
      }
    } catch (error) {
      console.error("❌ Ping failed:", error.message);
    }
  }, PING_INTERVAL_MS);
}

function resetConnectionState() {
  authorized = false;
  portfolioSynced = false;
  connection = false;
  stopPing();
  subscribedContracts.clear();
}

function scheduleReconnect() {
  if (intentionalClose) {
    return;
  }

  if (reconnectTimer) {
    return;
  }

  reconnectAttempts++;

  // Exponential backoff + jitter: 5s → 10s → 20s … max 5 min
  let delay = Math.min(
    reconnectBaseDelay * 2 ** (reconnectAttempts - 1),
    reconnectMaxDelay,
  );
  delay = Math.round(delay * (0.8 + Math.random() * 0.4));

  const sinceLast = Date.now() - lastReconnectScheduledAt;
  if (lastReconnectScheduledAt && sinceLast < RECONNECT_MIN_GAP_MS) {
    delay = Math.max(delay, RECONNECT_MIN_GAP_MS - sinceLast);
  }

  lastReconnectScheduledAt = Date.now();

  console.log(
    `🔄 WebSocket reconnect scheduled in ${Math.round(
      delay / 1000,
    )}s (attempt ${reconnectAttempts})`,
  );

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWebSocket();
  }, delay);
}

async function connectWebSocket() {
  if (intentionalClose) {
    return;
  }

  if (connecting) {
    console.log("⚠️ connectWebSocket already in progress");
    return;
  }

  if (
    ws &&
    (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)
  ) {
    console.log("⚠️ WebSocket is already connected/connecting");
    return;
  }

  connecting = true;
  console.log("🔌 Connecting to Deriv WebSocket...");

  resetConnectionState();

  /*
   * IMPORTANT:
   * Request a NEW OTP every time we create a WebSocket.
   * This prevents reconnects from reusing an expired/used
   * OTP WebSocket URL.
   */
  let freshWsUrl;

  try {
    freshWsUrl = await getFreshWsUrl();
  } catch (error) {
    console.error("❌ Failed to obtain fresh Deriv OTP:", error.message);
    connecting = false;
    scheduleReconnect();
    return;
  }

  if (intentionalClose) {
    connecting = false;
    return;
  }

  ws = new WebSocket(freshWsUrl);

  ws.on("open", () => {
    // New Deriv API: OTP WebSocket is already authenticated.
    // Do NOT send { authorize: API_TOKEN }.
    console.log(
      "🔌 Connected to Deriv WebSocket (OTP — already authenticated)",
    );

    connecting = false;
    reconnectAttempts = 0;
    connection = true;
    authorized = true;
    lastActivityAt = Date.now();

    // Periodic ping keeps idle proxies/firewalls from dropping the socket (1006)
    startPing();

    send({
      balance: 1,
      subscribe: 1,
    });

    send({
      portfolio: 1,
    });

    symbols.forEach((symbol) => {
      send({
        contracts_for: symbol,
      });
      // Subscribe all strategy timeframes upfront
      for (const tf of ALL_TFS) {
        subscribeCandles(symbol, tf);
      }
    });
  });

  ws.on("error", (error) => {
    console.error("❌ WebSocket error:", error.message);
  });

  ws.on("close", (code, reason) => {
    console.log(
      `🔌 WebSocket disconnected. Code: ${code}, Reason: ${
        reason?.toString() || "Unknown"
      }`,
    );

    connecting = false;
    resetConnectionState();

    if (!intentionalClose) {
      sendMessage(
        `WebSocket disconnected (${code}). Reconnecting with backoff...`,
      );
      scheduleReconnect();
    }
  });

  ws.on("message", async (msg) => {
    try {
      const data = JSON.parse(msg);

      // Any message proves the socket is alive
      lastActivityAt = Date.now();

      // Deriv answers { ping: 1 } with msg_type "ping" and ping: "pong"
      if (
        data.msg_type === "ping" ||
        data.msg_type === "pong" ||
        data.ping === "pong" ||
        data.pong === 1
      ) {
        return;
      }

      // Legacy authorize response — not used with OTP sockets.
      // Kept only so unexpected authorize messages do not break the handler.
      if (data.msg_type === "authorize") {
        if (data.error) {
          console.error(
            "❌ Unexpected authorize error on OTP socket:",
            data.error,
          );
          return;
        }

        console.log("✅ Authorize message received (optional on OTP socket)");
        authorized = true;
        connection = true;
        return;
      }

      if (data.msg_type === "balance") {
        balance = data.balance.balance;

        if (balance !== lastBalance) {
          console.log(`💸 Balance is currently ${balance}`);

          lastBalance = balance;
        }

        balance = Math.trunc(balance);

        if (balance < 7) {
          amount = 1;
        } else {
          const forefeit = 2 ** Math.floor(Math.log2(balance / 7) + 1);

          amount = Math.min(1000, forefeit);
        }

        send({
          portfolio: 1,
        });

        return;
      }

      if (data.msg_type === "portfolio") {
        const database = client.db("trading");
        const collection = database.collection("trade");

        const portfolioContracts = data?.portfolio?.contracts || [];

        const activeContractIds = new Set(
          portfolioContracts.map((contract) => contract.contract_id),
        );

        const assets = await collection.find({}).toArray();

        for (const asset of assets) {
          const contractId = asset.contract_id;

          if (!activeContractIds.has(contractId)) {
            console.log(`🗑️ Contract ${contractId} is no longer in portfolio`);

            deleteContractState(contractId);

            subscribedContracts.delete(contractId);

            positions = positions.filter((p) => p.contract_id !== contractId);

            await collection.deleteOne({
              contract_id: contractId,
            });
          }
        }

        for (const contract of portfolioContracts) {
          const contractId = contract.contract_id;

          const symbol = contract.underlying_symbol;

          let position = await collection.findOne({
            contract_id: contractId,
          });

          if (!position) {
            const st = getContractState(contractId);
            position = {
              name: symbol,
              contract_id: contractId,
              stoploss: 0,
              date_start: contract.date_start,
              type: contract.contract_type,
              pairId: st?.pairId || null,
            };

            await collection.insertOne(position);

            console.log(
              `📝 Document created for ${contractId}${position.pairId ? " [" + position.pairId + "]" : ""}`,
            );
          } else if (!position.pairId) {
            const st = getContractState(contractId);
            if (st?.pairId) position.pairId = st.pairId;
          }

          const existingIndex = positions.findIndex(
            (p) => p.contract_id === contractId,
          );

          if (existingIndex === -1) {
            positions.push(position);
          }

          const currentState = getContractState(contractId);

          if (currentState?.state === "CLOSING") {
            console.log(`⏳ ${contractId} remains CLOSING`);
          } else {
            setContractState(contractId, "OPEN", {
              symbol,
              type: contract.contract_type,
            });
          }

          // Attach pairId if this symbol/pair was BUY_PENDING
          const md = marketData[symbol];
          const pending = findPairPendingProposal(symbol);
          if (md && pending) {
            const pos = positions.find((p) => p.contract_id === contractId);
            if (pos && !pos.pairId) pos.pairId = pending.pairId;
            clearPairPending(symbol, pending.pairId);
          }

          if (!subscribedContracts.has(contractId)) {
            console.log(`📡 Subscribing to contract ${contractId}`);

            send({
              proposal_open_contract: 1,
              contract_id: contractId,
              subscribe: 1,
            });

            subscribedContracts.add(contractId);
          }
        }

        if (!portfolioSynced) {
          portfolioSynced = true;

          console.log("✅ Portfolio synchronized");
        }

        return;
      }

      if (data.msg_type === "contracts_for") {
        const symbol = data.echo_req.contracts_for;

        const md = marketData[symbol];

        if (!md) return;

        for (
          let index = 0;
          index < data?.contracts_for?.available?.length;
          index++
        ) {
          if (
            data?.contracts_for?.available[index]?.contract_category ===
            "multiplier"
          ) {
            md.multiplier_range =
              data?.contracts_for?.available[index]?.multiplier_range;
          }
        }

        return;
      }

      if (data.msg_type === "candles") {
        const symbol = data.echo_req.ticks_history;
        const md = marketData[symbol];
        if (!md || !data.candles?.length) return;

        const current = new Date();
        if (now.getHours() !== current.getHours()) {
          now = new Date();
          sendMessage("Bot is still running");
        }

        try {
          const g = data.echo_req.granularity;
          const series = md.series[g];
          if (!series) return;
          series.close = data.candles.map((c) => Number(c.close));
          series.open = data.candles.map((c) => Number(c.open));
          series.high = data.candles.map((c) => Number(c.high));
          series.low = data.candles.map((c) => Number(c.low));
          series.historyPending = false;
          series.historyPendingSince = 0;
          series.lastHistoryAt = Date.now();
        } catch (error) {
          sendMessage(String(error));
        }
        return;
      }

      if (data.msg_type === "ohlc" && portfolioSynced) {
        const symbol = data.echo_req.ticks_history;
        const md = marketData[symbol];
        if (!md) return;

        if (!md.multiplier_range?.length) {
          console.log(`⛔ ${symbol}: No multiplier range available`);
          return;
        }

        const granularity = data.echo_req.granularity;
        const series = md.series[granularity];
        if (!series) return;

        // --- In-place OHLC update for this granularity ---
        if (series.openTime === 0) series.openTime = data.ohlc.open_time;
        const isNewCandle = series.openTime !== data.ohlc.open_time;

        if (isNewCandle) {
          series.openTime = data.ohlc.open_time;
          if (md && PAIRS.some((p) => p.ltf === granularity))
            md.canAlert = true;
          series.close.push(Number(data.ohlc.close));
          series.open.push(Number(data.ohlc.open));
          series.high.push(Number(data.ohlc.high));
          series.low.push(Number(data.ohlc.low));
          const MAX_BARS = 600;
          if (series.close.length > MAX_BARS) {
            const drop = series.close.length - MAX_BARS;
            series.close.splice(0, drop);
            series.open.splice(0, drop);
            series.high.splice(0, drop);
            series.low.splice(0, drop);
          }
          const needHist =
            series.close.length < 50 ||
            Date.now() - series.lastHistoryAt > HISTORY_RESYNC_MS;
          if (needHist && !series.historyPending) {
            series.historyPending = true;
            series.historyPendingSince = Date.now();
            send({
              ticks_history: symbol,
              style: "candles",
              count: 500,
              granularity,
              end: "latest",
            });
          }
        } else if (series.close.length === 0) {
          series.close.push(Number(data.ohlc.close));
          series.open.push(Number(data.ohlc.open));
          series.high.push(Number(data.ohlc.high));
          series.low.push(Number(data.ohlc.low));
        } else {
          const last = series.close.length - 1;
          series.close[last] = Number(data.ohlc.close);
          series.open[last] = Number(data.ohlc.open);
          series.high[last] = Number(data.ohlc.high);
          series.low[last] = Number(data.ohlc.low);
        }

        // ---- 30m → 1m strategy evaluation ----
        clearStalePendingTrades();

        for (const pair of PAIRS) {
          if (granularity !== pair.htf && granularity !== pair.ltf) continue;

          const sH = md.series[pair.htf];
          const sL = md.series[pair.ltf];
          if (!sH || !sL) continue;

          // Unblock if history request hung
          clearStaleHistoryPending(sH);
          clearStaleHistoryPending(sL);

          if (
            sH.historyPending ||
            sL.historyPending ||
            sH.close.length < pair.emaSlow + TREND_CHANGE_LOOKBACK + 5 ||
            sL.close.length < MIN_LTF_BARS
          ) {
            continue;
          }

          const htfTrend = getTrend(sH.close, pair.emaFast, pair.emaSlow);
          const trendUp = htfTrend === "up";
          const trendDown = htfTrend === "down";
          if (!trendUp && !trendDown) continue;

          // Ranging filter: >1 EMA trend flip in last TREND_CHANGE_LOOKBACK HTF closed bars → no new entries
          // (opposite-trend closes still run above / below this gate as structured)
          const trendFlips = countTrendChanges(
            sH.close,
            pair.emaFast,
            pair.emaSlow,
            TREND_CHANGE_LOOKBACK,
          );
          const ranging = trendFlips > MAX_TREND_CHANGES;

          // Opposite HTF trend → close only this pair's positions
          // Close any open multiplier on this symbol if HTF trend flipped
          const openPos = positions.filter(
            (p) =>
              p?.name === symbol &&
              (p.type === "MULTUP" || p.type === "MULTDOWN"),
          );
          for (const position of openPos) {
            const contractId = position.contract_id;
            const contractState = getContractState(contractId);
            if (contractState?.state === "CLOSING") continue;
            if (position.type === "MULTUP" && trendDown) {
              try {
                closePosition(
                  symbol,
                  contractId,
                  `Opposite ${pair.id} EMA${pair.emaFast}/${pair.emaSlow} trend`,
                );
              } catch (error) {
                sendMessage(String(error));
              }
            } else if (position.type === "MULTDOWN" && trendUp) {
              try {
                closePosition(
                  symbol,
                  contractId,
                  `Opposite ${pair.id} EMA${pair.emaFast}/${pair.emaSlow} trend`,
                );
              } catch (error) {
                sendMessage(String(error));
              }
            }
          }

          const emaSlowH = calculateEMA(sH.close, pair.emaSlow);
          const formingH = sH.close.length - 1;

          // 1m ATR for distance units (whole-number floor of 2×ATR)
          const atr1m = calculateATR(sL.high, sL.low, sL.close, 14);
          const atr1mVal =
            atr1m[sL.close.length - 2] ?? atr1m[sL.close.length - 1];

          // Deep pullback: current OR previous HTF bar extreme >= trunc(2×1m ATR) from EMA50
          const formingPullback = deepPullbackToEma(
            htfTrend,
            sH.high,
            sH.low,
            emaSlowH,
            atr1mVal,
            formingH,
          );
          if (!formingPullback) continue;

          // Entries only on a NEW LTF candle (avoid mid-bar spam)
          if (granularity !== pair.ltf || !isNewCandle) continue;

          // No new trades in choppy HTF (more than one trend change in lookback)
          if (ranging) continue;

          // LTF: strong Heikin Ashi entry in HTF direction
          const ha = calculateHeikinAshi(sL.open, sL.high, sL.low, sL.close);
          const strongEntryOk = !!strongHaEntry(
            htfTrend,
            ha.open,
            ha.close,
            ha.high,
            ha.low,
          );
          if (!strongEntryOk) continue;

          // Any of last four LTF bars on trend side of current HTF EMA-slow
          const htfEmaLevel = emaSlowH[formingH];
          const sideOk = anyOfLastFourBeyondPrice(
            htfTrend,
            sL.high,
            sL.low,
            sL.close,
            htfEmaLevel,
          );
          if (!sideOk) continue;

          // previous 1m candle closed near HTF EMA-slow (within 2×ATR)
          const nearEmaOk = closedNearPrice(
            sL.high,
            sL.low,
            sL.close,
            htfEmaLevel,
          );
          if (!nearEmaOk) continue;

          // Hard cap: one trade (or in-flight proposal) per symbol
          if (
            hasOpenForSymbol(symbol) ||
            hasPendingForSymbol(symbol) ||
            Math.trunc(balance) === 0 ||
            amount == null ||
            amount > balance ||
            !tradeSymbols.includes(symbol)
          ) {
            continue;
          }

          if (md.canAlert && alertSymbols.includes(symbol)) {
            sendMessage(
              `${trendUp ? "Bullish" : "Bearish"} ${pair.id} EMA${pair.emaFast}/${pair.emaSlow} + strongHA + near EMA${pair.emaSlow} on ${symbol}`,
            );
            md.canAlert = false;
          }

          const direction = trendUp ? "MULTUP" : "MULTDOWN";
          setPairPending(symbol, pair.id, "PROPOSAL_PENDING");
          try {
            await getMultiProposal(
              direction,
              symbol,
              amount,
              md.multiplier_range[0],
              pair.portion,
              pair.id,
              pair.rr,
            );
          } catch (error) {
            clearPairPending(symbol, pair.id);
            sendMessage(String(error));
          }
        }

        return;
      }

      if (data.msg_type === "proposal") {
        const symbol =
          data?.echo_req?.underlying_symbol || data?.passthrough?.symbol;
        const pairId =
          data?.passthrough?.pairId || data?.echo_req?.passthrough?.pairId;

        const md = marketData[symbol];
        if (!md) return;

        // Handle proposal errors (e.g. insufficient balance)
        if (data.error) {
          console.log(
            `⚠️ Proposal error ${symbol} [${pairId}]: ${data.error.message}`,
          );
          if (pairId) clearPairPending(symbol, pairId);
          else {
            const pending = findPairPendingProposal(symbol);
            if (pending) clearPairPending(symbol, pending.pairId);
          }
          sendMessage(
            `Proposal failed ${symbol}${pairId ? " [" + pairId + "]" : ""}: ${data.error.message}`,
          );
          return;
        }

        const proposalId = data?.proposal?.id;

        if (!proposalId) {
          console.log(`⚠️ Proposal response without ID for ${symbol}`);
          if (pairId) clearPairPending(symbol, pairId);
          else {
            const pending = findPairPendingProposal(symbol);
            if (pending) clearPairPending(symbol, pending.pairId);
          }
          return;
        }

        const resolvedPairId =
          pairId || findPairPendingProposal(symbol)?.pairId;
        if (!resolvedPairId) {
          console.log(`⚠️ No pair context for proposal on ${symbol}`);
          return;
        }

        setPairPending(symbol, resolvedPairId, "BUY_PENDING", proposalId);

        try {
          buyContract(
            data?.echo_req?.contract_type,
            proposalId,
            data?.proposal?.ask_price,
          );
        } catch (error) {
          clearPairPending(symbol, resolvedPairId);
          sendMessage(String(error));
        }

        return;
      }

      if (data.msg_type === "proposal_open_contract") {
        const id = data?.echo_req?.contract_id;

        const contract = data?.proposal_open_contract;

        if (!contract) return;

        const position = positions.find((p) => p.contract_id === id);

        const symbol = contract?.underlying_symbol;

        const commission = contract?.commission;

        const multiplier = contract?.multiplier;

        const type = contract?.contract_type;

        const entrySpot = Number(contract?.entry_spot);

        const currentSpot = Number(contract?.current_spot);

        const orderAmount = contract?.buy_price;

        const lossAmount = contract?.limit_order?.stop_loss?.order_amount;

        const profitAmount = contract?.limit_order?.take_profit?.order_amount;

        const stopOut = Number(contract?.limit_order?.stop_out?.value);

        const stop = Number(contract?.limit_order?.stop_loss?.value);

        const takeProfit = Number(contract?.limit_order?.take_profit?.value);

        const pip =
          type === "MULTUP" ? currentSpot - entrySpot : entrySpot - currentSpot;

        const loss =
          type === "MULTUP" ? entrySpot - stopOut : stopOut - entrySpot;

        const risk = type === "MULTUP" ? entrySpot - stop : stop - entrySpot;

        const gain =
          type === "MULTUP" ? takeProfit - entrySpot : entrySpot - takeProfit;

        const profit = Number(contract?.profit);

        const duration = contract?.current_spot_time - contract?.date_start;

        const state = getContractState(id);

        if (!state) {
          setContractState(id, "OPEN", {
            symbol,
            type,
          });
        }

        if (position) {
          position.subscribed = true;
          position.profit = profit;
          position.amount = orderAmount;
          position.risk = lossAmount;
        }

        if (connection && type !== "ONETOUCH") {
          if (!position) {
            return;
          }

          if (loss == null) {
            return;
          }

          const currentContractState = getContractState(id);

          if (currentContractState?.state === "CLOSING") {
            return;
          }

          if (pip >= risk && position.stoploss === 0) {
            position.stoploss = Math.abs(commission);

            await update(position.stoploss, id, symbol);
          }

          if (pip >= risk * 2 && position.stoploss === Math.abs(commission)) {
            position.stoploss = Math.abs(lossAmount / 2);

            await update(position.stoploss, id, symbol);
          }

          if (position.stoploss !== 0 && profit <= position.stoploss) {
            closePosition(symbol, id, "Stop Loss Hit");
          }
        }

        const runningTrade = {
          contractId: id,
          multiplier,
          pip,
          profit,
          loss,
          orderAmount,
          stopOutAmount: stopOut,
          lossAmount,
          profitAmount,
          gain,
          risk,
          stopLoss: position?.stoploss,
          symbol,
          type,
          state: getContractState(id)?.state,
        };

        if (duration <= 2) {
          sendMessage(JSON.stringify(runningTrade, null, 2));
        }

        console.log(runningTrade);

        return;
      }

      if (data.msg_type === "buy") {
        const contractId = data?.buy?.contract_id;
        const symbol =
          data?.echo_req?.underlying_symbol || data?.passthrough?.symbol;
        const pairId =
          data?.passthrough?.pairId || data?.echo_req?.passthrough?.pairId;

        if (data.error) {
          console.log(`⚠️ Buy error: ${data.error.message}`);
          if (symbol && pairId) clearPairPending(symbol, pairId);
          else if (symbol) {
            const pending = findPairPendingProposal(symbol);
            if (pending) clearPairPending(symbol, pending.pairId);
          }
          sendMessage(`Buy failed: ${data.error.message}`);
          return;
        }

        console.log(
          `🟢 Bought contract ${contractId}${pairId ? " [" + pairId + "]" : ""}`,
        );

        if (contractId) {
          setContractState(contractId, "OPEN", {
            symbol,
            pairId,
            type: data?.echo_req?.contract_type,
          });
        }

        // Persist pairId on in-memory position when created later via portfolio
        if (symbol && pairId) {
          const existing = positions.find((p) => p.contract_id === contractId);
          if (existing) existing.pairId = pairId;
          clearPairPending(symbol, pairId);
        } else if (symbol) {
          const pending = findPairPendingProposal(symbol);
          if (pending) {
            const existing = positions.find(
              (p) => p.contract_id === contractId,
            );
            if (existing) existing.pairId = pending.pairId;
            clearPairPending(symbol, pending.pairId);
          }
        }

        return;
      }

      if (data.msg_type === "sell") {
        const database = client.db("trading");

        const collection = database.collection("trade");

        const contractId = data.sell?.contract_id || data.echo_req?.sell;

        if (!contractId) {
          return;
        }

        const position = positions.find((p) => p.contract_id === contractId);

        if (!position) {
          console.log(`⚠️ Sell response for unknown contract ${contractId}`);

          subscribedContracts.delete(contractId);

          deleteContractState(contractId);

          return;
        }

        const symbol = position.name;

        console.log(
          `💸 Position closed at ${data.sell?.sold_for} USD on ${symbol}`,
        );

        deleteContractState(contractId);

        subscribedContracts.delete(contractId);

        positions = positions.filter((p) => p.contract_id !== contractId);

        await collection.deleteOne({
          contract_id: contractId,
        });

        console.log(`🗑️ Deleted closed contract ${contractId}`);

        return;
      }

      if (data.msg_type === "contract_update") {
        const contractId = data.echo_req?.contract_id;

        const position = positions.find((p) => p.contract_id === contractId);

        if (position) {
          sendMessage(`💸 Position updated on ${position.name}`);
        }

        return;
      }

      if (data.error) {
        const error = data.error.message;

        const echoReq = data.echo_req;

        console.error("❗ Error:", error);

        if (echoReq?.sell) {
          const contractId = echoReq.sell;

          const position = positions.find((p) => p.contract_id === contractId);

          if (position) {
            const state = getContractState(contractId);

            if (state?.state === "CLOSING") {
              setContractState(contractId, "OPEN", {
                symbol: position.name,
                type: position.type,
              });

              console.log(
                `⚠️ Sell failed for ${contractId}; state restored to OPEN`,
              );
            }
          }
        }

        if (echoReq?.underlying_symbol) {
          const symbol = echoReq.underlying_symbol;
          const pairId =
            echoReq?.passthrough?.pairId || data?.passthrough?.pairId;
          if (pairId) {
            clearPairPending(symbol, pairId);
            console.log(
              `⚠️ Entry failed for ${symbol} [${pairId}]; state restored to IDLE`,
            );
          } else {
            const pending = findPairPendingProposal(symbol);
            if (pending) {
              clearPairPending(symbol, pending.pairId);
              console.log(
                `⚠️ Entry failed for ${symbol} [${pending.pairId}]; state restored to IDLE`,
              );
            }
          }
        }

        sendMessage(`❗ Error: ${error}`);

        if (error === "You have reached the rate limit for ticks_history.") {
          if (!ws || ws.readyState !== WebSocket.OPEN || !authorized) {
            return;
          }

          // Wait before resubscribing — immediate flood causes more limits / 1006
          console.log(
            "⏳ Rate limited on ticks_history — waiting 60s before resubscribe...",
          );

          setTimeout(() => {
            if (!ws || ws.readyState !== WebSocket.OPEN || !authorized) {
              return;
            }

            console.log(
              "🔄 Resubscribing candles after rate-limit cooldown...",
            );

            (async () => {
              for (const symbol of symbols) {
                if (!ws || ws.readyState !== WebSocket.OPEN || !authorized) {
                  break;
                }

                send({ contracts_for: symbol });
                // Always resubscribe 4h; only resubscribe lower TFs if already staged
                for (const tf of ALL_TFS) {
                  subscribeCandles(symbol, tf);
                  await new Promise((r) => setTimeout(r, 300));
                }
              }

              sendMessage("Candles Resubscribed");
            })();
          }, 60000);
        }

        if (error === "Please log in.") {
          // New API: session expired — get a fresh OTP socket; do not send authorize.
          console.log(
            "⚠️ Session expired — reconnecting with a new OTP WebSocket...",
          );

          authorized = false;

          if (
            ws &&
            (ws.readyState === WebSocket.OPEN ||
              ws.readyState === WebSocket.CONNECTING)
          ) {
            try {
              ws.close();
            } catch (error) {
              console.error("❌ Error closing WebSocket:", error);
            }
          }

          scheduleReconnect();
        }
      }
    } catch (error) {
      console.error("❌ WebSocket message handler error:", error);
    }
  });
}

/*
|--------------------------------------------------------------------------
| START WEBSOCKET
|--------------------------------------------------------------------------
*/

connectWebSocket();

/*
|--------------------------------------------------------------------------
| PROCESS ERROR HANDLING
|--------------------------------------------------------------------------
*/

process.on("uncaughtException", (error) => {
  console.error("❌ Uncaught Exception:", error);
});

process.on("unhandledRejection", (reason) => {
  console.error("❌ Unhandled Rejection:", reason);
});

/*
|--------------------------------------------------------------------------
| GRACEFUL SHUTDOWN
|--------------------------------------------------------------------------
*/

async function shutdown(signal) {
  console.log(`🛑 Received ${signal}. Shutting down...`);

  intentionalClose = true;

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);

    reconnectTimer = null;
  }

  if (
    ws &&
    (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)
  ) {
    ws.close();
  }

  try {
    await client.close();

    console.log("✅ MongoDB connection closed");
  } catch (error) {
    console.error("❌ MongoDB shutdown error:", error);
  }

  process.exit(0);
}

process.on("SIGTERM", () => shutdown("SIGTERM"));

process.on("SIGINT", () => shutdown("SIGINT"));
