import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";
import mongoose from "mongoose";
import { createServer } from "http";
import { Server as IOServer } from "socket.io";
import fs from "fs";

import helmet from "helmet";
import compression from "compression";
import rateLimit from "express-rate-limit";
import mongoSanitize from "express-mongo-sanitize";
import xss from "xss-clean";
import jwt from "jsonwebtoken";
import multer from "multer";

import { connectDB } from "./config/db.js";
import authRoutes from "./routes/auth.routes.js";
import userRoutes from "./routes/user.routes.js";
import verificationRoutes from "./routes/verification.routes.js";
import walletRoutes from "./routes/wallet.routes.js";
import positionsRoutes from "./routes/positions.routes.js";
import tradeRoutes from "./routes/trade.routes.js";
import accountRoutes from "./routes/account.routes.js";
import passwordRoutes from "./routes/password.routes.js";
import withdrawRoutes from "./routes/withdraw.routes.js";
import depositRoutes from "./routes/deposit.routes.js";
import { startRiskWatcher } from "./jobs/risk.job.js";
import { startMemoriaExpansiva } from "./services/memoria-expansiva.js";

import PolygonSocket from "./sockets/polygonSocket.js";
import PriceHandler from "./utils/priceHandler.js";
import marketRoutesFactory from "./routes/market.routes.js";
import sendEmail from "./utils/sendEmail.js";

import User from "./models/user.model.js";
import Wallet from "./models/wallet.model.js";
import Position from "./models/position.model.js";

// ======================================================
// CONFIGURACIÓN SERVIDOR
// ======================================================

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({
  path:
    process.env.NODE_ENV === "production"
      ? undefined
      : path.resolve(__dirname, ".env"),
});

const app = express(); // <--- app debe declararse antes de usarlo
app.set("trust proxy", 1);
app.disable("x-powered-by");

// Alias de compatibilidad: la vista privada vive dentro de public/index.html.
// Mantener esta ruta antes del middleware estático evita que /dashboard.html quede sin documento.
app.get("/dashboard.html", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"), (err) => {
    if (!err) return;
    if (res.headersSent || res.destroyed || res.writableEnded) return;
    console.error("Error sirviendo la aplicación en /dashboard.html:", err);
    res.status(err.status || 500).send("Error loading app");
  });
});

connectDB();

mongoose.connection.on("connected", () => {
  console.log("✅ MongoDB conectado. DB:", mongoose.connection.name);
  try {
    const intervalMs = Math.max(1000, Number(process.env.RISK_JOB_INTERVAL_MS) || 2000);
    const alertThreshold = 30;
    const closeThreshold = 10;
    const stopFn = startRiskWatcher({ intervalMs, alertThreshold, closeThreshold });
    if (typeof stopFn === "function") global.stopRiskWatcher = stopFn;
    startInternalMarketTicker();
    console.log(`🛡️ Risk watcher iniciado (interval=${intervalMs}ms alert=${alertThreshold}% close=${closeThreshold}%)`);
  } catch (e) {
    console.error("Error iniciando risk watcher:", e);
  }
});

mongoose.connection.on("error", (err) => console.error("❌ Mongo error:", err));
mongoose.connection.on("disconnected", () => console.warn("⚠️ Mongo desconectado"));

app.use(helmet({ contentSecurityPolicy: false }));
app.use(compression());
app.use(mongoSanitize());
app.use(xss());

const allowedOrigins = new Set(
  [
    process.env.CLIENT_URL,
    process.env.BASE_URL,
    "http://localhost:3000",
    "http://127.0.0.1:3000",
    "http://localhost:4000",
    "http://127.0.0.1:4000",
    "https://leones-broker-production.up.railway.app",
    "https://leonesbr.pro",
  ].filter(Boolean)
);

const corsOptions = {
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    if (allowedOrigins.has(origin)) return callback(null, true);
    try {
      const url = new URL(origin);
      if (url.hostname === "localhost" || url.hostname === "127.0.0.1") return callback(null, true);
    } catch {}
    console.warn("CORS denied for origin:", origin);
    callback(new Error("Not allowed by CORS"));
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
};

app.use(cors(corsOptions));
app.options("*", cors(corsOptions));

app.use((req, res, next) => {
  console.log(`${new Date().toISOString()} › ${req.method} ${req.originalUrl}`);
  next();
});

app.use(express.json({ limit: "10mb", verify: (req, res, buffer) => { req.rawBody = Buffer.from(buffer); } }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, "public"), {
  // Cache control only for public static assets; API responses are not cached here.
  maxAge: 0,
  setHeaders(res, filePath) {
    const extension = path.extname(filePath).toLowerCase();
    if (extension === ".js" || extension === ".css") {
      res.setHeader("Cache-Control", "no-cache");
      return;
    }
    if ([".avif", ".webp", ".png", ".jpg", ".jpeg", ".gif", ".svg", ".ico", ".woff", ".woff2", ".ttf"].includes(extension)) {
      res.setHeader("Cache-Control", "public, max-age=3600");
      return;
    }
    res.setHeader("Cache-Control", "no-cache");
  }
}));
app.use("/uploads", express.static(path.join(process.cwd(), "uploads")));
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5000,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS",
});

app.use("/api", limiter);
app.use("/api/password", passwordRoutes);
app.use("/api/withdraws", withdrawRoutes);

// ======================================================
// HELPERS AUTH
// ======================================================


// ======================================================
// DOCUMENT UPLOAD STORAGE
// ======================================================

const documentsDir = path.join(
  process.cwd(),
  "uploads",
  "documents"
);

if (!fs.existsSync(documentsDir)) {
  fs.mkdirSync(documentsDir, {
    recursive: true,
  });
}

const documentStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, documentsDir);
  },

  filename: (req, file, cb) => {
    const unique =
      Date.now() +
      "-" +
      Math.round(Math.random() * 1e9);

    cb(
      null,
      unique + path.extname(file.originalname)
    );
  },
});

const uploadDocument = multer({
  storage: documentStorage,

  limits: {
    fileSize: 10 * 1024 * 1024,
  },
});

// ======================================================
// DOCUMENTS (CLIENTE Y ADMIN)
// ======================================================

// Modelo Document
const documentSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  type: { type: String, default: "identity" },
  documentUrl: { type: String, required: true },
  status: { type: String, enum: ["pending","approved","rejected"], default: "pending" },
  adminNote: { type: String, default: "" },
}, { timestamps: true });

const Document = mongoose.models.Document || mongoose.model("Document", documentSchema);

// Rutas Document

// Admin
app.get("/api/admin/documents", requireAdmin, async (req, res) => {
  const docs = await Document.find().sort({ createdAt: -1 });
  res.json({ ok: true, count: docs.length, documents: docs });
});

// Cliente
app.get("/api/documents", async (req, res) => {
  const user = await safeGetUserFromBearer(req);
  if (!user) return res.status(401).json({ ok: false, error: "Unauthorized" });
  const docs = await Document.find({ userId: user._id }).sort({ createdAt: -1 });
  res.json({ ok: true, count: docs.length, documents: docs });
});

// ======================================================
// SOCKET.IO & SERVER
// ======================================================

const httpServer = createServer(app);
const io = new IOServer(httpServer, {
  cors: {
    origin: Array.from(allowedOrigins).length ? Array.from(allowedOrigins) : process.env.CLIENT_URL || "*",
    methods: ["GET", "POST"],
    credentials: true,
  },
});

const priceHandler = new PriceHandler(io);
global.priceHandler = priceHandler;
app.locals.sendEmail = sendEmail;
app.locals.priceHandler = priceHandler;



/* ======================================================
   HELPERS
   ====================================================== */

const openTradeLocks = new Map();
const liveSyncTimers = new Map();
const activeOrders = new Set();
const internalMarketState = new Map();
const internalActiveSymbols = new Set();
let internalMarketTimer = null;

function makeOpenLockKey(userId, symbol, side, qty) {
  return `${String(userId || "")}:${String(symbol || "")}:${String(side || "")}:${String(qty || "")}`;
}

function makeCloseLockKey(userId, positionId) {
  return `close:${String(userId || "")}:${String(positionId || "")}`;
}

function withOpenLock(key, ttlMs = 1500) {
  const now = Date.now();
  const until = openTradeLocks.get(key) || 0;
  if (until > now) return false;

  openTradeLocks.set(key, now + ttlMs);
  const t = setTimeout(() => {
    const current = openTradeLocks.get(key) || 0;
    if (current <= Date.now()) openTradeLocks.delete(key);
  }, ttlMs + 100);
  if (t && typeof t.unref === "function") t.unref();
  return true;
}

function releaseOpenLock(key) {
  openTradeLocks.delete(key);
}

function withActiveOrder(key, ttlMs = 2500) {
  if (activeOrders.has(key)) return false;
  activeOrders.add(key);
  const t = setTimeout(() => activeOrders.delete(key), ttlMs);
  if (t && typeof t.unref === "function") t.unref();
  return true;
}

function releaseActiveOrder(key) {
  activeOrders.delete(key);
}

function isInternalMarketMode() {
  return String(process.env.TRADING_PRICE_MODE || "internal").trim().toLowerCase() !== "disabled";
}

function getInternalMarketConfig(symbol) {
  const clean = normalizeSymbol(symbol);
  const basePrices = {
    EURUSD: 1.07456, USDEUR: 0.93061, GBPUSD: 1.27000, USDJPY: 150.000,
    AUDUSD: 0.66000, NZDUSD: 0.61000, USDCAD: 1.35000,
    USDCHF: 0.88000, EURGBP: 0.85000, EURJPY: 161.000,
    GBPJPY: 190.000, XAUUSD: 2350.00, XAGUSD: 28.50,
    BTCUSD: 65000.00, BTCUSDT: 65000.00, ETHUSD: 3000.00,
    ETHUSDT: 3000.00, SOLUSD: 145.00, BNBUSD: 550.00,
    SPX: 5200.00, NAS100: 18500.00, AAPL: 190.00,
    TSLA: 250.00, NVDA: 900.00
  };
  const isCrypto = /^(BTC|ETH|SOL|BNB|ADA|XRP|DOGE|LTC|BCH|AVAX|DOT|LINK)/.test(clean);
  const isMetal = /^(XAU|XAG)/.test(clean);
  const isForex = /^[A-Z]{6}$/.test(clean) && !isCrypto && !isMetal;
  const isJpy = isForex && clean.endsWith("JPY");
  const basePrice = basePrices[clean] ?? (isForex ? (isJpy ? 150 : 1) : 1);
  const decimals = isJpy ? 3 : isForex ? 5 : basePrice >= 1000 ? 2 : 4;
  const spread = isJpy ? 0.004 : isForex ? 0.00004 : isMetal ? 0.04 : isCrypto ? Math.max(basePrice * 0.0002, 0.01) : Math.max(basePrice * 0.0001, 0.001);
  const step = isJpy ? 0.006 : isForex ? 0.00008 : isMetal ? 0.20 : isCrypto ? Math.max(basePrice * 0.0008, 0.01) : Math.max(basePrice * 0.0005, 0.001);
  return { clean, basePrice, decimals, spread, step };
}

function getInternalMarketQuote(symbol, advance = false) {
  const config = getInternalMarketConfig(symbol);
  if (!config.clean) return null;
  const now = Date.now();
  let state = internalMarketState.get(config.clean);
  if (!state) {
    state = { price: config.basePrice, updatedAt: now };
    internalMarketState.set(config.clean, state);
  } else if (advance && now - state.updatedAt >= 850) {
    const movement = (Math.random() - 0.5) * config.step;
    state.price = Math.max(config.basePrice * 0.0001, state.price + movement);
    state.price = Number(state.price.toFixed(config.decimals));
    state.updatedAt = now;
  }
  const mid = Number(state.price.toFixed(config.decimals));
  const halfSpread = config.spread / 2;
  return {
    symbol: config.clean,
    price: mid,
    bid: Number((mid - halfSpread).toFixed(config.decimals)),
    ask: Number((mid + halfSpread).toFixed(config.decimals)),
    ts: state.updatedAt,
    updatedAt: new Date(state.updatedAt).toISOString(),
    source: "internal-market"
  };
}

function startInternalMarketTicker() {
  if (internalMarketTimer || !isInternalMarketMode()) return;
  internalMarketTimer = setInterval(async () => {
    try {
      if (!isInternalMarketMode()) return;
      const openPositions = await Position.find({
        status: { $in: ["OPEN", "open", "Open"] }
      }).select("symbol").lean();
      for (const position of openPositions) {
        const symbol = normalizeSymbol(position.symbol);
        if (symbol) internalActiveSymbols.add(symbol);
      }
      for (const symbol of internalActiveSymbols) {
        const quote = getInternalMarketQuote(symbol, true);
        if (quote) safeStorePrice(symbol, quote.price, quote);
      }
    } catch (error) {
      console.warn("[MARKET] Error actualizando cotizaciones internas:", error?.message || error);
    }
  }, 1000);
  internalMarketTimer.unref?.();
  console.log("[MARKET] Motor interno iniciado: actualización cada segundo por instrumento abierto.");
}

function compactSymbol(value = "") {
  return String(value || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

function normalizeSymbol(symbol = "") {
  return String(symbol || "")
    .trim()
    .toUpperCase()
    .replace(/^OANDA:/, "")
    .replace(/^TVC:/, "")
    .replace(/^FX:/, "")
    .replace(/^FOREX:/, "")
    .replace(/^C:/, "")
    .replace(/^X:/, "")
    .replace(/^I:/, "")
    .replace(/^INDEX:/, "")
    .replace(/^BINANCE:/, "")
    .replace(/^NASDAQ:/, "")
    .replace(/[\/:_\-]/g, "")
    .replace(/\s+/g, "")
    .trim();
}

function getMarketHint(symbol = "") {
  const clean = normalizeSymbol(symbol);
  if (!clean) return "";
  if (clean === "SPX" || clean.includes("SP500") || clean.includes("SNP")) return "index";
  if (/^[A-Z]{6}$/.test(clean)) return "forex";
  if (/^[A-Z]{3,5}USDT$/.test(clean) || /^[A-Z]{3,5}USD$/.test(clean)) return "crypto";
  if (/^[A-Z]{1,5}$/.test(clean)) return "stock";
  return "";
}

function toPolygonSymbol(value = "") {
  const clean = normalizeSymbol(value);
  if (!clean) return "";
  if (/^[A-Z]{6}$/.test(clean)) return `C:${clean}`;
  if (/^[A-Z]{3,5}USDT$/.test(clean)) return `X:${clean.slice(0, -4)}USD`;
  if (/^[A-Z]{3,5}USD$/.test(clean) && getMarketHint(clean) === "crypto") return `X:${clean.slice(0, -3)}USD`;
  if (clean === "SPX") return "I:SPX";
  return clean;
}

function buildSymbolAliases(symbol = "") {
  const raw = String(symbol || "").trim().toUpperCase();
  const noSpaces = raw.replace(/\s+/g, "");
  const noPrefix = noSpaces.includes(":") ? noSpaces.split(":").pop() : noSpaces;
  const compact = String(noPrefix).replace(/[^A-Z0-9]/g, "");
  const marketHint = getMarketHint(raw);

  const aliases = new Set([
    raw,
    noSpaces,
    noPrefix,
    compact,
    raw.replace(/^OANDA:/, ""),
    raw.replace(/^TVC:/, ""),
    raw.replace(/^C:/, ""),
    raw.replace(/^X:/, ""),
    raw.replace(/^FX:/, ""),
    raw.replace(/^BINANCE:/, ""),
    raw.replace(/^NASDAQ:/, ""),
    raw.replace(/^FOREX:/, ""),
    raw.replace(/^INDEX:/, ""),
    raw.replace(/^I:/, ""),
    raw.replace(/^B:{1}/, ""),
  ]);

  if (/^[A-Z]{6}$/.test(raw)) {
    const base = raw.slice(0, 3);
    const quote = raw.slice(3);
    aliases.add(`${base}_${quote}`);
    aliases.add(`${base}/${quote}`);
    aliases.add(`C:${raw}`);
    aliases.add(`FOREX:${raw}`);
    aliases.add(`FX:${raw}`);
    aliases.add(`TVC:${base}${quote}`);
  }

  if (/^[A-Z]{3,5}USDT$/.test(raw)) {
    const base = raw.slice(0, -4);
    aliases.add(`${base}USD`);
    aliases.add(`X:${base}USD`);
    aliases.add(`BINANCE:${base}USDT`);
    aliases.add(`BINANCE:${base}USD`);
  }

  if (/^[A-Z]{3,5}USD$/.test(raw) && marketHint === "crypto") {
    const base = raw.slice(0, -3);
    aliases.add(`${base}USDT`);
    aliases.add(`X:${base}USD`);
    aliases.add(`BINANCE:${base}USDT`);
  }

  if (raw === "SPX") {
    aliases.add("I:SPX");
    aliases.add("INDEX:SPX");
    aliases.add("^GSPC");
  }

  if (/^[A-Z]{1,5}$/.test(raw) && raw !== "SPX") {
    aliases.add(`NASDAQ:${raw}`);
  }

  return [...aliases].filter(Boolean).map((s) => String(s).trim().toUpperCase());
}

function sameMarketSymbol(a = "", b = "") {
  const x = compactSymbol(a);
  const y = compactSymbol(b);
  if (!x || !y) return false;
  return x === y || x.includes(y) || y.includes(x);
}

function findBestPriceMatch(symbol, store = {}) {
  const wanted = buildSymbolAliases(symbol);
  const keys = Object.keys(store || {});

  for (const key of keys) {
    const keyAliases = buildSymbolAliases(key);
    const keyMatch = keyAliases.some((k) => wanted.some((w) => k === w || k.includes(w) || w.includes(k)));
    if (keyMatch) return store[key];
  }

  for (const key of keys) {
    const item = store[key];
    const candidates = [
      key,
      item?.symbol,
      item?.ticker,
      item?.sym,
      item?.tvSymbol,
      item?.instrument,
      item?.marketSymbol,
      item?.asset,
      item?.name,
      item?.label,
    ].filter(Boolean);

    const found = candidates.some((candidate) => {
      const cAliases = buildSymbolAliases(candidate);
      return cAliases.some((c) => wanted.some((w) => c === w || c.includes(w) || w.includes(c)));
    });

    if (found) return item;
  }

  return null;
}

function normalizeSide(value) {
  const s = String(value || "").trim().toUpperCase();
  if (["BUY", "LONG", "BULL", "CALL"].includes(s)) return "BUY";
  if (["SELL", "SHORT", "BEAR", "PUT"].includes(s)) return "SELL";
  return "";
}

function normalizePositionSymbol(body = {}) {
  const raw = String(
    body.symbol || body.tvSymbol || body.selectedSymbol || body.chartSymbol || body.instrument || body.marketSymbol || body.market || body.ticker || body.asset || ""
  )
    .trim()
    .toUpperCase();
  return normalizeSymbol(raw);
}

const FX_CURRENCIES = new Set([
  "USD", "EUR", "GBP", "JPY", "CHF", "CAD", "AUD", "NZD",
  "SEK", "NOK", "DKK", "SGD", "HKD", "CNY", "CNH", "MXN",
  "ZAR", "TRY", "PLN", "CZK", "HUF", "ILS", "THB", "INR",
  "KRW", "BRL", "AED", "SAR", "TWD", "MYR", "IDR", "PHP"
]);

function isForexCurrencyPair(symbolValue) {
  const symbol = normalizeSymbol(symbolValue);
  if (!/^[A-Z]{6}$/.test(symbol)) return false;
  return FX_CURRENCIES.has(symbol.slice(0, 3)) && FX_CURRENCIES.has(symbol.slice(3, 6));
}

function getPositionContractSize(positionOrSymbol = {}) {
  const symbolValue = typeof positionOrSymbol === "string"
    ? positionOrSymbol
    : (positionOrSymbol.symbol || positionOrSymbol.tvSymbol || "");
  const explicit = typeof positionOrSymbol === "object"
    ? Number(positionOrSymbol.contractSize ?? positionOrSymbol.contractMultiplier)
    : NaN;
  if (Number.isFinite(explicit) && explicit > 0) return explicit;

  const symbol = normalizeSymbol(symbolValue);
  if (symbol === "XAUUSD") return 100;
  if (symbol === "XAGUSD") return 5000;
  if (isForexCurrencyPair(symbol)) return 100000;
  return 1;
}

function calculatePositionNotionalUsd(symbolValue, qtyValue, priceValue, contractSizeValue = null) {
  const symbol = normalizeSymbol(symbolValue);
  const qty = Number(qtyValue);
  const price = Number(priceValue);
  const contractSize = Number(contractSizeValue) > 0
    ? Number(contractSizeValue)
    : getPositionContractSize(symbolValue);

  if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(price) || price <= 0) return null;

  if (symbol === "XAUUSD" || symbol === "XAGUSD") {
    return qty * contractSize * price;
  }

  if (isForexCurrencyPair(symbol)) {
    const baseCurrency = symbol.slice(0, 3);
    const quoteCurrency = symbol.slice(3, 6);
    const baseUnits = qty * contractSize;

    if (quoteCurrency === "USD") return baseUnits * price;
    if (baseCurrency === "USD") return baseUnits;

    // Convertir la divisa base a USD usando cotización directa o inversa.
    const baseUsd = getCurrentPriceForSymbol(`${baseCurrency}USD`);
    if (Number.isFinite(baseUsd) && baseUsd > 0) return baseUnits * baseUsd;

    const usdBase = getCurrentPriceForSymbol(`USD${baseCurrency}`);
    if (Number.isFinite(usdBase) && usdBase > 0) return baseUnits / usdBase;

    // Respaldo para pares cruzados: convertir el valor cotizado a USD.
    const quoteAmount = baseUnits * price;
    const quoteUsd = getCurrentPriceForSymbol(`${quoteCurrency}USD`);
    if (Number.isFinite(quoteUsd) && quoteUsd > 0) return quoteAmount * quoteUsd;

    const usdQuote = getCurrentPriceForSymbol(`USD${quoteCurrency}`);
    if (Number.isFinite(usdQuote) && usdQuote > 0) return quoteAmount / usdQuote;

    return null;
  }

  return qty * contractSize * price;
}

function convertQuotePnlToUsd(symbolValue, quotePnl, currentPrice) {
  const symbol = normalizeSymbol(symbolValue);
  const amount = Number(quotePnl);
  const price = Number(currentPrice);
  if (!Number.isFinite(amount)) return null;

  if (!isForexCurrencyPair(symbol)) {
    return amount;
  }

  const baseCurrency = symbol.slice(0, 3);
  const quoteCurrency = symbol.slice(3, 6);
  if (quoteCurrency === "USD") return amount;

  if (baseCurrency === "USD" && Number.isFinite(price) && price > 0) {
    return amount / price;
  }

  const quoteUsd = getCurrentPriceForSymbol(`${quoteCurrency}USD`);
  if (Number.isFinite(quoteUsd) && quoteUsd > 0) return amount * quoteUsd;

  const usdQuote = getCurrentPriceForSymbol(`USD${quoteCurrency}`);
  if (Number.isFinite(usdQuote) && usdQuote > 0) return amount / usdQuote;

  return null;
}

function normalizeQty(body = {}) {
  const n = Number(body.qty ?? body.quantity ?? body.amount ?? body.positionSize ?? body.notional ?? body.size ?? body.volume ?? body.lots ?? body.contracts ?? body.units ?? body.lotSize);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function normalizePrice(body = {}) {
  const raw =
    body.price ??
    body.entryPrice ??
    body.entry_price ??
    body.currentPrice ??
    body.current_price ??
    body.limitPrice ??
    body.limit_price ??
    body.stopPrice ??
    body.stop_price ??
    body.openPrice ??
    body.open_price ??
    body.tvPrice ??
    body.tv_price ??
    body.lastPrice ??
    body.last_price ??
    body.marketPrice ??
    body.market_price ??
    body.quotePrice ??
    body.quote_price ??
    body.executionPrice ??
    body.execution_price ??
    body.ask ??
    body.bid ??
    body.mark ??
    null;

  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function toNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function getPriceStore() {
  try {
    const raw = priceHandler?.prices;
    if (!raw) return {};
    if (raw instanceof Map) return Object.fromEntries(raw.entries());
    if (typeof raw === "object") return raw;
    return {};
  } catch {
    return {};
  }
}

function extractQuotePrice(item = {}, depth = 0) {
  if (!item || depth > 2) return null;

  const direct =
    toNumber(item.price) ??
    toNumber(item.last) ??
    toNumber(item.close) ??
    toNumber(item.value) ??
    toNumber(item.mark) ??
    toNumber(item.mid) ??
    toNumber(item.c) ??
    toNumber(item.p) ??
    toNumber(item.lp);

  if (Number.isFinite(direct) && direct > 0) return direct;

  const ask = toNumber(item.ask ?? item.a);
  const bid = toNumber(item.bid ?? item.b);

  if (Number.isFinite(ask) && Number.isFinite(bid) && ask > 0 && bid > 0) {
    return (ask + bid) / 2;
  }

  const nestedCandidates = [
    item.results,
    item.result,
    item.data,
    item.trade,
    item.quote,
    item.lastTrade,
    item.t,
    item.q,
    item.raw,
    item.items,
    item.payload,
    item.body,
  ].filter(Boolean);

  for (const nested of nestedCandidates) {
    if (Array.isArray(nested)) {
      for (const entry of nested) {
        const px = extractQuotePrice(entry, depth + 1);
        if (Number.isFinite(px) && px > 0) return px;
      }
      continue;
    }

    if (typeof nested === "object") {
      const px = extractQuotePrice(nested, depth + 1);
      if (Number.isFinite(px) && px > 0) return px;
    }
  }

  return null;
}

function normalizeQuote(symbol, item = {}) {
  const cleanSymbol = normalizeSymbol(symbol);
  const label = item.label || item.name || (cleanSymbol.split(":").pop() || cleanSymbol).replace("_", "/");
  return {
    symbol: cleanSymbol,
    label,
    market: item.market || "Unknown",
    price: extractQuotePrice(item),
    bid: toNumber(item.bid),
    ask: toNumber(item.ask),
    open: toNumber(item.open),
    high: toNumber(item.high),
    low: toNumber(item.low),
    volume: toNumber(item.volume),
    change: toNumber(item.change),
    changePercent: toNumber(item.changePercent),
    updatedAt: item.updatedAt || item.timestamp || new Date().toISOString(),
    raw: item,
  };
}

const SAMPLE_SYMBOLS = [
  { symbol: "BINANCE:BTCUSDT", label: "BTC/USDT", market: "Crypto" },
  { symbol: "BINANCE:ETHUSDT", label: "ETH/USDT", market: "Crypto" },
  { symbol: "OANDA:EUR_USD", label: "EUR/USD", market: "Forex" },
  { symbol: "NASDAQ:AAPL", label: "AAPL", market: "Stocks" },
  { symbol: "INDEX:SPX", label: "S&P 500", market: "Indices" },
  { symbol: "BINANCE:BCHUSDT", label: "BCH/USDT", market: "Crypto" },
  { symbol: "BINANCE:ADAUSDT", label: "ADA/USDT", market: "Crypto" },
  { symbol: "FOREX:USDJPY", label: "USD/JPY", market: "Forex" },
];

async function buildQuotesArray() {
  const store = getPriceStore();

  const sampleQuotes = [];
  for (const sample of SAMPLE_SYMBOLS) {
    let found = findBestPriceMatch(sample.symbol, store);

    if (!found) {
      const live = getCurrentPriceForSymbol(sample.symbol);
      if (Number.isFinite(live) && live > 0) {
        found = { ...sample, price: live, updatedAt: new Date().toISOString() };
      }
    }

    if (!found || !Number.isFinite(extractQuotePrice(found)) || extractQuotePrice(found) <= 0) {
      try {
        const fallback = await fetchPolygonLastPrice(sample.symbol);
        if (fallback?.price && Number.isFinite(fallback.price) && fallback.price > 0) {
          found = {
            ...sample,
            symbol: sample.symbol,
            price: fallback.price,
            updatedAt: new Date().toISOString(),
            raw: fallback.raw,
          };
          safeStorePrice(sample.symbol, fallback.price, fallback.raw);
        }
      } catch {}
    }

    sampleQuotes.push(normalizeQuote(sample.symbol, found || sample));
  }

  const extraKeys = Object.keys(getPriceStore()).filter((key) => {
    return !SAMPLE_SYMBOLS.some((sample) => buildSymbolAliases(sample.symbol).some((alias) => buildSymbolAliases(key).includes(alias)));
  });

  const extraQuotes = extraKeys.map((key) => normalizeQuote(key, getPriceStore()[key] || {}));
  return [...sampleQuotes, ...extraQuotes];
}

async function buildMarketPayload() {
  const quotes = await buildQuotesArray();
  const latest = quotes.find((q) => Number.isFinite(q.price) && q.price > 0) || quotes[0] || null;
  return {
    ok: true,
    count: quotes.length,
    quotes,
    data: quotes,
    items: quotes,
    latest,
  };
}

function getCurrentPriceForSymbol(symbol) {
  const targetCompact = compactSymbol(symbol);
  if (!targetCompact) return null;

  const store = getPriceStore();

  for (const [key, item] of Object.entries(store)) {
    const candidates = [key, item?.symbol, item?.label, item?.ticker, item?.tvSymbol, item?.instrument, item?.marketSymbol, item?.asset].filter(Boolean);
    const matched = candidates.some((candidate) => {
      const c = compactSymbol(candidate);
      if (!c) return false;
      return c === targetCompact || c.includes(targetCompact) || targetCompact.includes(c) || sameMarketSymbol(c, targetCompact);
    });
    if (!matched) continue;
    const px = extractQuotePrice(item);
    if (Number.isFinite(px) && px > 0) return px;
  }

  return null;
}

async function resolvePriceWithFallback(symbol, body = {}) {
  const direct = normalizePrice(body);
  if (direct) return direct;

  const current = getCurrentPriceForSymbol(symbol);
  if (Number.isFinite(current) && current > 0) return current;

  const store = getPriceStore();
  const found = findBestPriceMatch(symbol, store);
  const extracted = extractQuotePrice(found || {});
  if (Number.isFinite(extracted) && extracted > 0) return extracted;

  const fallback = await fetchPolygonLastPrice(symbol);
  if (fallback?.price && Number.isFinite(fallback.price) && fallback.price > 0) {
    safeStorePrice(symbol, fallback.price, fallback.raw);
    return fallback.price;
  }

  return null;
}

function isClosedPosition(p = {}) {
  const status = String(p.status || p.state || p.positionStatus || "").toLowerCase().trim();
  return status.includes("close") || status === "closed" || !!p.closedAt || !!p.closed_at;
}

function computePositionPnl(position = {}, currentPrice = null) {
  const entry = Number(position.entryPrice ?? position.price ?? position.openPrice ?? 0) || 0;
  const qty = Number(position.qty ?? position.quantity ?? position.amount ?? position.positionSize ?? 0) || 0;
  const side = normalizeSide(position.side || position.direction || position.positionSide);
  const px = Number(currentPrice ?? position.currentPrice ?? entry) || entry;
  const sign = side === "SELL" ? -1 : 1;
  const contractSize = getPositionContractSize(position);
  const quotePnl = (px - entry) * qty * contractSize * sign;
  const pnlUsd = convertQuotePnlToUsd(position.symbol, quotePnl, px);
  return Number.isFinite(pnlUsd) ? pnlUsd : null;
}

function annotatePosition(position = {}) {
  const entryPrice = Number(position.entryPrice ?? position.price ?? position.openPrice ?? 0) || 0;
  // Preferir siempre la última cotización recibida; currentPrice persistido es solo respaldo.
  let currentPrice = getCurrentPriceForSymbol(position.symbol);
  if (!Number.isFinite(currentPrice) || currentPrice <= 0) currentPrice = Number(position.currentPrice);
  if (!Number.isFinite(currentPrice) || currentPrice <= 0) currentPrice = entryPrice;
  const qty = Number(position.qty ?? position.quantity ?? position.amount ?? position.positionSize ?? 0) || 0;
  const side = normalizeSide(position.side || position.direction || position.positionSide);
  const sign = side === "SELL" ? -1 : 1;
  const calculatedPnl = computePositionPnl(position, currentPrice);
  const pnl = isClosedPosition(position)
    ? (Number(position.realizedPnl ?? position.pnl ?? 0) || 0)
    : calculatedPnl;
  return { ...position, entryPrice, currentPrice, qty, pnl, unrealizedPnl: pnl, pnlCurrency: "USD", isOpen: !isClosedPosition(position) };
}

async function getUserDocFromBearer(req) {
  try {
    const auth = req.headers.authorization || req.headers.Authorization || null;
    if (!auth || !auth.toLowerCase().startsWith("bearer ")) return null;
    const token = String(auth).split(" ")[1];
    if (!token || !process.env.JWT_SECRET) return null;
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    const userId = payload && (payload.id || payload.sub || payload.userId || payload._id);
    if (!userId) return null;
    return await User.findById(userId).catch(() => null);
  } catch {
    return null;
  }
}

async function getWalletDocForUser(userId) {
  let wallet = await Wallet.findOne({ user: userId }).catch(() => null);

  if (!wallet) {
    const user = await User.findById(userId).select("balance balanceOwn credit leverageFactor").lean().catch(() => null);
    const balanceOwn = Number(user?.balanceOwn ?? user?.balance ?? 0) || 0;
    const credit = Number(user?.credit ?? 0) || 0;
    const leverageFactor = Number(user?.leverageFactor ?? 1) || 1;

    wallet = await Wallet.create({
      user: userId,
      balanceOwn,
      balance: balanceOwn,
      credit,
      marginUsed: 0,
      leverageFactor,
      equity: balanceOwn + credit,
      freeMargin: balanceOwn + credit,
      marginLevel: 0,
    });
  }

  return wallet;
}

function normalizeWalletSnapshot(wallet, openPnl = 0, openPositions = []) {
  const balanceOwn = Number(wallet?.balanceOwn ?? wallet?.balance ?? 0) || 0;
  const credit = Number(wallet?.credit ?? 0) || 0;
  const marginUsed = Math.max(Number(wallet?.marginUsed ?? 0) || 0, 0);
  const pnl = Number(openPnl ?? 0) || 0;
  const positions = Array.isArray(openPositions) ? openPositions : [];
  const marginAlreadyDebited = positions.reduce((sum, position) => (
    position.marginDebited ? sum + (Number(position.marginReserved) || 0) : sum
  ), 0);
  const legacyMarginNotDebited = positions.reduce((sum, position) => (
    !position.marginDebited ? sum + (Number(position.marginReserved) || 0) : sum
  ), 0);
  const equity = balanceOwn + marginAlreadyDebited + pnl + credit;
  const freeMargin = Math.max(balanceOwn + pnl + credit - legacyMarginNotDebited, 0);
  const marginLevel = marginUsed > 0 ? (equity / marginUsed) * 100 : 0;
  return {
    balance: balanceOwn,
    balanceOwn,
    credit,
    pnl,
    equity,
    marginUsed,
    freeMargin,
    availableBalance: freeMargin,
    marginLevel,
    leverageFactor: Number(wallet?.leverageFactor ?? 1) || 1,
    currency: wallet?.currency || "USD",
    openPnl: pnl,
  };
}

function getEffectiveBalance(userDoc, walletDoc) {
  const walletBalance = Number(walletDoc?.balanceOwn ?? walletDoc?.balance);
  const userBalance = Number(userDoc?.balanceOwn ?? userDoc?.balance);
  if (Number.isFinite(walletBalance)) return walletBalance;
  if (Number.isFinite(userBalance)) return userBalance;
  return 0;
}

const transactionSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", index: true },
    userId: { type: String, index: true },
    type: { type: String, index: true },
    amount: { type: Number, default: 0 },
    status: { type: String, default: "completed" },
    note: { type: String, default: "" },
    balanceBefore: { type: Number, default: 0 },
    balanceAfter: { type: Number, default: 0 },
    meta: { type: mongoose.Schema.Types.Mixed, default: {} },
    source: { type: String, default: "server.js" },
    createdAt: { type: Date, default: Date.now },
  },
  { minimize: false }
);

const Transaction = mongoose.models.Transaction || mongoose.model("Transaction", transactionSchema);

async function recordTransaction({ user, type, amount = 0, status = "completed", note = "", balanceBefore = 0, balanceAfter = 0, meta = {}, source = "server.js" }) {
  try {
    const tx = await Transaction.create({
      user: user?._id || null,
      userId: String(user?._id || ""),
      type,
      amount: Number(amount) || 0,
      status,
      note,
      balanceBefore: Number(balanceBefore) || 0,
      balanceAfter: Number(balanceAfter) || 0,
      meta,
      source,
      createdAt: new Date(),
    });
    return tx.toObject ? tx.toObject() : tx;
  } catch (err) {
    console.warn("recordTransaction fallback:", err?.message || err);
    return {
      userId: String(user?._id || ""),
      type,
      amount: Number(amount) || 0,
      status,
      note,
      balanceBefore: Number(balanceBefore) || 0,
      balanceAfter: Number(balanceAfter) || 0,
      meta,
      source,
      createdAt: new Date().toISOString(),
    };
  }
}

async function loadTransactionsForUser(userId, limit = 50) {
  return await Transaction.find({ user: userId }).sort({ createdAt: -1 }).limit(limit).lean().exec().catch(() => []);
}

async function loadOpenPositionsForUser(userId) {
  const rows = await Position.find({ user: userId, status: { $in: ["OPEN", "open", "Open"] } }).sort({ createdAt: -1 }).lean().exec().catch(() => []);
  return (rows || []).map((p) => { try { return annotatePosition(p); } catch { return p; } });
}

async function loadAllPositionsForUser(userId) {
  const rows = await Position.find({ user: userId }).sort({ createdAt: -1 }).lean().exec().catch(() => []);
  return (rows || []).map((p) => { try { return annotatePosition(p); } catch { return p; } });
}

async function buildAccountForUser(userDoc) {
  // These reads are independent and belong to the authenticated user.
  // Run them together so the initial account response does not wait for
  // four sequential MongoDB round trips.
  const [wallet, openPositions, allPositions, recentTransactions] = await Promise.all([
    getWalletDocForUser(userDoc._id),
    loadOpenPositionsForUser(userDoc._id),
    loadAllPositionsForUser(userDoc._id),
    loadTransactionsForUser(userDoc._id, 20),
  ]);
  const walletSnapshot = wallet?.toObject ? wallet.toObject() : wallet;
  const balance = getEffectiveBalance(userDoc, walletSnapshot);
  const openPnl = (openPositions || []).reduce((sum, p) => {
    const value = Number(p.unrealizedPnl ?? p.pnl);
    return Number.isFinite(value) ? sum + value : sum;
  }, 0);
  const normalizedWallet = normalizeWalletSnapshot(
    walletSnapshot ? { ...walletSnapshot, balanceOwn: balance, balance } : { balanceOwn: balance, balance },
    openPnl,
    openPositions
  );

  return {
    account: {
      ...normalizedWallet,
      name:
      userDoc.name ||
      userDoc.username ||
      userDoc.fullName ||
      "Cliente",

    username:
      userDoc.username ||
      userDoc.name ||
      "Cliente",

    email: userDoc.email || "",

      balance,
      balanceOwn: balance,
      availableBalance: normalizedWallet.availableBalance,
      equity: normalizedWallet.equity,
      leverage: Number(userDoc.leverage ?? walletSnapshot?.leverageFactor ?? 100) || 100,
      currency: userDoc.currency || walletSnapshot?.currency || "USD",
      positions: openPositions,
      openPositions,
      allPositions,
      recentTransactions,
      transactions: recentTransactions,
      openPnl,
    },
    user: userDoc.toObject ? userDoc.toObject() : userDoc,
    wallet: walletSnapshot,
    positions: openPositions,
    transactions: recentTransactions,
  };
}

function emitStateUpdates(userId, accountPayload = null, positions = null, transaction = null) {
  try {
    if (!userId) return;
    const account = accountPayload?.account || accountPayload || null;
    const payload = { userId: String(userId), account };
    const room = `user:${String(userId)}`;
    io.to(room).emit("wallet_update", payload);
    io.to(room).emit("account_update", payload);
    if (Array.isArray(positions)) io.to(room).emit("positions_update", { userId: String(userId), positions });
    if (transaction) io.to(room).emit("transactions_update", { userId: String(userId), transaction });
  } catch (e) {
    console.warn("emitStateUpdates error:", e?.message || e);
  }
}

async function requireAdmin(req, res, next) {
  try {
    const key = String(req.headers["x-admin-api-key"] || req.headers["x-admin-key"] || "");
    if (process.env.ADMIN_API_KEY && key && key === process.env.ADMIN_API_KEY) return next();
    const auth = req.headers.authorization || req.headers.Authorization || "";
    const token = String(auth).toLowerCase().startsWith("bearer ") ? String(auth).split(" ")[1] : "";
    if (!token || !process.env.JWT_SECRET) return res.status(401).json({ ok: false, error: "Admin unauthorized" });
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    const role = String(payload?.role || payload?.type || "").toLowerCase();
    if (role === "admin" || payload?.isAdmin === true || payload?.admin === true) {
      req.user = payload;
      return next();
    }
    return res.status(401).json({ ok: false, error: "Admin unauthorized" });
  } catch {
    return res.status(401).json({ ok: false, error: "Admin unauthorized" });
  }
}

function buildEmptyAccountPayload(userDoc) {
  const walletSnapshot = normalizeWalletSnapshot({
    balanceOwn: 0,
    balance: 0,
    credit: 0,
    marginUsed: 0,
    leverageFactor: Number(userDoc?.leverage ?? 1) || 1,
    equity: 0,
    freeMargin: 0,
    marginLevel: 0,
    currency: userDoc?.currency || "USD",
  }, 0);

  return {
    account: {
      ...walletSnapshot,
      balance: 0,
      balanceOwn: 0,
      availableBalance: 0,
      equity: 0,
      leverage: Number(userDoc?.leverage ?? 100) || 100,
      currency: userDoc?.currency || "USD",
      positions: [],
      openPositions: [],
      allPositions: [],
      recentTransactions: [],
      transactions: [],
      openPnl: 0,
    },
    user: userDoc?.toObject ? userDoc.toObject() : userDoc || null,
    wallet: walletSnapshot,
    positions: [],
    transactions: [],
  };
}

async function safeBuildAccountForUser(userDoc) {
  try { return await buildAccountForUser(userDoc); } catch (err) { console.error("buildAccountForUser failed:", err); return buildEmptyAccountPayload(userDoc); }
}

async function safeLoadOpenPositionsForUser(userId) {
  try {
    const rows = await Position.find({ user: userId, status: { $in: ["OPEN", "open", "Open"] } }).sort({ createdAt: -1 }).lean().exec().catch(() => []);
    return (rows || []).map((p) => { try { return annotatePosition(p); } catch { return p; } });
  } catch (err) {
    console.error("safeLoadOpenPositionsForUser failed:", err);
    return [];
  }
}

async function safeLoadAllPositionsForUser(userId) {
  try {
    const rows = await Position.find({ user: userId }).sort({ createdAt: -1 }).lean().exec().catch(() => []);
    return (rows || []).map((p) => { try { return annotatePosition(p); } catch { return p; } });
  } catch (err) {
    console.error("safeLoadAllPositionsForUser failed:", err);
    return [];
  }
}

async function safeLoadTransactionsForUser(userId, limit = 50) {
  try { return await loadTransactionsForUser(userId, limit); } catch (err) { console.error("safeLoadTransactionsForUser failed:", err); return []; }
}

async function safeGetUserFromBearer(req) {
  try { return await getUserDocFromBearer(req); } catch (err) { console.error("getUserDocFromBearer failed:", err); return null; }
}

function scheduleLivePnLSync(symbol) {
  const key = compactSymbol(symbol);
  if (!key) return;
  const prev = liveSyncTimers.get(key);
  if (prev) clearTimeout(prev);
  const timer = setTimeout(async () => { liveSyncTimers.delete(key); try { await syncLivePnLForSymbol(symbol); } catch (e) { console.warn("syncLivePnL error:", e?.message || e); } }, 120);
  if (timer?.unref) timer.unref();
  liveSyncTimers.set(key, timer);
}

async function syncLivePnLForSymbol(symbol) {
  try {
    const targetCompact = compactSymbol(symbol);
    if (!targetCompact) return;
    const currentPrice = getCurrentPriceForSymbol(symbol);
    if (!currentPrice || !Number.isFinite(currentPrice) || currentPrice <= 0) return;
    const openRows = await Position.find({ status: { $in: ["OPEN", "open"] } }).lean();
    if (!openRows.length) return;
    const matchedRows = openRows.filter((p) => {
      const candidates = [p.symbol, p.tvSymbol, p.selectedSymbol, p.chartSymbol, p.instrument, p.marketSymbol, p.market, p.ticker, p.asset].filter(Boolean);
      return candidates.some((candidate) => {
        const c = compactSymbol(candidate);
        return c === targetCompact || c.includes(targetCompact) || targetCompact.includes(c) || sameMarketSymbol(c, targetCompact);
      });
    });
    if (!matchedRows.length) return;
    const updateTime = new Date();
    for (const pos of matchedRows) {
      const livePnl = computePositionPnl(pos, currentPrice);
      await Position.updateOne(
        { _id: pos._id, user: pos.user, status: { $in: ["OPEN", "open", "Open"] } },
        { $set: { currentPrice, pnl: livePnl, unrealizedPnl: livePnl, updatedAt: updateTime } }
      ).catch(() => null);
    }
    const userIds = [...new Set(matchedRows.map((p) => String(p.user)))];
    for (const userId of userIds) {
      const user = await User.findById(userId);
      if (!user) continue;
      const account = await safeBuildAccountForUser(user);
      emitStateUpdates(user._id, account, account.positions || [], null);
    }
  } catch (e) {
    console.warn("syncLivePnL failed:", e?.message || e);
  }
}

async function applyCloseToPosition({ user, positionDoc, currentPrice, source = "api/trade/close" }) {
  const position = positionDoc?.toObject ? positionDoc.toObject() : positionDoc;
  const symbol = String(position.symbol || "").toUpperCase();
  const side = normalizeSide(position.side || position.direction);
  const entryPrice = Number(position.entryPrice ?? position.price ?? position.openPrice ?? 0) || 0;
  const qty = Number(position.qty ?? position.quantity ?? position.amount ?? 0) || 0;
  const sign = side === "SELL" ? -1 : 1;
  const closePx = Number(currentPrice) > 0 ? Number(currentPrice) : entryPrice;
  const calculatedRealizedPnl = computePositionPnl(position, closePx);
  const realizedPnl = Number.isFinite(calculatedRealizedPnl)
    ? calculatedRealizedPnl
    : (closePx - entryPrice) * qty * sign;

  const wallet = await getWalletDocForUser(user._id);
  const balanceBefore = Number(wallet.balanceOwn ?? wallet.balance ?? user.balance ?? 0) || 0;
  const reservedMargin = Number(position.marginReserved ?? 0) || 0;
  const marginUsedBefore = Number(wallet.marginUsed ?? 0) || 0;
  const credit = Number(wallet.credit ?? 0) || 0;

  wallet.marginUsed = Math.max(marginUsedBefore - reservedMargin, 0);
  // El margen solo se devuelve si realmente se descontó al abrir esta posición.
  // Las posiciones antiguas no deben recibir un segundo abono de margen.
  const marginToReturn = position.marginDebited === true ? reservedMargin : 0;
  wallet.balanceOwn = balanceBefore + marginToReturn + realizedPnl;
  wallet.balance = wallet.balanceOwn;
  wallet.equity = wallet.balanceOwn + wallet.marginUsed + credit;
  wallet.freeMargin = Math.max(wallet.balanceOwn + credit, 0);
  wallet.marginLevel = wallet.marginUsed > 0 ? (wallet.equity / wallet.marginUsed) * 100 : 0;
  wallet.updatedAt = new Date();
  await wallet.save();

  user.balance = wallet.balanceOwn;
  await user.save();

  positionDoc.status = "CLOSED";
  positionDoc.currentPrice = closePx;
  positionDoc.closePrice = closePx;
  positionDoc.realizedPnl = realizedPnl;
  positionDoc.pnl = realizedPnl;
  positionDoc.unrealizedPnl = 0;
  positionDoc.closedAt = new Date();
  positionDoc.updatedAt = new Date();
  await positionDoc.save();

  const tx = await recordTransaction({
    user,
    type: "trade_close",
    amount: realizedPnl,
    status: "completed",
    note: `${side} ${symbol}`,
    balanceBefore,
    balanceAfter: wallet.balanceOwn,
    meta: { positionId: String(position._id), symbol, side, qty, entryPrice, closePrice: closePx, marginReleased: reservedMargin, realizedPnl },
    source,
  });

  const account = await safeBuildAccountForUser(user);
  const annotatedPosition = annotatePosition(position);
  emitStateUpdates(user._id, account, [annotatedPosition], tx);

  return {
    positionId: position._id,
    symbol,
    side,
    qty,
    entryPrice,
    currentPrice: closePx,
    realizedPnl,
    balance: wallet.balanceOwn,
    account: account.account,
    wallet: account.wallet,
    position: annotatedPosition,
    transaction: tx,
  };
}


/* ======================================================
   TRANSACTIONS API
   ====================================================== */
app.get("/api/transactions/:userId", async (req, res) => {
  try {
    const { userId } = req.params;

    if (!userId) {
      return res.status(400).json({
        ok: false,
        message: "userId requerido"
      });
    }

    const authenticatedUser = await safeGetUserFromBearer(req);
    if (!authenticatedUser) {
      return res.status(401).json({ ok: false, error: "Unauthorized" });
    }
    if (String(authenticatedUser._id) !== String(userId)) {
      return res.status(403).json({ ok: false, error: "Forbidden" });
    }

    const transactions = await Transaction.find({ user: authenticatedUser._id })
      .sort({ createdAt: -1 })
      .lean();

    return res.json(transactions);

  } catch (err) {
    console.error("❌ ERROR transactions:", err);
    return res.status(500).json({
      ok: false,
      message: "Error interno del servidor"
    });
  }
});

// ======================================================
// RETIRO CLIENTE
// ======================================================
app.post("/api/withdraw/request", async (req, res) => {
  try {
    const user = await safeGetUserFromBearer(req);
    if (!user) return res.status(401).json({ ok: false, error: "Unauthorized" });

    const { amount, note } = req.body || {};
    const numericAmount = Number(amount);

    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      return res.status(400).json({ ok: false, error: "amount_required" });
    }

    const wallet = await getWalletDocForUser(user._id);
    const balance = Number(wallet.balanceOwn ?? wallet.balance ?? 0);

    if (numericAmount > balance) {
      return res.status(400).json({ ok: false, error: "insufficient_balance" });
    }

    // Guardar el retiro en la colección Withdraw
    const withdraw = await Withdraw.create({
      user: user._id,
      amount: numericAmount,
      status: "pending",
      note: note || "",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    // Opcional: emitir evento a admin vía socket
    io.emit("withdraw:new", { withdraw });

    return res.json({ ok: true, msg: "Solicitud de retiro creada", withdraw });
  } catch (err) {
    console.error("/api/withdraw/request error:", err);
    return res.status(500).json({ ok: false, error: "server_error", message: err?.message || "Error interno" });
  }
});

// ======================================================
// DOCUMENTOS CLIENTE
// ======================================================
app.post("/api/documents/upload", async (req, res) => {
  try {
    const user = await safeGetUserFromBearer(req);
    if (!user) return res.status(401).json({ ok: false, error: "Unauthorized" });

    const { type, documentUrl } = req.body || {};

    if (!documentUrl || typeof documentUrl !== "string") {
      return res.status(400).json({ ok: false, error: "documentUrl_required" });
    }

    const doc = await Document.create({
      userId: user._id,
      type: type || "identity",
      documentUrl,
      status: "pending",
      adminNote: "",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    // Opcional: notificar admin
    io.emit("document:new", { document: doc });

    return res.json({ ok: true, msg: "Documento subido", document: doc });
  } catch (err) {
    console.error("/api/documents/upload error:", err);
    return res.status(500).json({ ok: false, error: "server_error", message: err?.message || "Error interno" });
  }
});


// ======================================================
// SUBIR DOCUMENTO
// ======================================================

app.post(
  "/api/documents",
  uploadDocument.single("document"),
  async (req, res) => {
    try {
      const user = await safeGetUserFromBearer(req);

      if (!user) {
        return res.status(401).json({
          ok: false,
          error: "Unauthorized",
        });
      }

      if (!req.file) {
        return res.status(400).json({
          ok: false,
          error: "Documento requerido",
        });
      }

      const document = await Document.create({
        userId: user._id,

        type:
          req.body.type || "identity",

        documentUrl:
          "/uploads/documents/" +
          req.file.filename,

        status: "pending",
      });

      res.json({
        ok: true,
        document,
      });
    } catch (err) {
      console.error(
        "DOCUMENT UPLOAD ERROR:",
        err
      );

      res.status(500).json({
        ok: false,
        error: err.message,
      });
    }
  }
);
        
/* ======================================================
   HEALTH / MAIL
   ====================================================== */

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    env: process.env.NODE_ENV || "dev",
    emailProvider:
      process.env.SMTP_USER || process.env.EMAIL_USER
        ? "smtp"
        : process.env.RESEND_API_KEY
        ? "resend"
        : "none",
    smtpConfigured: !!(
      process.env.SMTP_USER &&
      process.env.SMTP_PASS
    ),
    resendConfigured: !!process.env.RESEND_API_KEY,
    db: mongoose.connection.name || null,
    adminApiKeyConfigured: !!process.env.ADMIN_API_KEY,
  });
});


app.locals.sendVerificationEmail = async ({ user, verificationLink }) => {
  try {

    const to = user?.email || user?.address || user;

    if (!to) {
      return {
        ok: false,
        error: "missing_recipient"
      };
    }

    if (!verificationLink) {
      return {
        ok: false,
        error: "missing_verification_link"
      };
    }


    const name = user?.name || "usuario";


    const emailData = {
      to,

      subject:
        "Verifica tu cuenta - Leones Broker",

      html:
      `<div style="font-family:Arial,sans-serif;line-height:1.6;color:#111">

      <h2>Hola ${name}, verifica tu cuenta</h2>

      <p>
      Haz clic en el botón de abajo para activar tu cuenta:
      </p>

      <p>
      <a href="${verificationLink}" 
      style="
      display:inline-block;
      background:#d4af37;
      color:#000;
      text-decoration:none;
      padding:12px 18px;
      border-radius:8px;
      font-weight:bold">
      Verificar cuenta
      </a>
      </p>

      <p>
      Si el botón no funciona, copia y pega este enlace en tu navegador:
      </p>

      <p>
      ${verificationLink}
      </p>

      </div>`
    };


    try {

      // PRIMERO SMTP
      const smtpResult =
        await sendEmail(emailData);


      if (smtpResult?.ok) {

        console.log(
          "[MAIL] ✅ enviado por SMTP"
        );

        return smtpResult;

      }


      throw new Error(
        smtpResult?.error ||
        "SMTP_FAILED"
      );


    } catch (smtpError) {


      console.warn(
        "[MAIL] ⚠️ SMTP fallo, intentando Resend:",
        smtpError?.message || smtpError
      );


      // FALLBACK RESEND
      if (process.env.RESEND_API_KEY) {

        const resendResult =
          await sendEmail({
            ...emailData,
            provider: "resend"
          });


        return resendResult;

      }


      throw smtpError;

    }


  } catch (err) {

    console.error(
      "[MAIL] sendVerificationEmail error:",
      err?.message || err
    );


    return {
      ok: false,
      error:
        err?.message ||
        String(err)
    };

  }
};



app.post("/api/_send_test_email", async (req, res) => {

  const to =
    (req.body && req.body.to) ||
    process.env.SMTP_USER ||
    process.env.EMAIL_USER;


  if (!to) {

    return res.status(400).json({

      ok: false,

      message:
      "Necesitas enviar 'to' en el body o configurar EMAIL_USER"

    });

  }


  const subject =
    req.body.subject ||
    "Prueba de correo - Leones Broker";


  const html =
    req.body.html ||
    `<p>
    Esto es una prueba desde el servidor de Leones Broker.
    SMTP es principal y Resend queda como respaldo.
    </p>`;


  try {


    const r =
      await sendEmail({
        to,
        subject,
        html
      });



    if (r.ok) {

      return res.json({

        ok: true,

        message:
        "Correo enviado",

        provider:
        r.provider,

        result:
        r.result ||
        r.info ||
        r.resp

      });

    }



    return res.status(500).json({

      ok: false,

      message:
      "No se pudo enviar correo",

      error:
      r.error

    });



  } catch (err) {


    console.error(
      "test email error:",
      err
    );


    return res.status(500).json({

      ok:false,

      message:
      "Error interno enviando correo",

      error:
      err && err.message
      ? err.message
      : String(err)

    });

  }

});
/* ======================================================
   MARKET ROUTES
   ====================================================== */

app.get("/api/markets", (req, res) => res.json({ markets: ["Crypto", "Stocks", "Forex", "Indices", "Futures", "Bonds"] }));
app.get("/api/market/list", (req, res) => res.json(SAMPLE_SYMBOLS));
app.get("/api/market/symbols", (req, res) => res.json(SAMPLE_SYMBOLS));
app.get("/api/markets/symbols", (req, res) => res.json(SAMPLE_SYMBOLS));
app.get("/api/api/symbols", (req, res) => res.json(SAMPLE_SYMBOLS));
app.get("/api/api/markets", (req, res) => res.json({ markets: ["Crypto", "Stocks", "Forex", "Indices"] }));

try {
  if (typeof marketRoutesFactory === "function") {
    app.use("/api/market", marketRoutesFactory({ polygonSocket: null, priceHandler }));
  } else {
    app.use("/api/market", marketRoutesFactory);
  }
} catch (e) {
  console.warn("No se pudo montar /api/market:", e && e.message ? e.message : e);
}

app.get("/api/quotes", async (req, res) => res.json((await buildMarketPayload()).quotes));

app.get("/api/quotes", (req, res) => {
  const data = priceHandler.getAllPrices();

  const symbols = [
    "BTCUSDT",
    "ETHUSDT",
    "EURUSD",
    "AAPL",
    "SPX",
    "BCHUSDT",
    "ADAUSDT",
    "USDJPY"
  ];

  const response = symbols.map((sym) => {
    const clean = sym.toUpperCase().replace(/[^A-Z0-9]/g, "");
    const p = data[clean] || {};

    return {
      symbol: sym,
      price: p.price ?? 0,
      change: p.change ?? 0,
      updatedAt: p.updatedAt || p.ts || null
    };
  });

  res.json(response);
});

/* ======================================================
   FIX /api/latest
   ====================================================== */

app.get("/api/latest", async (req, res) => {
  try {
    const rawSymbol = req.query.symbol || req.query.tvSymbol || req.query.selectedSymbol || "";
    const symbol = normalizeSymbol(String(rawSymbol || "").trim().toUpperCase());

    if (!symbol) {
      return res.json({ ok: true, symbol: null, price: null, currentPrice: null, close: null, last: null, updatedAt: new Date().toISOString(), message: "symbol_missing" });
    }

    let price = getCurrentPriceForSymbol(symbol);
    if (!Number.isFinite(price) || price <= 0) {
      const store = getPriceStore?.() || {};
      const found = findBestPriceMatch(symbol, store);
      if (found) price = extractQuotePrice(found);
    }

    if (!Number.isFinite(price) || price <= 0) {
      const fallback = await fetchPolygonLastPrice(symbol);
      if (fallback?.price && Number.isFinite(fallback.price) && fallback.price > 0) {
        price = fallback.price;
        safeStorePrice(symbol, price, fallback.raw);
      }
    }

    if (!Number.isFinite(price) || price <= 0) {
      return res.json({ ok: false, error: "price_not_found", symbol, price: null, currentPrice: null, close: null, last: null, updatedAt: new Date().toISOString() });
    }

    return res.json({ ok: true, symbol, price, currentPrice: price, close: price, last: price, updatedAt: new Date().toISOString() });
  } catch (e) {
    console.error("/api/latest error:", e);
    return res.status(500).json({ ok: false, error: "server_error" });
  }
});

app.get("/api/market/quotes", async (req, res) => res.json(await buildMarketPayload()));
app.get("/api/market/latest", async (req, res) => {
  try {
    const rawSymbol = req.query.symbol || req.query.tvSymbol || req.query.selectedSymbol || "";
    const symbol = normalizeSymbol(String(rawSymbol || "").trim().toUpperCase());

    if (!symbol) {
      return res.json({ ok: true, symbol: null, price: null, currentPrice: null, close: null, last: null, updatedAt: new Date().toISOString(), message: "symbol_missing" });
    }

    let price = getCurrentPriceForSymbol(symbol);
    if (!Number.isFinite(price) || price <= 0) {
      const store = getPriceStore?.() || {};
      const found = findBestPriceMatch(symbol, store);
      if (found) price = extractQuotePrice(found);
    }

    if (!Number.isFinite(price) || price <= 0) {
      const fallback = await fetchPolygonLastPrice(symbol);
      if (fallback?.price && Number.isFinite(fallback.price) && fallback.price > 0) {
        price = fallback.price;
        safeStorePrice(symbol, price, fallback.raw);
      }
    }

    if (!Number.isFinite(price) || price <= 0) {
      return res.json({ ok: false, error: "price_not_found", symbol, price: null, currentPrice: null, close: null, last: null, updatedAt: new Date().toISOString() });
    }

    return res.json({ ok: true, symbol, price, currentPrice: price, close: price, last: price, updatedAt: new Date().toISOString() });
  } catch (e) {
    console.error("/api/market/latest error:", e);
    return res.status(500).json({ ok: false, error: "server_error" });
  }
});

app.get("/api/market/polygon/quotes", async (req, res) => res.json(await buildMarketPayload()));
app.get("/api/market/polygon/symbols", (req, res) => res.json(SAMPLE_SYMBOLS));

app.get("/api/symbols", (req, res) => {
  try {
    const prices = getPriceStore();
    if (prices && Object.keys(prices).length) {
      return res.json(Object.keys(prices).map((k) => ({ symbol: k, label: (k.split(":").pop() || k).replace("_", "/"), market: prices[k]?.market || "Unknown" })));
    }
    return res.json(SAMPLE_SYMBOLS);
  } catch (err) {
    console.error("api/symbols error:", err);
    return res.json(SAMPLE_SYMBOLS);
  }
});

/* ======================================================
   ACCOUNT / WALLET / POSITIONS
   ====================================================== */

app.get("/api/account", async (req, res) => {
  try {
    const user = await safeGetUserFromBearer(req);
    if (!user) return res.status(401).json({ ok: false, error: "Unauthorized" });
    return res.json(await safeBuildAccountForUser(user));
  } catch (e) {
    console.error("account error", e);
    return res.status(500).json({ ok: false, error: "Server error" });
  }
});

app.get("/api/me", async (req, res) => {
  try {
    const user = await safeGetUserFromBearer(req);
    if (!user) return res.status(401).json({ ok: false, error: "Unauthorized" });
    return res.status(200).json(await safeBuildAccountForUser(user));
  } catch (e) {
    console.error("/api/me error", e);
    return res.status(500).json({ ok: false, error: "Server error" });
  }
});

app.get("/api/profile", async (req, res) => {
  try {
    const user = await safeGetUserFromBearer(req);
    if (!user) return res.status(401).json({ ok: false, error: "Unauthorized" });
    return res.json(await safeBuildAccountForUser(user));
  } catch (e) {
    console.error("profile error", e);
    return res.status(500).json({ ok: false, error: "Server error" });
  }
});

app.get("/api/cuenta", (req, res) => res.redirect(307, "/api/account"));

app.get("/api/transactions", async (req, res) => {
  try {
    const user = await safeGetUserFromBearer(req);
    if (!user) return res.status(401).json({ ok: false, error: "Unauthorized" });
    const limit = Math.min(Number(req.query.limit || 50) || 50, 200);
    const transactions = await safeLoadTransactionsForUser(user._id, limit);
    return res.json({ ok: true, count: transactions.length, transactions, data: transactions, items: transactions });
  } catch (e) {
    console.error("/api/transactions error", e);
    return res.status(500).json({ ok: false, error: "Server error" });
  }
});

app.get("/api/wallet", async (req, res) => {
  try {
    const user = await safeGetUserFromBearer(req);
    if (!user) return res.status(401).json({ ok: false, error: "Unauthorized" });
    const payload = await safeBuildAccountForUser(user);
    return res.json({ ok: true, wallet: payload.wallet, account: payload.account, balance: payload.account.balance, balanceOwn: payload.account.balanceOwn, availableBalance: payload.account.availableBalance, equity: payload.account.equity, marginUsed: payload.account.marginUsed, freeMargin: payload.account.freeMargin, marginLevel: payload.account.marginLevel, leverageFactor: payload.account.leverageFactor, currency: payload.account.currency, transactions: payload.transactions });
  } catch (e) {
    console.error("/api/wallet error", e);
    return res.status(500).json({ ok: false, error: "Server error" });
  }
});

app.get("/api/billetera", (req, res) => res.redirect(307, "/api/wallet"));

app.get("/api/positions", async (req, res) => {
  try {
    const user = await safeGetUserFromBearer(req);
    if (!user) return res.status(401).json({ ok: false, error: "Unauthorized" });
    const positions = await safeLoadOpenPositionsForUser(user._id);
    return res.json({ ok: true, positions, data: positions, items: positions, count: positions.length });
  } catch (e) {
    console.error("/api/positions error", e);
    return res.status(500).json({ ok: false, error: "Server error" });
  }
});

app.get("/api/posiciones", async (req, res) => {
  try {
    const user = await safeGetUserFromBearer(req);
    if (!user) return res.status(401).json({ ok: false, error: "Unauthorized" });
    const positions = await safeLoadOpenPositionsForUser(user._id);
    return res.json({ ok: true, positions, data: positions, items: positions, count: positions.length });
  } catch (e) {
    console.error("/api/posiciones error", e);
    return res.status(500).json({ ok: false, error: "Server error" });
  }
});

app.get("/api/positions/all", async (req, res) => {
  try {
    const user = await safeGetUserFromBearer(req);
    if (!user) return res.status(401).json({ ok: false, error: "Unauthorized" });
    const positions = await safeLoadAllPositionsForUser(user._id);
    return res.json({ ok: true, positions, data: positions, items: positions, count: positions.length });
  } catch (e) {
    console.error("/api/positions/all error", e);
    return res.status(500).json({ ok: false, error: "Server error" });
  }
});

app.get("/api/posiciones/all", async (req, res) => {
  try {
    const user = await safeGetUserFromBearer(req);
    if (!user) return res.status(401).json({ ok: false, error: "Unauthorized" });
    const positions = await safeLoadAllPositionsForUser(user._id);
    return res.json({ ok: true, positions, data: positions, items: positions, count: positions.length });
  } catch (e) {
    console.error("/api/posiciones/all error", e);
    return res.status(500).json({ ok: false, error: "Server error" });
  }
});

app.get("/api/trade/positions", async (req, res) => {
  try {
    const user = await safeGetUserFromBearer(req);
    if (!user) return res.status(401).json({ ok: false, error: "Unauthorized" });
    const positions = await safeLoadOpenPositionsForUser(user._id);
    return res.json({ ok: true, positions, data: positions, items: positions, count: positions.length });
  } catch (e) {
    console.error("/api/trade/positions error", e);
    return res.status(500).json({ ok: false, error: "Server error" });
  }
});

/* ======================================================
   ADMIN
   ====================================================== */

app.post("/api/admin/deposit", requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const userId = body.userId || body.user || body.clientId || null;
    const amount = Number(body.amount ?? body.depositAmount ?? body.balance ?? 0);
    const leverage = body.leverage !== undefined ? Number(body.leverage) : null;
    const note = String(body.note || body.description || "Admin deposit").trim();
    const currency = String(body.currency || "USD").trim();

    if (!userId) return res.status(400).json({ ok: false, error: "userId_required" });
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ ok: false, error: "amount_required" });

    const user = await User.findById(userId).catch(() => null);
    if (!user) return res.status(404).json({ ok: false, error: "user_not_found" });

    const wallet = await getWalletDocForUser(user._id);
    const balanceBefore = Number(wallet.balanceOwn ?? wallet.balance ?? user.balance ?? 0) || 0;

    wallet.balanceOwn = balanceBefore + amount;
    wallet.balance = wallet.balanceOwn;
    wallet.currency = currency || wallet.currency || "USD";

    if (Number.isFinite(leverage) && leverage > 0) {
      wallet.leverageFactor = leverage;
      user.leverage = leverage;
    }

    wallet.equity = wallet.balanceOwn + Number(wallet.marginUsed ?? 0) + Number(wallet.credit ?? 0);
    wallet.marginUsed = Number(wallet.marginUsed ?? 0) || 0;
    wallet.freeMargin = Math.max(wallet.balanceOwn + Number(wallet.credit ?? 0), 0);
    wallet.updatedAt = new Date();
    await wallet.save();

    user.balance = wallet.balanceOwn;
    user.currency = currency || user.currency || "USD";
    if (Number.isFinite(leverage) && leverage > 0) user.leverage = leverage;
    await user.save();

    const tx = await recordTransaction({
      user,
      type: "deposit",
      amount,
      status: "completed",
      note,
      balanceBefore,
      balanceAfter: wallet.balanceOwn,
      meta: { source: "admin-panel", method: body.method || "deposit", currency, leverage: wallet.leverageFactor },
      source: "api/admin/deposit",
    });

    const account = await safeBuildAccountForUser(user);
    emitStateUpdates(user._id, account, null, tx);

    return res.json({ ok: true, msg: "Depósito aplicado", data: { balance: wallet.balanceOwn, leverage: wallet.leverageFactor, transaction: tx, account: account.account, wallet: account.wallet } });
  } catch (err) {
    console.error("/api/admin/deposit error:", err);
    return res.status(500).json({ ok: false, error: "server_error", message: err?.message || "Error interno" });
  }
});

        // ======================================================
// CLIENT WITHDRAW REQUEST
// ======================================================

app.post("/api/withdraw/request", async (req, res) => {
  try {

    const user = await getUserDocFromBearer(req);

    if (!user) {
      return res.status(401).json({
        ok: false,
        error: "Unauthorized"
      });
    }

    const body = req.body || {};

    const amount = Number(body.amount || 0);

    const method =
      String(body.method || body.withdrawMethod || "USDT").trim();

    const walletAddress =
      String(body.walletAddress || body.address || "").trim();

    const note =
      String(body.note || "").trim();

    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({
        ok: false,
        error: "invalid_amount"
      });
    }

    if (!walletAddress) {
      return res.status(400).json({
        ok: false,
        error: "wallet_required"
      });
    }

    const wallet = await getWalletDocForUser(user._id);

    const balance =
      Number(wallet.balanceOwn ?? wallet.balance ?? 0);

    if (amount > balance) {
      return res.status(400).json({
        ok: false,
        error: "insufficient_balance"
      });
    }

    // 🔥 GUARDAR EN MONGODB
    const withdraw = await Withdraw.create({
      user: user._id,
      amount,
      method,
      walletAddress,
      note,
      status: "pending",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    console.log("✅ WITHDRAW CREATED:", withdraw._id);

    io.emit("withdraw:new", withdraw);

    return res.json({
      ok: true,
      message: "Retiro enviado",
      withdraw
    });

  } catch (err) {

    console.error("❌ /api/withdraw/request:", err);

    return res.status(500).json({
      ok: false,
      error: "server_error",
      message: err?.message || "Error interno"
    });
  }
});

app.post("/api/admin/withdraw", requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const userId = body.userId || body.user || body.clientId || null;
    const amount = Number(body.amount ?? body.withdrawAmount ?? 0);
    const note = String(body.note || body.description || "Admin withdrawal").trim();

    if (!userId) return res.status(400).json({ ok: false, error: "userId_required" });
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ ok: false, error: "amount_required" });

    const user = await User.findById(userId).catch(() => null);
    if (!user) return res.status(404).json({ ok: false, error: "user_not_found" });

    const wallet = await getWalletDocForUser(user._id);
    const balanceBefore = Number(wallet.balanceOwn ?? wallet.balance ?? user.balance ?? 0) || 0;

    if (balanceBefore < amount) {
      return res.status(400).json({ ok: false, error: "insufficient_balance", message: "Saldo insuficiente" });
    }

    wallet.balanceOwn = balanceBefore - amount;
    wallet.balance = wallet.balanceOwn;
    wallet.equity = wallet.balanceOwn + Number(wallet.marginUsed ?? 0) + Number(wallet.credit ?? 0);
    wallet.freeMargin = Math.max(wallet.balanceOwn + Number(wallet.credit ?? 0), 0);
    wallet.updatedAt = new Date();
    await wallet.save();

    user.balance = wallet.balanceOwn;
    await user.save();

    const tx = await recordTransaction({
      user,
      type: "withdrawal",
      amount: -Math.abs(amount),
      status: "completed",
      note,
      balanceBefore,
      balanceAfter: wallet.balanceOwn,
      meta: { source: "admin-panel" },
      source: "api/admin/withdraw",
    });

    const account = await safeBuildAccountForUser(user);
    emitStateUpdates(user._id, account, null, tx);

    return res.json({ ok: true, msg: "Retiro aplicado", data: { balance: wallet.balanceOwn, transaction: tx, account: account.account, wallet: account.wallet } });
  } catch (err) {
    console.error("/api/admin/withdraw error:", err);
    return res.status(500).json({ ok: false, error: "server_error", message: err?.message || "Error interno" });
  }
});

app.get("/api/admin/transactions", requireAdmin, async (req, res) => {
  try {
    const userId = req.query.userId || null;
    const limit = Math.min(Number(req.query.limit || 100) || 100, 500);
    const txs = userId ? await safeLoadTransactionsForUser(userId, limit) : await Transaction.find({}).sort({ createdAt: -1 }).limit(limit).lean().exec().catch(() => []);
    return res.json({ ok: true, count: txs.length, transactions: txs, data: txs, items: txs });
  } catch (err) {
    console.error("/api/admin/transactions error:", err);
    return res.status(500).json({ ok: false, error: "server_error", message: err?.message || "Error interno" });
  }
});

app.post("/api/trade/open", async (req, res) => {  
  let lockKey = null;

  try {
    const user = await getUserDocFromBearer(req);
    if (!user) {
      return res.status(401).json({ ok: false, error: "Unauthorized" });
    }

    const body = req.body || {};
    const symbol = String(body.symbol || "").trim().toUpperCase();

    if (!symbol) {
      return res.status(400).json({
        ok: false,
        error: "symbol_required",
        message: "El símbolo no llegó desde el frontend",
      });
    }

    const side = normalizeSide(body.side);
    const requestedMarginUsd = Number(
      body.marginAmountUsd ?? body.positionSize ?? body.amountUsd
    );
    const usesUsdMargin = Number.isFinite(requestedMarginUsd) && requestedMarginUsd > 0;
    let qty = usesUsdMargin ? null : normalizeQty(body);

    if (!side || (!usesUsdMargin && !qty)) {
      return res.status(400).json({ ok: false, error: "invalid_params", message: "Indica el margen en USD o una cantidad válida." });
    }

    const wallet = await getWalletDocForUser(user._id);

    const balanceOwn =
      Number(wallet.balanceOwn ?? wallet.balance ?? user.balance ?? 0) || 0;

    const credit = Number(wallet.credit ?? 0) || 0;
    const marginUsed = Number(wallet.marginUsed ?? 0) || 0;

    // La configuración guardada en la billetera es la fuente principal.
    // Se contempla el campo del usuario por compatibilidad con cuentas anteriores.
    const leverageCandidates = [
      wallet.leverageFactor,
      user.leverageFactor,
      user.leverage
    ].map(value => Number(value)).filter(value => Number.isFinite(value) && value > 0);
    const configuredLeverage = leverageCandidates.find(value => value > 1);
    const leverage = configuredLeverage || leverageCandidates[0] || 1;

    // =========================
    // PRICE
    // =========================
    // Priorizar la última cotización recibida del feed del servidor.
    // Si el feed aún no tiene ese símbolo, conservar el precio enviado por el ticket.
    const feedPrice = getCurrentPriceForSymbol(symbol);
    let price =
      (Number.isFinite(feedPrice) && feedPrice > 0 ? feedPrice : null) ||
      Number(body.price) ||
      Number(body.entryPrice) ||
      getInternalPrice(symbol);

    if (!Number.isFinite(price) || price <= 0) {
      price = getInternalPrice(symbol);
    }

    // =========================
    // ACCOUNT + MARGIN
    // =========================
    const currentOpenPositions = await Position.find({
      user: user._id,
      status: { $in: ["OPEN", "open", "Open"] },
    }).select("symbol side entryPrice currentPrice qty marginReserved marginDebited contractSize").lean();

    const openPnl = currentOpenPositions.reduce((sum, position) => {
      const value = computePositionPnl(position, position.currentPrice);
      return Number.isFinite(value) ? sum + value : sum;
    }, 0);
    const legacyMarginNotDebited = currentOpenPositions.reduce((sum, position) => (
      !position.marginDebited ? sum + (Number(position.marginReserved) || 0) : sum
    ), 0);
    const marginAlreadyDebited = currentOpenPositions.reduce((sum, position) => (
      position.marginDebited ? sum + (Number(position.marginReserved) || 0) : sum
    ), 0);
    const equity = balanceOwn + credit + openPnl + marginAlreadyDebited;
    const freeMargin = Math.max(balanceOwn + credit + openPnl - legacyMarginNotDebited, 0);

    // =========================
    // MARGIN INPUT + POSITION NOTIONAL IN USD
    // =========================
    const contractSize = getPositionContractSize(symbol);
    let notional = null;
    let requiredMargin = null;

    if (usesUsdMargin) {
      // El monto escrito en el ticket es el margen en USD que se reservará.
      // El apalancamiento amplía el valor nominal de la posición.
      requiredMargin = requestedMarginUsd;
      notional = requestedMarginUsd * leverage;

      const oneUnitNotionalUsd = calculatePositionNotionalUsd(symbol, 1, price, contractSize);
      if (!Number.isFinite(oneUnitNotionalUsd) || oneUnitNotionalUsd <= 0) {
        return res.status(409).json({
          ok: false,
          error: "usd_conversion_unavailable",
          message: "No hay una cotización de conversión disponible para calcular la posición en USD.",
        });
      }
      qty = Number((notional / oneUnitNotionalUsd).toFixed(12));
    } else {
      notional = calculatePositionNotionalUsd(symbol, qty, price, contractSize);
      requiredMargin = notional / leverage;
    }

    if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(notional) || notional <= 0 ||
        !Number.isFinite(requiredMargin) || requiredMargin <= 0) {
      return res.status(409).json({
        ok: false,
        error: "usd_conversion_unavailable",
        message: "No se pudo convertir el tamaño de la operación a USD.",
      });
    }

    // Solo se rechaza cuando el margen real en dólares supera el margen libre
    // de esta cuenta. No se compara el notional completo contra el saldo.
    if (requiredMargin > freeMargin + 1e-8) {
      return res.status(400).json({
        ok: false,
        error: "insufficient_margin",
        message: "El margen requerido supera el saldo libre de esta cuenta.",
        requiredMargin,
        freeMargin,
        notionalUsd: notional,
        leverage,
      });
    }

    // =========================
    // RESERVA DE MARGEN + POSICIÓN ATÓMICAS
    // =========================
    // Solo se reserva efectivo propio. El crédito permanece separado porque
    // el cierre existente devuelve el margen reservado al saldo propio.
    const session = await mongoose.startSession();
    let position = null;
    let committedUser = null;

    try {
      await session.withTransaction(async () => {
        const txUser = await User.findById(user._id).session(session);
        if (!txUser) throw new Error("user_not_found");

        let txWallet = await Wallet.findOne({ user: txUser._id }).session(session);
        if (!txWallet) {
          txWallet = new Wallet({
            user: txUser._id,
            balanceOwn: Number(txUser.balance ?? 0) || 0,
            balance: Number(txUser.balance ?? 0) || 0,
            credit: Number(txUser.credit ?? 0) || 0,
            marginUsed: 0,
            leverageFactor: Number(txUser.leverageFactor ?? 1) || 1,
          });
        }

        const cashBefore = Number(txWallet.balanceOwn ?? txWallet.balance ?? txUser.balance ?? 0) || 0;
        const creditNow = Number(txWallet.credit ?? 0) || 0;
        const marginBefore = Number(txWallet.marginUsed ?? 0) || 0;
        const txOpenPositions = await Position.find({
          user: txUser._id,
          status: { $in: ["OPEN", "open", "Open"] },
        }).session(session).select("symbol side entryPrice currentPrice qty marginReserved marginDebited contractSize").lean();

        const txOpenPnl = txOpenPositions.reduce((sum, openPosition) => {
          const value = computePositionPnl(openPosition, openPosition.currentPrice);
          return Number.isFinite(value) ? sum + value : sum;
        }, 0);
        const txLegacyMargin = txOpenPositions.reduce((sum, openPosition) => (
          !openPosition.marginDebited ? sum + (Number(openPosition.marginReserved) || 0) : sum
        ), 0);
        const txFreeMargin = Math.max(cashBefore + creditNow + txOpenPnl - txLegacyMargin, 0);

        if (requiredMargin > txFreeMargin + 1e-8 || requiredMargin > cashBefore + 1e-8) {
          const error = new Error("insufficient_margin");
          error.code = "insufficient_margin";
          error.availableBalance = txFreeMargin;
          error.requiredMargin = requiredMargin;
          throw error;
        }

        const cashAfter = Math.max(0, Number((cashBefore - requiredMargin).toFixed(8)));
        const debitedMarginBefore = txOpenPositions.reduce((sum, openPosition) => (
          openPosition.marginDebited ? sum + (Number(openPosition.marginReserved) || 0) : sum
        ), 0);

        txWallet.balanceOwn = cashAfter;
        txWallet.balance = cashAfter;
        txWallet.marginUsed = Number((marginBefore + requiredMargin).toFixed(8));
        txWallet.pnl = Number(txOpenPnl.toFixed(8));
        txWallet.equity = Number((cashAfter + debitedMarginBefore + requiredMargin + creditNow + txOpenPnl).toFixed(8));
        txWallet.freeMargin = Number(Math.max(cashAfter + creditNow + txOpenPnl - txLegacyMargin, 0).toFixed(8));
        txWallet.updatedAt = new Date();
        await txWallet.save({ session });

        txUser.balance = cashAfter;
        await txUser.save({ session });

        const created = await Position.create([{
          user: txUser._id,
          symbol,
          side,
          qty,
          entryPrice: price,
          currentPrice: price,
          marginReserved: requiredMargin,
          notionalUsd: notional,
          contractSize,
          marginDebited: true,
          leverage,
          pnl: 0,
          unrealizedPnl: 0,
          status: "OPEN",
          createdAt: new Date(),
          updatedAt: new Date(),
        }], { session });

        position = created[0];
        committedUser = txUser;
      });
    } finally {
      await session.endSession();
    }

    if (!position || !committedUser) {
      throw new Error("trade_transaction_not_committed");
    }

    // Suscribir también el símbolo de esta posición al feed del servidor para
    // que cada nueva cotización actualice su P/L y el resumen de la cuenta.
    try {
      const polygonSymbol = toPolygonSymbol(symbol);
      if (polygonSocket?.subscribe && polygonSymbol) polygonSocket.subscribe(polygonSymbol, "trades");
    } catch (subscribeError) {
      console.warn("No se pudo suscribir el símbolo de la posición:", subscribeError?.message || subscribeError);
    }

    const account = await safeBuildAccountForUser(committedUser);
    const annotatedPosition = annotatePosition(position.toObject());

    emitStateUpdates(user._id, account, [annotatedPosition], null);
    scheduleLivePnLSync(symbol);

    return res.json({
      ok: true,
      msg: "OPENED",
      position,
      notionalUsd: notional,
      marginDebitedUsd: requiredMargin,
      leverage,
      wallet: account.wallet,
      account: account.account,
    });

  } catch (err) {
    if (err?.code === "insufficient_margin" || err?.message === "insufficient_margin") {
      return res.status(400).json({
        ok: false,
        error: "insufficient_margin",
        message: "No hay saldo propio suficiente para reservar el margen requerido.",
        availableBalance: Number(err.availableBalance ?? 0),
        requiredMargin: Number(err.requiredMargin ?? 0),
      });
    }
    console.error("/api/trade/open error:", err);

    return res.status(500).json({
      ok: false,
      error: "server_error",
      message: err?.message || "Error interno",
    });

  } finally {
    if (lockKey) {
      releaseOpenLock(lockKey);
      releaseActiveOrder(lockKey);
    }
  }
});   
/* ======================================================
   ROUTES MODULARES
   ====================================================== */
/* ======================================================
   PRECIO INTERNO
   ====================================================== */

const internalPriceCache = new Map();

function createInitialPrice(symbol = "") {
  const s = String(symbol).toUpperCase();

  // precios base por tipo
  if (s.includes("BTC")) return 65000 + Math.random() * 5000;
  if (s.includes("ETH")) return 3000 + Math.random() * 300;
  if (s.includes("XAU")) return 2300 + Math.random() * 50;
  if (s.includes("NVDA")) return 900 + Math.random() * 100;
  if (s.includes("AAPL")) return 180 + Math.random() * 20;
  if (s.includes("TSLA")) return 200 + Math.random() * 50;

  // Respaldo pequeño para símbolos no reconocidos; no representa una cotización real.
  return 0.50 + Math.random() * 4.50;
}

function getInternalPrice(symbol) {
  symbol = String(symbol || "").toUpperCase().trim();

  if (!internalPriceCache.has(symbol)) {
    internalPriceCache.set(symbol, createInitialPrice(symbol));
  }

  let current = internalPriceCache.get(symbol);

  // movimiento aleatorio natural
  // Reducir la volatilidad interna: movimiento máximo aproximado de ±0.05% por actualización.
  const movement = (Math.random() - 0.5) * (current * 0.001);

  current += movement;

  // nunca permitir <= 0
  if (current <= 0) {
    current = createInitialPrice(symbol);
  }

  internalPriceCache.set(symbol, current);

  return Number(current.toFixed(2));
}

/* ======================================================
   API PRICE
   ====================================================== */

app.get("/api/price", async (req, res) => {
  try {
    let symbol = String(req.query.symbol || "UNKNOWN")
      .trim()
      .toUpperCase();

    const price = getInternalPrice(symbol);

    return res.json({
      ok: true,
      symbol,
      price
    });

  } catch (err) {
    console.error("❌ PRICE ERROR:", err);

    // fallback ABSOLUTO
    return res.json({
      ok: true,
      symbol: "FALLBACK",
      price: 1.00
    });
  }
});

app.use("/api/auth", authRoutes);
app.use("/api/users", userRoutes);
app.use("/api/verification", verificationRoutes);
app.use("/api/wallet", walletRoutes);
app.use("/api/deposits", depositRoutes);
app.use("/api/positions", positionsRoutes);
app.use("/api/trade", tradeRoutes);
app.use("/api/account", accountRoutes);

app.use("/api/api", (req, res) => {
  const newUrl = req.originalUrl.replace(/^\/api\/api/, "/api");
  return res.redirect(307, newUrl);
});
/* ======================================================
   API PRICE
   ====================================================== */



/* ======================================================
   SOCKET.IO
   ====================================================== */

let polygonSocket = null;

function extractSymbol(data) {
  return normalizeSymbol(data?.symbol || data?.ticker || data?.sym || data?.T || data?.s || data?.instrument || data?.marketSymbol || data?.asset || data?.name || data?.label || "");
}

function extractPrice(data = {}) {
  return extractQuotePrice(data);
}

function safeStorePrice(symbol, price, rawData = null) {
  const clean = normalizeSymbol(symbol);
  const numeric = Number(price);
  if (!clean || !Number.isFinite(numeric) || numeric <= 0) {
    console.warn("❌ NO SE GUARDA PRECIO INVÁLIDO:", symbol, price);
    return false;
  }

  const receivedAt = Date.now();
  const payload = {
    symbol: clean,
    price: numeric,
    bid: Number(rawData?.bid) > 0 ? Number(rawData.bid) : null,
    ask: Number(rawData?.ask) > 0 ? Number(rawData.ask) : null,
    updatedAt: new Date(receivedAt).toISOString(),
    ts: receivedAt,
    receivedAt,
    raw: rawData || null,
    source: rawData?.source || "internal-market"
  };

  if (priceHandler?.prices instanceof Map) {
    priceHandler.prices.set(clean, payload);
  } else if (priceHandler?.prices && typeof priceHandler.prices === "object") {
    priceHandler.prices[clean] = payload;
  }

  global.priceCache = global.priceCache || {};
  global.priceCache[clean] = numeric;

  if (typeof updatePriceStore === "function") {
    try { updatePriceStore(clean, numeric); } catch (err) { console.warn("updatePriceStore error:", err?.message || err); }
  }

  try {
    io.emit("price", payload);
    io.emit("price_update", payload);
  } catch (socketError) {
    console.warn("No se pudo emitir la cotización:", socketError?.message || socketError);
  }

  try { scheduleLivePnLSync(clean); } catch {}
  return true;
}

async function fetchPolygonLastPrice() {
  // La plataforma no depende de Polygon: si el feed del gráfico no aporta
  // una cotización, se conserva el último precio disponible sin inventar otro.
  return null;
}

async function safeAutoSubscribeDefaults() {
  if (!polygonSocket?.subscribe) return;
  const symbols = ["X:BTCUSD", "X:ETHUSD", "C:EURUSD", "AAPL", "I:SPX"];
  for (const sym of symbols) {
    try {
      polygonSocket.subscribe(sym, "trades");
      console.log("🔥 AUTO SUBSCRIBED:", sym);
    } catch (subErr) {
      console.warn("❌ AUTO SUBSCRIBE ERROR:", sym, subErr?.message || subErr);
    }
  }
}

io.on("connection", (socket) => {
  console.log("📡 Cliente conectado:", socket.id);

  try { socket.emit("prices_snapshot", getPriceStore() || {}); } catch { socket.emit("prices_snapshot", {}); }

  // A private room is derived only from the signed token sent during Socket.IO
  // connection. A client-supplied userId is never sufficient for authorization.
  try {
    const handshakeToken = String(socket.handshake?.auth?.token || "");
    if (handshakeToken && process.env.JWT_SECRET) {
      const payload = jwt.verify(handshakeToken, process.env.JWT_SECRET);
      const authenticatedId = String(payload?.id || payload?.sub || payload?.userId || payload?._id || "").trim();
      if (authenticatedId) {
        socket.data.userId = authenticatedId;
        socket.join(`user:${authenticatedId}`);
      }
    }
  } catch {
    socket.data.userId = null;
  }

  socket.on("join_user_room", ({ token, userId } = {}) => {
    try {
      if (!token || !process.env.JWT_SECRET) {
        return socket.emit("room_joined", { ok: false, error: "invalid_token" });
      }
      const payload = jwt.verify(String(token), process.env.JWT_SECRET);
      const authenticatedId = String(payload?.id || payload?.sub || payload?.userId || payload?._id || "").trim();
      const requestedId = String(userId || authenticatedId).trim();
      if (!authenticatedId || requestedId !== authenticatedId || (socket.data.userId && socket.data.userId !== authenticatedId)) {
        return socket.emit("room_joined", { ok: false, error: "forbidden" });
      }
      socket.data.userId = authenticatedId;
      socket.join(`user:${authenticatedId}`);
      socket.emit("room_joined", { ok: true, userId: authenticatedId });
    } catch {
      socket.emit("room_joined", { ok: false, error: "invalid_token" });
    }
  });

  socket.on("request_prices_snapshot", () => {
    try { socket.emit("prices_snapshot", getPriceStore() || {}); } catch { socket.emit("prices_snapshot", {}); }
  });

  socket.on("request_symbols", () => {
    try {
      const prices = getPriceStore();
      if (priceHandler && typeof priceHandler.getSymbols === "function") {
        socket.emit("symbols_update", priceHandler.getSymbols() || []);
      } else if (prices && Object.keys(prices).length) {
        socket.emit("symbols_update", Object.keys(prices).map((k) => ({ symbol: k, label: (k.split(":").pop() || k).replace("_", "/"), market: prices[k]?.market || "Unknown" })));
      } else {
        socket.emit("symbols_update", SAMPLE_SYMBOLS);
      }
    } catch {
      socket.emit("symbols_update", SAMPLE_SYMBOLS);
    }
  });

  socket.on("subscribe", ({ symbol, kind } = {}) => {
    if (!symbol) return;
    try {
      const cleanSymbol = normalizeSymbol(symbol);
      const polygonSymbol = toPolygonSymbol(cleanSymbol);
      console.log("📡 SUBSCRIBE REQUEST:");
      console.log("RAW:", symbol);
      console.log("CLEAN:", cleanSymbol);
      console.log("POLYGON:", polygonSymbol);
      console.log("KIND:", kind || "trades");
      if (polygonSocket?.subscribe && polygonSymbol) {
        polygonSocket.subscribe(polygonSymbol, kind || "trades");
        console.log("✅ POLYGON SUBSCRIBED:", polygonSymbol);
      } else {
        console.warn("❌ polygonSocket.subscribe unavailable");
      }
      socket.join(cleanSymbol);
    } catch (e) {
      console.warn("subscribe error:", e);
    }
  });

  socket.on("unsubscribe", ({ symbol, kind } = {}) => {
    if (!symbol) return;
    try {
      const cleanSymbol = normalizeSymbol(symbol);
      const polygonSymbol = toPolygonSymbol(cleanSymbol);
      if (polygonSocket?.unsubscribe && polygonSymbol) {
        polygonSocket.unsubscribe(polygonSymbol, kind || "trades");
        console.log("❌ POLYGON UNSUBSCRIBED:", polygonSymbol);
      }
      socket.leave(cleanSymbol);
    } catch (e) {
      console.warn("unsubscribe error:", e);
    }
  });

  socket.on("disconnect", (reason) => {
    console.log("❌ Cliente desconectado:", socket.id, "reason:", reason);
  });
});

/* ======================================================
   POLYGON SOCKET
   ====================================================== */

// La fuente de cotizaciones es el feed ya disponible en la plataforma y el gráfico.
polygonSocket = null;

/* ======================================================
   STATIC
   ====================================================== */

const staticCandidates = ["public", "publico", "público", "Public", "Publico"];
let staticDirName = null;
for (const cand of staticCandidates) {
  const p = path.join(__dirname, cand);
  try {
    if (fs.existsSync(p) && fs.statSync(p).isDirectory()) { staticDirName = cand; break; }
  } catch {}
}
if (!staticDirName) {
  staticDirName = "public";
  console.warn(`WARN: No se encontró carpeta estática entre ${staticCandidates.join(", ")}. Usando fallback '${staticDirName}'.`);
} else {
  console.log(`Static folder detected: '${staticDirName}'`);
}

const staticPath = path.join(__dirname, staticDirName);
const jsDirPath = path.join(staticPath, "js");

function stripScriptWrappers(source) {
  let text = String(source ?? "");
  text = text.replace(/^\uFEFF/, "");
  const trimmed = text.trim();
  const startsWithScript = /^<script\b[^>]*>/i.test(trimmed);
  const endsWithScript = /<\/script>\s*$/.test(trimmed);
  if (startsWithScript && endsWithScript) {
    text = trimmed.replace(/^<script\b[^>]*>/i, "").replace(/<\/script>\s*$/, "");
  }
  return text;
}

function resolveJsCandidate(requestPath) {
  const clean = String(requestPath || "").split("?")[0];
  const normalized = clean.replace(/\\/g, "/");
  const base = path.basename(normalized);
  const candidates = [];
  if (normalized.startsWith("/public/js/")) candidates.push(path.join(staticPath, normalized.replace(/^\/public\//, "")));
  if (normalized.startsWith("/js/")) {
    candidates.push(path.join(jsDirPath, normalized.slice("/js/".length)));
    candidates.push(path.join(staticPath, normalized.replace(/^\/+/, "")));
  }
  if (normalized.startsWith("/public/")) candidates.push(path.join(staticPath, normalized.replace(/^\/public\//, "")));
  if (base) {
    candidates.push(path.join(staticPath, base));
    candidates.push(path.join(jsDirPath, base));
  }
  const uniqueCandidates = [...new Set(candidates)];
  return uniqueCandidates.find((p) => { try { return fs.existsSync(p) && fs.statSync(p).isFile(); } catch { return false; } });
}

app.use(async (req, res, next) => {
  const pathname = req.path || "";
  if (!pathname.endsWith(".js")) return next();
  try {
    const candidate = resolveJsCandidate(pathname);
    if (candidate) {
      const raw = await fs.promises.readFile(candidate, "utf8");
      const cleaned = stripScriptWrappers(raw);
      res.status(200).type("application/javascript; charset=utf-8").send(cleaned);
      return;
    }
    res.status(404).type("application/javascript; charset=utf-8").send(`console.error("JS missing: ${pathname}");`);
  } catch (err) {
    console.error("Error sirviendo JS:", err);
    res.status(500).type("application/javascript; charset=utf-8").send(`console.error("JS server error");`);
  }
});

app.use("/public", express.static(staticPath));
app.use("/js", express.static(jsDirPath));
app.use(express.static(staticPath));

/* ======================================================
   GET REAL PRICE (FIX REAL)
   ====================================================== */

 app.get("/api/price", async (req, res) => {
  try {
    const rawSymbol = String(
      req.query.symbol || req.query.tvSymbol || req.query.selectedSymbol || ""
    );
    const symbol = normalizeSymbol(rawSymbol);

    if (!symbol) {
      return res.status(400).json({ ok: false, error: "Símbolo requerido" });
    }

    // 🔥 AUTO-SEED TOTAL
    forcePriceExists(symbol);

    let found = null;

    try {
      if (priceHandler?.prices) {
        const store =
          priceHandler.prices instanceof Map
            ? Object.fromEntries(priceHandler.prices.entries())
            : priceHandler.prices;

        found = findBestPriceMatch(symbol, store || {});
      }

      if (!found) {
        found = findBestPriceMatch(symbol, getPriceStore?.() || {});
      }
    } catch (err) {
      console.warn("❌ STORE SEARCH ERROR:", err?.message || err);
    }

    let price = null;

    if (found) {
      price =
        Number(found?.price) ||
        Number(found?.currentPrice) ||
        Number(found?.lastPrice) ||
        Number(found?.last) ||
        Number(found?.close) ||
        Number(found?.raw?.price) ||
        Number(found?.raw?.p) ||
        Number(found?.raw?.lp) ||
        Number(found?.raw?.last) ||
        Number(found?.raw?.close) ||
        Number(found?.bid) ||
        Number(found?.ask) ||
        null;
    }

    // 🔥 FIX 1: usar motor fake local si no hay precio
    if (!price || !Number.isFinite(price) || price <= 0) {
      price = global.getFakePrice?.(symbol);
      if (price && Number.isFinite(price) && price > 0) {
        safeStorePrice(symbol, price, found?.raw || null);
      }
    }

    // 🔥 FIX 2: mantener respaldo externo si existe
    if (!price || !Number.isFinite(price) || price <= 0) {
      try {
        const fallback = await fetchPolygonLastPrice(symbol);
        const fallbackPrice = Number(fallback?.price);

        if (Number.isFinite(fallbackPrice) && fallbackPrice > 0) {
          price = fallbackPrice;
          safeStorePrice(symbol, fallbackPrice, fallback?.raw || null);
        }
      } catch (err) {
        console.warn("❌ FALLBACK ERROR:", err?.message || err);
      }
    }

    // 🔥 FIX 3: garantía final absoluta
    if (!price || !Number.isFinite(price) || price <= 0) {
      price = forcePriceExists(symbol) || global.getFakePrice?.(symbol);

      if (!price || !Number.isFinite(price) || price <= 0) {
        price = 50 + Math.random() * 1000;
      }

      safeStorePrice(symbol, price, found?.raw || null);
    }

    return res.json({
      ok: true,
      symbol,
      price: Number(price),
      currentPrice: Number(price),
      last: Number(price),
      close: Number(price),
      updatedAt: found?.updatedAt || new Date().toISOString(),
    });
  } catch (err) {
    console.error("Error /api/price:", err);
    return res.status(500).json({ ok: false, error: "Error interno" });
  }
});

app.get("*", (req, res) => {
  if (req.path.startsWith("/api/") || req.path === "/api") {
    return res.status(404).json({ error: "API endpoint not found" });
  }
  const indexPath = path.join(staticPath, "index.html");
  res.sendFile(indexPath, (err) => {
    if (!err) return;

    // El navegador puede cancelar una navegación mientras Express envía el archivo.
    // No intentes responder a una conexión abortada ni enviar dos respuestas.
    if (
      err.code === "ECONNABORTED" ||
      res.destroyed ||
      res.writableEnded ||
      res.headersSent
    ) {
      console.warn("Entrega de index.html cancelada por el cliente:", err.code || err.message);
      return;
    }

    console.error("Error sirviendo index.html:", err);
    if (!res.headersSent && !res.destroyed) {
      res.status(err.status || 500).send("Error loading app");
    }
  });
});
/* =========================
   START / SHUTDOWN
   ========================= */

const PORT = Number(process.env.PORT) || 3000;

let stopMemoriaExpansiva = null;

const server = httpServer.listen(PORT, "0.0.0.0", () => {
  console.log(`🚀 Server running on ${PORT}`);
  stopMemoriaExpansiva = startMemoriaExpansiva();
  console.log("ENV STATUS:");
  console.log("RESEND:", !!process.env.RESEND_API_KEY);
  console.log("SENDER:", !!process.env.SENDER_EMAIL);
  console.log("MONGO:", !!process.env.MONGO_URI);
  console.log("ADMIN_API_KEY:", !!process.env.ADMIN_API_KEY);
  console.log("POLYGON:", !!process.env.POLYGON_API_KEY);
  if (!process.env.POLYGON_API_KEY) console.warn("⚠️ POLYGON_API_KEY no configurado — realtime limitado");
  if (!process.env.RESEND_API_KEY) console.warn("⚠️ Resend no configurado — emails pueden usar SMTP o simulación");
});

let shuttingDown = false;

const safeClosePolygonSocket = async () => {
  if (!polygonSocket) return;
  try {
    const maybe = polygonSocket.close();
    if (maybe && typeof maybe.then === "function") {
      await maybe.catch((err) => {
        console.warn("polygonSocket.close() rejected:", err);
      });
    }
  } catch (e) {
    console.warn("polygonSocket.close() threw:", e);
  }
};

const gracefulShutdown = async (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`📴 ${signal} recibido. Cerrando...`);

  const timeout = setTimeout(() => {
    console.warn("Forzando cierre...");
    process.exit(1);
  }, 30000);
  timeout.unref();

  try {
    if (typeof stopMemoriaExpansiva === "function") stopMemoriaExpansiva();
    for (const t of liveSyncTimers.values()) clearTimeout(t);
    liveSyncTimers.clear();
    openTradeLocks.clear();
    activeOrders.clear();

    await new Promise((resolve, reject) => {
      server.close((err) => {
        if (err) return reject(err);
        resolve();
      });
    });

    await safeClosePolygonSocket();

    if (typeof global?.stopRiskWatcher === "function") {
      try { global.stopRiskWatcher(); } catch (e) { console.warn("stopRiskWatcher threw:", e); }
    }

    await mongoose.disconnect();
    clearTimeout(timeout);
    process.exit(0);
  } catch (err) {
    console.error("Shutdown error:", err);
    clearTimeout(timeout);
    process.exit(1);
  }
};

process.on("SIGINT", () => gracefulShutdown("SIGINT"));
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("unhandledRejection", (r) => { console.error("UnhandledRejection:", r); gracefulShutdown("unhandledRejection").catch(() => {}); });
process.on("uncaughtException", (e) => { console.error("UncaughtException:", e); gracefulShutdown("uncaughtException").catch(() => {}); });

export default app;
