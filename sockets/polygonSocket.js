import WebSocket from "ws";
import EventEmitter from "events";
import { endpoints, key as defaultKey } from "../config/polygon.js";

function cleanSymbol(value = "") {
  return String(value || "")
    .trim()
    .toUpperCase()
    .replace(/^(OANDA:|FOREX:|FX:|CURRENCY:|NASDAQ:|INDEX:|TVC:|BINANCE:|C:|X:|I:)/, "")
    .replace(/[^A-Z0-9]/g, "");
}

function quoteNumber(...values) {
  for (const value of values) {
    const number = Number(value);
    if (Number.isFinite(number) && number > 0) return number;
  }
  return null;
}

export default class PolygonSocket extends EventEmitter {
  constructor(opts = {}) {
    super();

    this.apiKey = opts.apiKey || defaultKey || null;
    this.ws = {};
    this.reconnectBase = Number(opts.reconnectBase) || 1500;
    this.priceHandler = opts.priceHandler || global.priceHandler || (global.priceHandler = { prices: {} });
    this.priceCache = global.priceCache || (global.priceCache = {});
    this.onPrice = typeof opts.onPrice === "function" ? opts.onPrice : null;
    this.onOpen = typeof opts.onOpen === "function" ? opts.onOpen : null;
    this.onClose = typeof opts.onClose === "function" ? opts.onClose : null;
    this.onError = typeof opts.onError === "function" ? opts.onError : null;
    this.authenticated = new Set();
    this.notifiedOpen = new Set();
    this.subscriptions = new Map();
    this.sentSubscriptions = new Map();
    this.reconnectTimers = new Map();
  }

  _cleanSymbol(symbol) {
    return cleanSymbol(symbol);
  }

  _guessClass(symbol) {
    const raw = String(symbol || "").toUpperCase();
    const clean = cleanSymbol(raw);

    if (/^(BTC|ETH|SOL|BNB|ADA|XRP|DOGE|LTC|BCH|AVAX|DOT|LINK)/.test(clean) ||
        raw.startsWith("X:") || raw.startsWith("BINANCE:")) return "crypto";

    if (/^[A-Z]{6}$/.test(clean) || raw.startsWith("C:") ||
        raw.startsWith("OANDA:") || raw.startsWith("FOREX:") ||
        raw.startsWith("FX:")) return "forex";

    if (clean.includes("SPX") || raw.startsWith("I:") || raw.startsWith("INDEX:")) return "indices";
    return "stocks";
  }

  _getEndpoint(market) {
    return endpoints?.[market] || null;
  }

  _subscriptionParams(symbol, kind = "trades", market = this._guessClass(symbol)) {
    const clean = this._cleanSymbol(symbol);
    if (!clean) return null;

    if (market === "forex") {
      // Massive/Polygon Forex quote topics use C.EUR-USD (not T.C:EURUSD).
      if (!/^[A-Z]{6}$/.test(clean)) return null;
      return `C.${clean.slice(0, 3)}-${clean.slice(3, 6)}`;
    }

    if (market === "crypto") {
      const pair = clean.length > 3 && !clean.includes("-")
        ? `${clean.slice(0, -3)}-${clean.slice(-3)}`
        : clean;
      return kind === "quotes" ? `XQ.${pair}` : `XT.${pair}`;
    }

    if (market === "indices") {
      return `A.${clean}`;
    }

    return kind === "quotes" ? `Q.${clean}` : `T.${clean}`;
  }

  _sendPending(market) {
    const ws = this.ws[market];
    if (!ws || ws.readyState !== WebSocket.OPEN || !this.authenticated.has(market)) return;

    const pending = this.subscriptions.get(market) || new Set();
    if (!this.sentSubscriptions.has(market)) this.sentSubscriptions.set(market, new Set());
    const sent = this.sentSubscriptions.get(market);

    for (const topic of pending) {
      if (sent.has(topic)) continue;
      try {
        ws.send(JSON.stringify({ action: "subscribe", params: topic }));
        sent.add(topic);
      } catch (error) {
        this._notifyError(error, market);
      }
    }
  }

  _notifyError(error, market) {
    const err = error instanceof Error ? error : new Error(String(error || "WebSocket error"));
    this.emit("market_error", { market, error: err });
    try { this.onError?.(err, market); } catch {}
  }

  connect() {
    for (const market of Object.keys(endpoints || {})) {
      this._connect(market);
    }
    return this;
  }

  _connect(market) {
    const url = this._getEndpoint(market);
    if (!url) return;

    const existing = this.ws[market];
    if (existing && (existing.readyState === WebSocket.OPEN || existing.readyState === WebSocket.CONNECTING)) return;

    let ws;
    try {
      ws = new WebSocket(url);
    } catch (error) {
      this._scheduleReconnect(market);
      this._notifyError(error, market);
      return;
    }

    this.ws[market] = ws;
    this.authenticated.delete(market);
    this.notifiedOpen.delete(market);
    this.sentSubscriptions.set(market, new Set());

    ws.on("open", () => {
      if (this.apiKey) {
        ws.send(JSON.stringify({ action: "auth", params: this.apiKey }));
      } else {
        this.authenticated.add(market);
        this._sendPending(market);
        this._notifyOpen(market);
      }
    });

    ws.on("message", (message) => {
      let parsed;
      try {
        parsed = JSON.parse(message.toString());
      } catch {
        return;
      }

      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (!item || typeof item !== "object") continue;

        if (String(item.ev || "").toLowerCase() === "status") {
          const status = String(item.status || "").toLowerCase();
          if (status === "auth_success" || status === "auth_successful") {
            this.authenticated.add(market);
            this._sendPending(market);
            this._notifyOpen(market);
          } else if (status.includes("auth") && status.includes("fail")) {
            this._notifyError(new Error(item.message || "Market data authentication failed"), market);
          }
          this.emit("status", { market, ...item });
          continue;
        }

        this._ingestMarketMessage(market, item);
      }
    });

    ws.on("close", (code, reason) => {
      this.authenticated.delete(market);
      this.notifiedOpen.delete(market);
      this.sentSubscriptions.set(market, new Set());
      try { this.onClose?.({ market, code, reason: reason?.toString?.() || "" }); } catch {}
      this._scheduleReconnect(market);
    });

    ws.on("error", (error) => {
      this._notifyError(error, market);
      // The close event schedules reconnection; schedule here only if no close follows.
      this._scheduleReconnect(market);
    });
  }

  _notifyOpen(market) {
    if (this.notifiedOpen.has(market)) return;
    this.notifiedOpen.add(market);
    this.emit("authenticated", { market });
    try { this.onOpen?.({ market }); } catch (error) { this._notifyError(error, market); }
  }

  _scheduleReconnect(market) {
    if (this.reconnectTimers.has(market)) return;
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(market);
      this._connect(market);
    }, this.reconnectBase);
    timer.unref?.();
    this.reconnectTimers.set(market, timer);
  }

  _ingestMarketMessage(market, item) {
    const event = String(item.ev || "").toUpperCase();
    let rawSymbol = null;
    let bid = null;
    let ask = null;
    let price = null;

    if (market === "forex" || event === "C") {
      // Forex BBO messages carry the pair in p, ask in a and bid in b.
      rawSymbol = item.pair || item.p || item.symbol || item.ticker;
      bid = quoteNumber(item.bid, item.b);
      ask = quoteNumber(item.ask, item.a);
      if (bid && ask) price = (bid + ask) / 2;
      else price = bid || ask || quoteNumber(item.c, item.price, item.close);
    } else {
      rawSymbol = item.sym || item.symbol || item.ticker || item.T || item.pair || item.s;
      bid = quoteNumber(item.bid, item.bp, item.b);
      ask = quoteNumber(item.ask, item.ap, item.a);

      if (event === "Q" || event === "XQ") {
        if (bid && ask) price = (bid + ask) / 2;
        else price = bid || ask;
      } else {
        price = quoteNumber(item.price, item.last, item.p, item.c, item.close, item.lp);
      }
    }

    const symbol = this._cleanSymbol(rawSymbol);
    if (!symbol || !Number.isFinite(price) || price <= 0) return;

    const payload = {
      symbol,
      price,
      bid,
      ask,
      updatedAt: Date.now(),
      raw: item,
      source: market === "forex" ? "massive-forex-quotes" : "massive-websocket",
    };

    if (this.priceHandler?.prices instanceof Map) {
      this.priceHandler.prices.set(symbol, payload);
    } else if (this.priceHandler?.prices && typeof this.priceHandler.prices === "object") {
      this.priceHandler.prices[symbol] = payload;
    }

    this.priceCache[symbol] = price;
    this.emit("price", payload);

    if (this.onPrice) {
      Promise.resolve(this.onPrice(payload)).catch((error) => this._notifyError(error, market));
    }
  }

  subscribe(symbol, kind = "trades") {
    const market = this._guessClass(symbol);
    const topic = this._subscriptionParams(symbol, kind, market);
    if (!topic) return false;

    if (!this.subscriptions.has(market)) this.subscriptions.set(market, new Set());
    this.subscriptions.get(market).add(topic);

    this._sendPending(market);
    return true;
  }

  unsubscribe(symbol, kind = "trades") {
    const market = this._guessClass(symbol);
    const topic = this._subscriptionParams(symbol, kind, market);
    if (!topic) return false;

    this.subscriptions.get(market)?.delete(topic);
    this.sentSubscriptions.get(market)?.delete(topic);
    const ws = this.ws[market];
    if (ws && ws.readyState === WebSocket.OPEN && this.authenticated.has(market)) {
      ws.send(JSON.stringify({ action: "unsubscribe", params: topic }));
    }
    return true;
  }
}
