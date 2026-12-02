const TF = {
  "15M": { interval: "15m", range: "10d", seconds: 900 },
  "1H":  { interval: "1h",  range: "30d", seconds: 3600 },
  "4H":  { interval: "1h",  range: "60d", seconds: 14400 },
  "1D":  { interval: "1d",  range: "1y",  seconds: 86400 }
};

function yahooSymbol(input) {
  let s = input.toUpperCase().trim();

  // Already a Yahoo symbol
  if (s.includes("=") || s.includes("-")) return s;

  // Six-letter forex pair: EURUSD -> EURUSD=X
  if (/^[A-Z]{6}$/.test(s)) return `${s}=X`;

  // Common crypto shorthand
  const crypto = [
    "BTC", "ETH", "SOL", "XRP", "BNB",
    "DOGE", "ADA", "AVAX", "DOT", "LINK"
  ];

  if (crypto.includes(s)) return `${s}-USD`;

  // Everything else is treated as a Yahoo Finance symbol.
  // Examples: AAPL, TSLA, SPY, NVDA, GC=F, CL=F
  return s;
}

function displaySymbol(s) {
  if (s.endsWith("=X")) return s.slice(0, -2);
  if (s.endsWith("-USD")) return s.slice(0, -4) + "USD";
  return s;
}

async function tg(env, method, body = {}) {
  const r = await fetch(
    `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    }
  );

  const data = await r.json();

  if (!data.ok) {
    throw new Error(JSON.stringify(data));
  }

  return data.result;
}

async function send(env, chatId, text) {
  return tg(env, "sendMessage", {
    chat_id: chatId,
    text
  });
}

async function yahoo(symbol, timeframe) {
  const cfg = TF[timeframe];

  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/` +
    `${encodeURIComponent(symbol)}` +
    `?range=${cfg.range}&interval=${cfg.interval}&events=history`;

  const r = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0"
    }
  });

  if (!r.ok) {
    throw new Error(`Yahoo HTTP ${r.status}`);
  }

  const data = await r.json();
  const result = data.chart?.result?.[0];

  if (!result) {
    throw new Error("No Yahoo Finance data");
  }

  const timestamps = result.timestamp || [];
  const quote = result.indicators?.quote?.[0];

  if (!quote) {
    throw new Error("No price data");
  }

  const candles = [];

  for (let i = 0; i < timestamps.length; i++) {
    const high = quote.high?.[i];
    const low = quote.low?.[i];
    const close = quote.close?.[i];

    if (
      Number.isFinite(high) &&
      Number.isFinite(low) &&
      Number.isFinite(close)
    ) {
      candles.push({
        time: timestamps[i],
        high,
        low,
        close
      });
    }
  }

  if (timeframe === "4H") {
    return make4H(candles);
  }

  return candles;
}

function make4H(candles) {
  const groups = new Map();

  for (const c of candles) {
    const d = new Date(c.time * 1000);
    const h = d.getUTCHours();
    const bucket = Math.floor(h / 4) * 4;

    const b = new Date(d);
    b.setUTCHours(bucket, 0, 0, 0);

    const key = Math.floor(b.getTime() / 1000);

    if (!groups.has(key)) {
      groups.set(key, {
        time: key,
        high: c.high,
        low: c.low,
        close: c.close
      });
    } else {
      const g = groups.get(key);
      g.high = Math.max(g.high, c.high);
      g.low = Math.min(g.low, c.low);
      g.close = c.close;
    }
  }

  return [...groups.values()].sort(
    (a, b) => a.time - b.time
  );
}

function completedCandles(candles, timeframe) {
  if (!candles.length) return [];

  const duration = TF[timeframe].seconds;
  const last = candles[candles.length - 1];
  const now = Math.floor(Date.now() / 1000);

  if (now < last.time + duration) {
    return candles.slice(0, -1);
  }

  return candles;
}

function calculateAO(candles) {
  const median = candles.map(
    c => (c.high + c.low) / 2
  );

  const ao = new Array(median.length).fill(null);

  for (let i = 33; i < median.length; i++) {
    let sum5 = 0;
    let sum34 = 0;

    for (let j = i - 4; j <= i; j++) {
      sum5 += median[j];
    }

    for (let j = i - 33; j <= i; j++) {
      sum34 += median[j];
    }

    ao[i] = sum5 / 5 - sum34 / 34;
  }

  return ao;
}

async function checkWatch(watch) {
  const raw = await yahoo(
    watch.symbol,
    watch.timeframe
  );

  const candles = completedCandles(
    raw,
    watch.timeframe
  );

  const ao = calculateAO(candles);

  let i = ao.length - 1;

  while (i >= 0 && ao[i] === null) i--;

  if (i < 1) {
    throw new Error("Not enough AO data");
  }

  const previous = ao[i - 1];
  const current = ao[i];

  let direction = null;

  if (previous <= 0 && current > 0) {
    direction = "BULLISH";
  }

  if (previous >= 0 && current < 0) {
    direction = "BEARISH";
  }

  return {
    direction,
    previous,
    current,
    candle: candles[i],
    candleTime: candles[i].time
  };
}

function price(p) {
  if (p >= 1000) return p.toFixed(2);
  if (p >= 10) return p.toFixed(4);
  return p.toFixed(6);
}


function ema(values, period) {
  if (values.length < period) return null;

  const multiplier = 2 / (period + 1);
  let value = values
    .slice(0, period)
    .reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < values.length; i++) {
    value =
      (values[i] - value) * multiplier +
      value;
  }

  return value;
}

function detectPullback(candles) {
  if (!candles || candles.length < 50) {
    return {
      status: "NO CLEAR TREND",
      direction: "NEUTRAL",
      trend: "NEUTRAL",
      price: null
    };
  }

  const closes = candles.map(c => c.close);
  const ema20 = ema(closes, 20);
  const ema50 = ema(closes, 50);
  const priceNow = closes[closes.length - 1];

  if (ema20 === null || ema50 === null) {
    return {
      status: "NO CLEAR TREND",
      direction: "NEUTRAL",
      trend: "NEUTRAL",
      price: priceNow
    };
  }

  let trend = "NEUTRAL";

  if (ema20 > ema50) {
    trend = "BULLISH";
  } else if (ema20 < ema50) {
    trend = "BEARISH";
  }

  const recent = closes.slice(-8);

  if (trend === "BULLISH") {
    const highest = Math.max(...recent);

    if (priceNow < highest && priceNow >= ema50) {
      return {
        status: "ACTIVE",
        direction: "BULLISH",
        trend,
        price: priceNow
      };
    }

    if (
      priceNow > ema20 &&
      recent[recent.length - 2] <= ema20
    ) {
      return {
        status: "ENDED",
        direction: "BULLISH",
        trend,
        price: priceNow
      };
    }
  }

  if (trend === "BEARISH") {
    const lowest = Math.min(...recent);

    if (priceNow > lowest && priceNow <= ema50) {
      return {
        status: "ACTIVE",
        direction: "BEARISH",
        trend,
        price: priceNow
      };
    }

    if (
      priceNow < ema20 &&
      recent[recent.length - 2] >= ema20
    ) {
      return {
        status: "ENDED",
        direction: "BEARISH",
        trend,
        price: priceNow
      };
    }
  }

  return {
    status: "IN TREND",
    direction: trend,
    trend,
    price: priceNow
  };
}

async function command(env, chatId, text) {
  const parts = text.trim().split(/\s+/);
  const cmd = parts[0].toLowerCase().split("@")[0];

  if (cmd === "/start" || cmd === "/help") {
    await send(
      env,
      chatId,
      `AO ZERO-CROSS BOT

Commands:

/watch EURUSD 1H
/watch GBPJPY 4H
/watch XAUUSD 1H
/watch BTCUSD 15M
/watch AAPL 1H
/watch SPY 1D

/pullback GBPUSD 1H
/pullback EURUSD 4H

/stop EURUSD 1H
/list
/status

Timeframes:
15M, 1H, 4H, 1D

You can use any Yahoo Finance-supported asset symbol.`
    );
    return;
  }

  if (cmd === "/pullback") {
    if (parts.length !== 3) {
      await send(
        env,
        chatId,
        "Usage:\n/pullback GBPUSD 1H"
      );
      return;
    }

    const input = parts[1];
    const timeframe = parts[2].toUpperCase();

    if (!TF[timeframe]) {
      await send(
        env,
        chatId,
        "Invalid timeframe.\nUse 15M, 1H, 4H or 1D."
      );
      return;
    }

    const symbol = yahooSymbol(input);

    try {
      const raw = await yahoo(symbol, timeframe);
      const candles = completedCandles(raw, timeframe);

      if (candles.length < 50) {
        throw new Error("Not enough market data");
      }

      const result = detectPullback(candles);

      let out =
        `↩️ ${displaySymbol(symbol)} PULLBACK\n\n` +
        `⏱️ ${timeframe}\n` +
        `Status: ${result.status}\n` +
        `Direction: ${result.direction}\n` +
        `Price: ${price(result.price)}\n` +
        `Trend: ${result.trend}`;

      await send(env, chatId, out);

    } catch (e) {
      await send(
        env,
        chatId,
        `❌ Could not analyze pullback for ${input} ${timeframe}.`
      );
    }

    return;
  }

  if (cmd === "/watch") {
    if (parts.length !== 3) {
      await send(
        env,
        chatId,
        "Usage:\n/watch EURUSD 1H"
      );
      return;
    }

    const input = parts[1];
    const timeframe = parts[2].toUpperCase();

    if (!TF[timeframe]) {
      await send(
        env,
        chatId,
        "Invalid timeframe.\nUse 15M, 1H, 4H or 1D."
      );
      return;
    }

    const symbol = yahooSymbol(input);

    // Verify that Yahoo actually provides data.
    try {
      const data = await yahoo(symbol, timeframe);

      if (data.length < 35) {
        throw new Error("Not enough market data");
      }
    } catch (e) {
      await send(
        env,
        chatId,
        `❌ Could not find usable market data for:

${input}

Try a Yahoo Finance symbol such as:
EURUSD
AAPL
BTCUSD
GC=F`
      );
      return;
    }

    await env.DB.prepare(
      `INSERT INTO watches
       (chat_id, symbol, timeframe, initialized, last_candle)
       VALUES (?, ?, ?, 0, NULL)
       ON CONFLICT(chat_id, symbol, timeframe)
       DO UPDATE SET initialized=0, last_candle=NULL`
    )
      .bind(String(chatId), symbol, timeframe)
      .run();

    await send(
      env,
      chatId,
      `👀 WATCHING

Asset: ${displaySymbol(symbol)}
Timeframe: ${timeframe}

AO zero-cross alerts are now enabled.`
    );

    return;
  }

  if (cmd === "/stop") {
    if (parts.length !== 3) {
      await send(
        env,
        chatId,
        "Usage:\n/stop EURUSD 1H"
      );
      return;
    }

    const symbol = yahooSymbol(parts[1]);
    const timeframe = parts[2].toUpperCase();

    const result = await env.DB.prepare(
      `DELETE FROM watches
       WHERE chat_id=? AND symbol=? AND timeframe=?`
    )
      .bind(String(chatId), symbol, timeframe)
      .run();

    await send(
      env,
      chatId,
      result.meta.changes
        ? `🛑 STOPPED\n${displaySymbol(symbol)} ${timeframe}`
        : "That watch is not active."
    );

    return;
  }

  if (cmd === "/list" || cmd === "/status") {
    const result = await env.DB.prepare(
      `SELECT symbol,timeframe
       FROM watches
       WHERE chat_id=?
       ORDER BY symbol,timeframe`
    )
      .bind(String(chatId))
      .all();

    const watches = result.results || [];

    if (!watches.length) {
      await send(
        env,
        chatId,
        "📋 ACTIVE WATCHES\n\nNone."
      );
      return;
    }

    let out =
      "📊 AO ZERO-CROSS SCANNER\n\nACTIVE WATCHES\n\n";

    for (const w of watches) {
      out += `🟢 ${displaySymbol(w.symbol)} — ${w.timeframe}\n`;
    }

    out += "\nScanner: ONLINE";

    await send(env, chatId, out);
    return;
  }

  await send(
    env,
    chatId,
    "Unknown command.\nUse /help"
  );
}

async function scan(env) {
  const result = await env.DB.prepare(
    `SELECT * FROM watches`
  ).all();

  for (const watch of result.results || []) {
    try {
      const signal = await checkWatch(watch);

      if (
        String(watch.last_candle) ===
        String(signal.candleTime)
      ) {
        continue;
      }

      if (!watch.initialized) {
        await env.DB.prepare(
          `UPDATE watches
           SET initialized=1,last_candle=?
           WHERE id=?`
        )
          .bind(
            String(signal.candleTime),
            watch.id
          )
          .run();

        continue;
      }

      await env.DB.prepare(
        `UPDATE watches
         SET last_candle=?
         WHERE id=?`
      )
        .bind(
          String(signal.candleTime),
          watch.id
        )
        .run();

      if (!signal.direction) continue;

      const title =
        signal.direction === "BULLISH"
          ? "🟢 AO BULLISH ZERO CROSS"
          : "🔴 AO BEARISH ZERO CROSS";

      const msg =
        `${title}\n\n` +
        `Asset: ${displaySymbol(watch.symbol)}\n` +
        `Timeframe: ${watch.timeframe}\n` +
        `Price: ${price(signal.candle.close)}\n\n` +
        `AO: ${signal.previous.toExponential(4)} → ` +
        `${signal.current.toExponential(4)}\n` +
        `Candle: ${new Date(
          signal.candleTime * 1000
        ).toISOString()}`;

      await send(
        env,
        watch.chat_id,
        msg
      );

    } catch (e) {
      console.log(
        `Scan failed: ${watch.symbol} ${watch.timeframe}`,
        e
      );
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/") {
      return new Response(
        "AO Zero-Cross Bot is online."
      );
    }

    if (
      url.pathname === "/telegram" &&
      request.method === "POST"
    ) {
      const update = await request.json();

      if (
        update.message?.chat?.id &&
        update.message?.text
      ) {
        await command(
          env,
          update.message.chat.id,
          update.message.text
        );
      }

      return new Response("OK");
    }

    return new Response("Not found", {
      status: 404
    });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(scan(env));
  }
};
