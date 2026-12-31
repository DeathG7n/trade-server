export function detectCrossover(emaFast, emaSlow) {
  const len = emaFast.length;

  if (len < 3) return null;

  const prevFast = emaFast[len - 3];
  const prevSlow = emaSlow[len - 3];

  const currFast = emaFast[len - 2];
  const currSlow = emaSlow[len - 2];

  if (prevFast <= prevSlow && currFast > currSlow) {
    return "bullish";
  }

  if (prevFast >= prevSlow && currFast < currSlow) {
    return "bearish";
  }

  return null;
}

// export async function getTouchProposal(barrier, symbol, stake) {
//   const request = {
//     proposal: 1,
//     amount: stake * 0.35,
//     barrier: barrier,
//     basis: "stake",
//     contract_type: "ONETOUCH",
//     currency: "USD",
//     duration: 20,
//     duration_unit: "m",
//     underlying_symbol: symbol,
//   };
//   ws.send(JSON.stringify(request));
// }

export function isNumberBetween(number, lowerBound, upperBound) {
  return number >= lowerBound && number <= upperBound;
}

export function recentEmaCross(emaFast, emaSlow, lookback) {
  const len = emaFast.length;

  for (let i = len - 2; i >= len - lookback - 1 && i > 0; i--) {
    // Bullish cross
    if (emaFast[i - 1] <= emaSlow[i - 1] && emaFast[i] > emaSlow[i]) {
      return "bullish";
    }

    // Bearish cross
    if (emaFast[i - 1] >= emaSlow[i - 1] && emaFast[i] < emaSlow[i]) {
      return "bearish";
    }
  }

  return null;
}

export function calculateADX(high, low, close, period = 14) {
  if (high.length !== low.length || high.length !== close.length) {
    throw new Error("High, Low and Close arrays must have equal lengths.");
  }

  const len = high.length;

  if (len < period * 2) {
    return {
      adx: Array(len).fill(null),
      plusDI: Array(len).fill(null),
      minusDI: Array(len).fill(null),
    };
  }

  const tr = Array(len).fill(0);
  const plusDM = Array(len).fill(0);
  const minusDM = Array(len).fill(0);

  // True Range and Directional Movement
  for (let i = 1; i < len; i++) {
    const upMove = high[i] - high[i - 1];
    const downMove = low[i - 1] - low[i];

    plusDM[i] = upMove > downMove && upMove > 0 ? upMove : 0;

    minusDM[i] = downMove > upMove && downMove > 0 ? downMove : 0;

    tr[i] = Math.max(
      high[i] - low[i],
      Math.abs(high[i] - close[i - 1]),
      Math.abs(low[i] - close[i - 1]),
    );
  }

  const smoothTR = Array(len).fill(null);
  const smoothPlusDM = Array(len).fill(null);
  const smoothMinusDM = Array(len).fill(null);

  // Initial Wilder sums
  let trSum = 0;
  let plusSum = 0;
  let minusSum = 0;

  for (let i = 1; i <= period; i++) {
    trSum += tr[i];
    plusSum += plusDM[i];
    minusSum += minusDM[i];
  }

  smoothTR[period] = trSum;
  smoothPlusDM[period] = plusSum;
  smoothMinusDM[period] = minusSum;

  // Wilder smoothing
  for (let i = period + 1; i < len; i++) {
    smoothTR[i] = smoothTR[i - 1] - smoothTR[i - 1] / period + tr[i];

    smoothPlusDM[i] =
      smoothPlusDM[i - 1] - smoothPlusDM[i - 1] / period + plusDM[i];

    smoothMinusDM[i] =
      smoothMinusDM[i - 1] - smoothMinusDM[i - 1] / period + minusDM[i];
  }

  const plusDI = Array(len).fill(null);
  const minusDI = Array(len).fill(null);
  const dx = Array(len).fill(null);

  for (let i = period; i < len; i++) {
    if (smoothTR[i] === 0) {
      plusDI[i] = 0;
      minusDI[i] = 0;
      dx[i] = 0;
      continue;
    }

    plusDI[i] = (100 * smoothPlusDM[i]) / smoothTR[i];
    minusDI[i] = (100 * smoothMinusDM[i]) / smoothTR[i];

    const sum = plusDI[i] + minusDI[i];

    dx[i] = sum === 0 ? 0 : (100 * Math.abs(plusDI[i] - minusDI[i])) / sum;
  }

  const adx = Array(len).fill(null);

  // First ADX = average of first period DX values
  let dxSum = 0;

  for (let i = period; i < period * 2; i++) {
    dxSum += dx[i];
  }

  adx[period * 2 - 1] = dxSum / period;

  // Wilder smoothing of ADX
  for (let i = period * 2; i < len; i++) {
    adx[i] = (adx[i - 1] * (period - 1) + dx[i]) / period;
  }

  return {
    adx,
    plusDI,
    minusDI,
  };
}

export function bearish(open, close, candle) {
  return open?.[candle] > close?.[candle];
}
export function bullish(open, close, candle) {
  return close?.[candle] > open?.[candle];
}

export function crossedPrice(high, low, candle, price) {
  return high?.[candle] >= price && price >= low?.[candle];
}

export function crossedEma(high, low, candle, ema) {
  return high?.[candle] >= ema?.[candle] && ema?.[candle] >= low?.[candle];
}

export function candleCrossesEitherEMA(index, ema1, ema2, high, low) {
  return (
    crossedEma(high, low, index, ema1) || crossedEma(high, low, index, ema2)
  );
}

// Body size
export function candleBody(open, close, index) {
  return Math.abs(close[index] - open[index]);
}

export function candleDistance(close, ema, index) {
  return Math.abs(close[index] - ema[index]);
}

export function calculateATR(high, low, close, period = 14) {
  if (
    high.length !== low.length ||
    low.length !== close.length ||
    high.length < period + 1
  ) {
    return [];
  }

  const tr = [];

  // True Range
  tr.push(high[0] - low[0]);

  for (let i = 1; i < high.length; i++) {
    tr.push(
      Math.max(
        high[i] - low[i],
        Math.abs(high[i] - close[i - 1]),
        Math.abs(low[i] - close[i - 1]),
      ),
    );
  }

  const atr = [];

  // First ATR = SMA of first period TRs
  let firstATR = 0;
  for (let i = 0; i < period; i++) {
    firstATR += tr[i];
  }
  firstATR /= period;

  atr[period - 1] = firstATR;

  // Wilder smoothing
  for (let i = period; i < tr.length; i++) {
    atr[i] = (atr[i - 1] * (period - 1) + tr[i]) / period;
  }

  return atr;
}

export function calculateHeikinAshi(open, high, low, close) {
  const haOpen = [];
  const haHigh = [];
  const haLow = [];
  const haClose = [];

  if (
    open.length !== high.length ||
    high.length !== low.length ||
    low.length !== close.length
  ) {
    throw new Error("OHLC arrays must have the same length.");
  }

  for (let i = 0; i < close.length; i++) {
    // HA Close
    haClose[i] = (open[i] + high[i] + low[i] + close[i]) / 4;

    if (i === 0) {
      // First candle
      haOpen[i] = (open[i] + close[i]) / 2;
    } else {
      // Remaining candles
      haOpen[i] = (haOpen[i - 1] + haClose[i - 1]) / 2;
    }

    // HA High
    haHigh[i] = Math.max(high[i], haOpen[i], haClose[i]);

    // HA Low
    haLow[i] = Math.min(low[i], haOpen[i], haClose[i]);
  }

  return {
    open: haOpen,
    high: haHigh,
    low: haLow,
    close: haClose,
  };
}

export function trendContinuation(trend, open, close, high, low) {
  const len = open.length;
  const prevIndex = len - 2;
  const thirdIndex = len - 3;
  const fourthIndex = len - 4;
  const fifthIndex = len - 5;
  if (trend === "up") {
    if (
      bearish(open, close, fifthIndex) &&
      bearish(open, close, fourthIndex) &&
      bearish(open, close, thirdIndex) &&
      bullish(open, close, prevIndex)
    ) {
      return true;
    }
    if (
      bearish(open, close, thirdIndex) &&
      bullish(open, close, prevIndex) &&
      low[prevIndex] <= low[thirdIndex] &&
      close[prevIndex] >= low[thirdIndex]
    ) {
      return null;
    }
  }
  if (trend === "down") {
    if (
      bullish(open, close, fifthIndex) &&
      bullish(open, close, fourthIndex) &&
      bullish(open, close, thirdIndex) &&
      bearish(open, close, prevIndex)
    ) {
      return true;
    }
    if (
      bullish(open, close, thirdIndex) &&
      bearish(open, close, prevIndex) &&
      high[prevIndex] >= high[thirdIndex] &&
      close[prevIndex] <= high[thirdIndex]
    ) {
      return null;
    }
  }
  return null;
}

/**
 * HTF continuation: closed bar crosses EMA21 in trend direction with matching candle color.
 * up  -> bullish candle and close crosses above EMA21
 * down -> bearish candle and close crosses below EMA21
 */
export function ema21CrossContinuation(trend, open, close) {
  const len = close.length;
  const i = len - 2;
  if (i < 1) return false;

  // EMA21 up to signal bar
  const period = 21;
  if (len < period + 2) return false;
  const k = 2 / (period + 1);
  let emaPrev = close[0];
  for (let j = 1; j <= i - 1; j++) {
    emaPrev = close[j] * k + emaPrev * (1 - k);
  }
  const emaCurr = close[i] * k + emaPrev * (1 - k);

  if (trend === "up") {
    const isBull = close[i] > open[i];
    const crossedUp = close[i - 1] <= emaPrev && close[i] > emaCurr;
    return isBull && crossedUp;
  }
  if (trend === "down") {
    const isBear = close[i] < open[i];
    const crossedDown = close[i - 1] >= emaPrev && close[i] < emaCurr;
    return isBear && crossedDown;
  }
  return false;
}

export function candleRangeTheoryEntry(trend, high, low, close, open) {
  const len = close.length;
  const prevIndex = len - 2;
  const thirdIndex = len - 3;
  if (
    trend === "up" &&
    bearish(open, close, thirdIndex) &&
    bullish(open, close, prevIndex)
  ) {
    if (
      low[prevIndex] <= low[thirdIndex] &&
      close[prevIndex] >= low[thirdIndex]
    ) {
      return true;
    }
  }
  if (
    trend === "down" &&
    bullish(open, close, thirdIndex) &&
    bearish(open, close, prevIndex)
  ) {
    if (
      high[prevIndex] >= high[thirdIndex] &&
      close[prevIndex] <= high[thirdIndex]
    ) {
      return true;
    }
  }
  return null;
}

export function engulfingCandleEntry(trend, open, close) {
  const len = close.length;
  const prevIndex = len - 2;
  const thirdIndex = len - 3;
  if (
    candleBody(open, close, prevIndex) > candleBody(open, close, thirdIndex)
  ) {
    if (trend === "up") {
      if (bearish(open, close, thirdIndex) && bullish(open, close, prevIndex)) {
        return true;
      }
    }
    if (trend === "down") {
      if (bullish(open, close, thirdIndex) && bearish(open, close, prevIndex)) {
        return true;
      }
    }
  }
  return null;
}

export function haramiEntry(trend, open, close, high, low) {
  const len = close.length;
  const prevIndex = len - 2;
  const thirdIndex = len - 3;
  if (high[thirdIndex] > high[prevIndex] && low[prevIndex] > low[thirdIndex]) {
    if (trend === "up") {
      if (bearish(open, close, thirdIndex) && bullish(open, close, prevIndex)) {
        return true;
      }
    }
    if (trend === "down") {
      if (bullish(open, close, thirdIndex) && bearish(open, close, prevIndex)) {
        return true;
      }
    }
  }
  return null;
}

export function strongHaEntry(trend, open, close, high, low) {
  const len = close.length;
  const prevIndex = len - 2;
  const thirdIndex = len - 3;
  if (trend === "up") {
    if (bullish(open, close, thirdIndex) && bullish(open, close, prevIndex)) {
      if (
        open[thirdIndex] > low[thirdIndex] &&
        open[prevIndex] === low[prevIndex]
      ) {
        return true;
      }
    }
    if (bearish(open, close, thirdIndex) && bullish(open, close, prevIndex)) {
      if (
        close[thirdIndex] > low[thirdIndex] &&
        open[prevIndex] === low[prevIndex]
      ) {
        return true;
      }
    }
  }
  if (trend === "down" && bearish(open, close, prevIndex)) {
    if (bearish(open, close, thirdIndex) && bearish(open, close, prevIndex)) {
      if (
        open[thirdIndex] < high[thirdIndex] &&
        open[prevIndex] === high[prevIndex]
      ) {
        return true;
      }
    }
    if (bullish(open, close, thirdIndex) && bearish(open, close, prevIndex)) {
      if (
        close[thirdIndex] < high[thirdIndex] &&
        open[prevIndex] === high[prevIndex]
      ) {
        return true;
      }
    }
  }
  return null;
}

export function withinHtfCandleRange(high, low, close) {
  const htfLength = high.length;
  const ltfLength = close.length;
  const prevHtfCandle = htfLength - 2;
  const prevLtfCandle = ltfLength - 2;
  return (
    high[prevHtfCandle] >= close[prevLtfCandle] &&
    close[prevLtfCandle] >= low[prevHtfCandle]
  );
}

/**
 * Last closed bar (signalIndex) interacts with EMA21 in trend direction.
 * up: high or low is at/above EMA21
 * down: high or low is at/below EMA21
 */
export function ema21LevelOk(trend, high, low, close, signalIndex = null) {
  const len = close.length;
  const i = signalIndex == null ? len - 2 : signalIndex;
  if (i < 21) return false;

  const period = 21;
  const k = 2 / (period + 1);
  let ema = close[0];
  for (let j = 1; j <= i; j++) {
    ema = close[j] * k + ema * (1 - k);
  }

  if (trend === "up") {
    return high[i] >= ema || low[i] >= ema;
  }
  if (trend === "down") {
    return high[i] <= ema || low[i] <= ema;
  }
  return false;
}

/**
 * Forming HTF candle must pull back past 50% of the previous (range) HTF candle.
 * Previous closed bar = len-2, forming = len-1.
 */
export function htfFormingPullback(trend, high, low, pct = 0.5) {
  const len = high.length;
  if (len < 2) return false;
  const prev = len - 2;
  const forming = len - 1;
  const range = high[prev] - low[prev];
  // pct retracement of previous (closed) HTF candle that defines the trade range
  // up: level is pct down from high; down: level is pct up from low
  if (trend === "up") {
    const level = high[prev] - pct * range;
    return low[forming] <= level;
  }
  if (trend === "down") {
    const level = low[prev] + pct * range;
    return high[forming] >= level;
  }
  return false;
}

/**
 * EMA series aligned with prices (oldest → newest).
 */
export function calculateEMA(prices, period) {
  const n = prices.length;
  const out = new Array(n);
  if (n === 0) return out;
  const k = 2 / (period + 1);
  out[0] = prices[0];
  for (let i = 1; i < n; i++) {
    out[i] = prices[i] * k + out[i - 1] * (1 - k);
  }
  return out;
}

/**
 * At least one of the last four bars (incl. forming) trades beyond EMA21
 * in the pullback sense of the trend:
 * up   → low <= EMA21
 * down → high >= EMA21
 */
export function anyOfLastFourBeyondEma(trend, high, low, emaClose, period) {
  const len = high.length;
  if (len < 4 || emaClose.length !== len) return false;
  const ema = calculateEMA(emaClose, period);
  for (let i = len - 4; i < len; i++) {
    if (trend === "up" && low[i] <= ema[i]) return true;
    if (trend === "down" && high[i] >= ema[i]) return true;
  }
  return false;
}

/**
 * At least one of the last four bars (incl. forming) is on the trend side
 * of `price` (typically HTF EMA-slow):
 * up   → low <= price  (bar entirely at/below level)
 * down → high  >= price  (bar entirely at/above level)
 */
export function anyOfLastFourBeyondPrice(trend, high, low, close, price) {
  const len = high.length;
  if (len < 4 || close.length !== len) return false;
  for (let i = len - 4; i < len; i++) {
    if (trend === "up" && low[i] <= price) return true;
    if (trend === "down" && high[i] >= price) return true;
  }
  return false;
}

/**
 * Previous candle closes not more than 3 × ATR(14) from `price` (typically HTF EMA-slow).
 */
/** Not used by current 4h→15m strategy; kept for reuse. */
export function closedNearPrice(high, low, close, price) {
  const atr = calculateATR(high, low, close, 14);
  const len = high.length;
  const prevIndex = len - 2;
  if (prevIndex < 0 || atr[prevIndex] == null) return false;
  const isNearPrice = Math.abs(close[prevIndex] - price) <= 3 * atr[prevIndex];
  return isNearPrice;
}

/**
 * HTF pullback depth: current or previous bar extreme is at least
 * ltfAtr away from EMA-slow (not a shallow touch).
 * up   → ema - low  >= minDist
 * down → high - ema >= minDist
 */
/** ATR deep-pullback helper; unused by current 4h→15m strategy. */
export function deepPullbackToEma(
  trend,
  high,
  low,
  emaArr,
  ltfAtrValue,
  currentIndex,
) {
  if (currentIndex < 1) return false;
  if (ltfAtrValue == null || Number.isNaN(ltfAtrValue)) return false;
  const minDist = ltfAtrValue;
  if (minDist <= 0) return false;

  const check = (i) => {
    const ema = emaArr[i];
    if (ema == null || Number.isNaN(ema)) return false;
    if (trend === "up") return ema >= low[i];
    if (trend === "down") return high[i] <= ema;
    return false;
  };

  return check(currentIndex) || check(currentIndex - 1);
}

/**
 * 1m trend from fastEma vs slowEma on last closed bar.
 * Returns "up" | "down" | "none".
 */
/**
 * Count how many times HTF trend direction flips over the last `lookback`
 * closed bars (EMA fast vs slow on each bar). Used to skip ranging markets.
 * Returns number of up<->down changes (ignores "none" bars for change count).
 */
export function countTrendChanges(close, fastPeriod, slowPeriod, lookback) {
  const len = close.length;
  const lastClosed = len - 2; // exclude forming bar
  if (lastClosed < slowPeriod || lookback < 2) return 0;

  const fastEma = calculateEMA(close, fastPeriod);
  const slowEma = calculateEMA(close, slowPeriod);

  const start = Math.max(slowPeriod, lastClosed - lookback + 1);
  let changes = 0;
  let prevDir = null;

  for (let i = start; i <= lastClosed; i++) {
    let dir = "none";
    if (fastEma[i] > slowEma[i]) dir = "up";
    else if (fastEma[i] < slowEma[i]) dir = "down";

    if (prevDir && dir !== "none" && dir !== prevDir) {
      changes++;
    }
    if (dir !== "none") prevDir = dir;
  }

  return changes;
}

export function getTrend(close, fastPeriod, slowPeriod) {
  const len = close.length;
  const prev = len - 2; // last closed bar
  if (prev < slowPeriod) return "none";
  const fastEma = calculateEMA(close, fastPeriod);
  const slowEma = calculateEMA(close, slowPeriod);
  if (fastEma[prev] > slowEma[prev]) return "up";
  if (fastEma[prev] < slowEma[prev]) return "down";
  return "none";
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
