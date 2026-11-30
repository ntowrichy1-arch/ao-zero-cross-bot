import json
import os
import re
import sys

import pandas as pd
import requests
import yfinance as yf

TOKEN = os.environ["TELEGRAM_BOT_TOKEN"]
BASE = f"https://api.telegram.org/bot{TOKEN}"
STATE_FILE = "state.json"

TIMEFRAMES = {
    "15M": "15m",
    "1H": "1h",
    "4H": "4h",
    "1D": "1d",
}


def load_state():
    if not os.path.exists(STATE_FILE):
        return {"offset": 0, "chats": [], "watches": {}}

    try:
        with open(STATE_FILE, "r") as f:
            state = json.load(f)

        state.setdefault("offset", 0)
        state.setdefault("chats", [])
        state.setdefault("watches", {})
        return state

    except Exception:
        return {"offset": 0, "chats": [], "watches": {}}


def save_state(state):
    with open(STATE_FILE, "w") as f:
        json.dump(state, f, indent=2)


def telegram(method, data=None):
    r = requests.post(
        f"{BASE}/{method}",
        json=data or {},
        timeout=30
    )
    r.raise_for_status()

    result = r.json()

    if not result.get("ok"):
        raise RuntimeError(result)

    return result.get("result")


def send_message(chat_id, text):
    telegram(
        "sendMessage",
        {
            "chat_id": chat_id,
            "text": text
        }
    )


def normalize_symbol(symbol):
    s = symbol.upper().strip()

    if s.endswith("=X"):
        return s

    if re.fullmatch(r"[A-Z]{6}", s):
        return s + "=X"

    crypto = {
        "BTC": "BTC-USD",
        "ETH": "ETH-USD",
        "SOL": "SOL-USD",
        "XRP": "XRP-USD",
        "BNB": "BNB-USD",
        "DOGE": "DOGE-USD",
        "ADA": "ADA-USD",
        "AVAX": "AVAX-USD",
        "DOT": "DOT-USD",
        "LINK": "LINK-USD",
    }

    return crypto.get(s, s)


def display_symbol(symbol):
    if symbol.endswith("=X"):
        return symbol[:-2]

    if symbol.endswith("-USD"):
        return symbol[:-4] + "USD"

    return symbol


def get_data(symbol, tf):
    if tf == "15M":
        period = "10d"
        interval = "15m"

    elif tf == "1H":
        period = "30d"
        interval = "1h"

    elif tf == "4H":
        period = "60d"
        interval = "1h"

    else:
        period = "1y"
        interval = "1d"

    df = yf.download(
        symbol,
        period=period,
        interval=interval,
        auto_adjust=False,
        progress=False,
        threads=False
    )

    if df.empty:
        raise RuntimeError("No market data")

    if isinstance(df.columns, pd.MultiIndex):
        df.columns = df.columns.get_level_values(0)

    df = df[["High", "Low", "Close"]].dropna()

    if tf == "4H":
        df = df.resample("4h").agg({
            "High": "max",
            "Low": "min",
            "Close": "last"
        }).dropna()

    if len(df) < 40:
        raise RuntimeError("Not enough candles")

    return df


def calculate_ao(df):
    median_price = (df["High"] + df["Low"]) / 2

    ao = (
        median_price.rolling(5).mean()
        -
        median_price.rolling(34).mean()
    )

    return ao.dropna()


def check_cross(symbol, tf):
    df = get_data(symbol, tf)
    ao = calculate_ao(df)

    if len(ao) < 2:
        raise RuntimeError("AO unavailable")

    previous = float(ao.iloc[-2])
    current = float(ao.iloc[-1])

    candle = str(ao.index[-1])
    price = float(df["Close"].iloc[-1])

    if previous <= 0 < current:
        direction = "BULLISH"
    elif previous >= 0 > current:
        direction = "BEARISH"
    else:
        direction = None

    return direction, previous, current, candle, price


def format_price(price):
    if price >= 1000:
        return f"{price:,.2f}"

    if price >= 10:
        return f"{price:.4f}"

    return f"{price:.6f}"


def process_command(state, chat_id, text):

    parts = text.strip().split()

    if not parts:
        return

    command = parts[0].lower().split("@")[0]

    if chat_id not in state["chats"]:
        state["chats"].append(chat_id)

    if command in ["/start", "/help"]:

        send_message(
            chat_id,
            "AO ZERO-CROSS BOT\n\n"
            "Commands:\n\n"
            "/watch EURUSD 1H\n"
            "/watch GBPUSD 4H\n"
            "/watch BTCUSD 15M\n\n"
            "/stop EURUSD 1H\n"
            "/list\n"
            "/status\n\n"
            "Timeframes: 15M, 1H, 4H, 1D"
        )

        return

    if command == "/watch":

        if len(parts) != 3:
            send_message(
                chat_id,
                "Usage:\n/watch EURUSD 1H"
            )
            return

        symbol = normalize_symbol(parts[1])
        tf = parts[2].upper()

        if tf not in TIMEFRAMES:
            send_message(
                chat_id,
                "Invalid timeframe.\n"
                "Use 15M, 1H, 4H or 1D."
            )
            return

        key = f"{chat_id}:{symbol}:{tf}"

        state["watches"][key] = {
            "chat_id": chat_id,
            "symbol": symbol,
            "tf": tf,
            "initialized": False,
            "last_candle": None
        }

        send_message(
            chat_id,
            f"👀 WATCHING\n\n"
            f"Asset: {display_symbol(symbol)}\n"
            f"Timeframe: {tf}\n\n"
            f"I will alert only when AO crosses "
            f"the zero line on a completed candle."
        )

        return

    if command == "/stop":

        if len(parts) != 3:
            send_message(
                chat_id,
                "Usage:\n/stop EURUSD 1H"
            )
            return

        symbol = normalize_symbol(parts[1])
        tf = parts[2].upper()

        key = f"{chat_id}:{symbol}:{tf}"

        if key in state["watches"]:
            del state["watches"][key]

            send_message(
                chat_id,
                f"🛑 STOPPED\n"
                f"{display_symbol(symbol)} {tf}"
            )
        else:
            send_message(
                chat_id,
                "That asset/timeframe isn't being watched."
            )

        return

    if command in ["/list", "/status"]:

        watches = [
            w for w in state["watches"].values()
            if w["chat_id"] == chat_id
        ]

        if not watches:
            send_message(
                chat_id,
                "No active watches.\n\n"
                "Example:\n"
                "/watch EURUSD 1H"
            )
            return

        message = "📋 ACTIVE WATCHES\n\n"

        for w in watches:
            message += (
                f"• {display_symbol(w['symbol'])}"
                f" — {w['tf']}\n"
            )

        send_message(chat_id, message)
        return

    send_message(
        chat_id,
        "Unknown command.\nUse /help"
    )


def poll_telegram(state):

    updates = telegram(
        "getUpdates",
        {
            "offset": state["offset"],
            "timeout": 1,
            "allowed_updates": ["message"]
        }
    )

    for update in updates:

        state["offset"] = (
            int(update["update_id"]) + 1
        )

        message = update.get("message", {})
        chat = message.get("chat", {})
        text = message.get("text")

        if text and chat.get("id") is not None:

            process_command(
                state,
                int(chat["id"]),
                text
            )


def scan_watches(state):

    for key, watch in list(
        state["watches"].items()
    ):

        try:

            direction, previous, current, candle, price = (
                check_cross(
                    watch["symbol"],
                    watch["tf"]
                )
            )

            if watch["last_candle"] == candle:
                continue

            if not watch["initialized"]:

                watch["initialized"] = True
                watch["last_candle"] = candle

                continue

            watch["last_candle"] = candle

            if direction is None:
                continue

            if direction == "BULLISH":

                title = "🟢 AO BULLISH ZERO CROSS"

            else:

                title = "🔴 AO BEARISH ZERO CROSS"

            message = (
                f"{title}\n\n"
                f"Asset: {display_symbol(watch['symbol'])}\n"
                f"Timeframe: {watch['tf']}\n"
                f"Price: {format_price(price)}\n\n"
                f"AO: {previous:.8g} → {current:.8g}\n"
                f"Candle: {candle}"
            )

            send_message(
                watch["chat_id"],
                message
            )

        except Exception as e:

            print(
                f"ERROR {key}: {e}",
                file=sys.stderr
            )


def main():

    state = load_state()

    poll_telegram(state)

    scan_watches(state)

    save_state(state)

    print(
        f"Completed. "
        f"Watches={len(state['watches'])}"
    )


if __name__ == "__main__":
    main()
