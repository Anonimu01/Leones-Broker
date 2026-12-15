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
import { startRiskWatcher } from "./jobs/risk.job.js";
import { summarizeClosedPositions } from "./utils/pnl-summary.js";

import PolygonSocket from "./sockets/polygonSocket.js";
import PriceHandler from "./utils/priceHandler.js";
import marketRoutesFactory from "./routes/market.routes.js";
import sendEmail from "./utils/sendEmail.js";

import User from "./models/user.model.js";
import Wallet from "./models/wallet.model.js";
import Position from "./models/position.model.js";
import Withdraw from "./models/withdraw.model.js";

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

connectDB();

mongoose.connection.on("connected", () => {
  console.log("✅ MongoDB conectado. DB:", mongoose.connection.name);
  try {
    const intervalMs = Number(process.env.RISK_JOB_INTERVAL_MS) || 5000;
    const alertThreshold = Number(process.env.RISK_ALERT_THRESHOLD) || 30;
    const closeThreshold = Number(process.env.RISK_CLOSE_THRESHOLD) || 10;
    const stopFn = startRiskWatcher({ intervalMs, alertThreshold, closeThreshold });
    if (typeof stopFn === "function") global.stopRiskWatcher = stopFn;
    startSimulatedMarketTicker();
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

app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true }));

app.use("/uploads", async (req, res, next) => {
  try {
    if (!["GET", "HEAD"].includes(req.method)) {
      return res.status(405).json({ ok: false, error: "method_not_allowed" });
    }

    const parts = String(req.path || "").split("/").filter(Boolean);
    if (parts.length !== 2 || !["documents", "withdraws"].includes(parts[0])) {
      return res.status(404).json({ ok: false, error: "file_not_found" });
    }

    const filename = path.basename(parts[1]);
    if (!filename || filename !== parts[1] || filename.includes("..")) {
      return res.status(404).json({ ok: false, error: "file_not_found" });
    }

    const requestedUrl = `/uploads/${parts[0]}/${filename}`;
    const user = await safeGetUserFromBearer(req);
    const isAdmin = hasAdminAccess(req);

    if (!user && !isAdmin) {
      return res.status(401).json({ ok: false, error: "authentication_required" });
    }

    let ownedFile = false;
    if (user && parts[0] === "documents") {
      ownedFile = Boolean(await Document.findOne({
        userId: user._id,
        documentUrl: requestedUrl,
      }).select("_id").lean());
    } else if (user && parts[0] === "withdraws") {
      ownedFile = Boolean(await Withdraw.findOne({
        userId: user._id,
        proofUrl: requestedUrl,
      }).select("_id").lean());
    }

    if (!ownedFile && !isAdmin) {
      // Respuesta igual para archivos ajenos e inexistentes.
      return res.status(404).json({ ok: false, error: "file_not_found" });
    }

    res.set("Cache-Control", "private, no-store, max-age=0");
    res.set("Pragma", "no-cache");
    return next();
  } catch (error) {
    console.error("Private upload access denied:", error?.message || error);
    return res.status(404).json({ ok: false, error: "file_not_found" });
  }
}, express.static(path.join(process.cwd(), "uploads"), { fallthrough: false }));
app.use(express.static(path.join(__dirname, "public")));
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
  pingInterval: 25000,
  pingTimeout: 90000,
  connectTimeout: 60000,
  upgradeTimeout: 45000,
  transports: ["websocket", "polling"],
});

const priceHandler = new PriceHandler(io);
app.locals.sendEmail = sendEmail;
app.locals.priceHandler = priceHandler;
// Las rutas de trading consultan este mismo proveedor de cotizaciones.
global.priceHandler = priceHandler;
global.getCurrentPriceForSymbol = getCurrentPriceForSymbol;
global.getExecutablePriceForSymbol = (symbol, side = null, action = "mark") => {
  const quote = findBestPriceMatch(symbol, getPriceStore());
  if (!quote || !isFreshMarketQuote(quote)) return null;
  const price = getExecutablePriceFromQuote(quote, side, action);
  return Number.isFinite(price) && price > 0 ? price : null;
};
global.resolveLivePrice = resolvePriceWithFallback;
global.isSimulatedTradingMode = isSimulatedTradingMode;
global.getSimulatedMarketQuote = getSimulatedMarketQuote;
global.repairSimulatedForexPosition = repairLegacySimulatedForexPosition;



/* ======================================================
   HELPERS
   ====================================================== */

const openTradeLocks = new Map();
const liveSyncTimers = new Map();
const activeOrders = new Set();
const simulatedMarketState = new Map();
const simulatedActiveSymbols = new Set();
let simulatedMarketTimer = null;

function isSimulatedTradingMode() {
  return String(process.env.TRADING_PRICE_MODE || "simulated").trim().toLowerCase() !== "live";
}

function getSimulatedMarketConfig(symbol) {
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
  const basePrice = basePrices[clean] ??
    (isForex ? (isJpy ? 150 : 1.00000) : isCrypto ? 100 : 100);
  const decimals = isJpy ? 3 : isForex ? 5 : basePrice >= 1000 ? 2 : 4;
  const spread = isJpy ? 0.004 : isForex ? 0.00004 : isMetal ? 0.04 : isCrypto ? Math.max(basePrice * 0.0002, 0.01) : Math.max(basePrice * 0.0001, 0.001);
  const step = isJpy ? 0.006 : isForex ? 0.00008 : isMetal ? 0.20 : isCrypto ? Math.max(basePrice * 0.0008, 0.01) : Math.max(basePrice * 0.0005, 0.001);
  return { clean, basePrice, decimals, spread, step, isForex, isCrypto };
}

function getSimulatedMarketQuote(symbol, advance = false) {
  const config = getSimulatedMarketConfig(symbol);
  if (!config.clean) return null;

  const now = Date.now();
  let state = simulatedMarketState.get(config.clean);
  if (!state) {
    state = { price: config.basePrice, updatedAt: now };
    simulatedMarketState.set(config.clean, state);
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
    source: "platform-simulated",
    simulated: true,
  };
}

async function repairLegacySimulatedForexPosition(position, marketPrice) {
  if (!isSimulatedTradingMode() || !position) return null;
  const clean = normalizeSymbol(position.symbol || "");
  const isForex = /^[A-Z]{6}$/.test(clean) &&
    !/^(BTC|ETH|SOL|BNB|ADA|XRP|DOGE|LTC|BCH|AVAX|DOT|LINK)/.test(clean);
  const entry = Number(position.entryPrice || 0);
  const price = Number(marketPrice);
  if (!isForex || !Number.isFinite(entry) || entry <= 0 || !Number.isFinite(price) || price <= 0) return null;

  const ratio = Math.max(entry, price) / Math.min(entry, price);
  if (ratio <= 20) return null;

  const oldQty = Number(position.qty ?? position.quantity ?? 0);
  const margin = Math.max(Number(position.marginReserved || 0), 0);
  const leverage = Math.max(Number(position.leverage || 1), 1);
  const oldNotional = Math.max(oldQty * entry, 0);
  const preservedNotional = margin > 0 ? margin * leverage : oldNotional;
  if (!Number.isFinite(preservedNotional) || preservedNotional <= 0) return null;

  const correctedQty = Number((preservedNotional / price).toFixed(8));
  if (!Number.isFinite(correctedQty) || correctedQty <= 0) return null;

  const originalEntry = entry;
  const originalQty = oldQty;
  const correctedAt = new Date();
  const result = await Position.updateOne(
    { _id: position._id, user: position.user, status: { $in: ["OPEN", "open", "Open"] }, entryPrice: originalEntry },
    { $set: {
      entryPrice: price,
      currentPrice: price,
      qty: correctedQty,
      pnl: 0,
      unrealizedPnl: 0,
      priceCorrectionOriginalEntry: originalEntry,
      priceCorrectionOriginalQty: originalQty,
      priceCorrectionAt: correctedAt,
      priceMode: "simulated",
      updatedAt: correctedAt,
    } }
  ).catch((error) => {
    console.error("No se pudo reparar el precio Forex antiguo:", error?.message || error);
    return null;
  });

  const matched = result?.matchedCount ?? result?.n ?? 0;
  if (matched !== 1) return null;

  console.warn("[SIMULATION] Posición Forex con entrada corrupta rebasada", {
    positionId: String(position._id), symbol: clean,
    oldEntry: originalEntry, newEntry: price,
    oldQty: originalQty, newQty: correctedQty,
    preservedNotional, marginReserved: margin,
  });

  return {
    ...position,
    entryPrice: price,
    currentPrice: price,
    qty: correctedQty,
    pnl: 0,
    unrealizedPnl: 0,
    priceCorrectionOriginalEntry: originalEntry,
    priceCorrectionOriginalQty: originalQty,
    priceCorrectionAt: correctedAt,
    priceMode: "simulated",
    updatedAt: correctedAt,
  };
}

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

function marketQuoteTimestamp(item = {}) {
  const raw =
    item.updatedAt ??
    item.ts ??
    item.timestamp ??
    item.t ??
    item.last?.timestamp ??
    item.results?.last?.timestamp ??
    item.results?.timestamp ??
    item.raw?.t ??
    item.raw?.timestamp ??
    item.raw?.last?.timestamp;
  if (raw === null || raw === undefined || raw === "") return null;
  let timestamp = typeof raw === "number" ? raw : Date.parse(raw);
  if (!Number.isFinite(timestamp)) return null;
  // Massive REST/WS timestamps use milliseconds; some feeds use nanoseconds.
  if (timestamp > 1e17) timestamp /= 1e6;
  else if (timestamp > 1e14) timestamp /= 1e3;
  else if (timestamp > 0 && timestamp < 1e12) timestamp *= 1000;
  return timestamp;
}

function isFreshMarketQuote(item = {}, maxAgeMs = Number(process.env.MARKET_QUOTE_MAX_AGE_MS) || 120000) {
  const timestamp = marketQuoteTimestamp(item);
  if (!Number.isFinite(timestamp)) return false;
  const age = Date.now() - timestamp;
  return age >= -30000 && age <= maxAgeMs;
}

function getQuoteBid(item = {}) {
  const candidates = [
    item.bid, item.b, item.bp, item.bid_price,
    item.last?.bid, item.last?.b, item.last?.bp, item.last?.bid_price,
    item.results?.last?.bid, item.results?.last?.b, item.results?.last?.bp,
    item.results?.bid, item.results?.b, item.results?.bp, item.results?.bid_price,
    item.raw?.bid, item.raw?.b, item.raw?.bp, item.raw?.bid_price,
    item.raw?.last?.bid, item.raw?.last?.b, item.raw?.last?.bp,
  ];
  for (const value of candidates) {
    const number = toNumber(value);
    if (number !== null && number > 0) return number;
  }
  return null;
}

function getQuoteAsk(item = {}) {
  const candidates = [
    item.ask, item.a, item.ap, item.ask_price,
    item.last?.ask, item.last?.a, item.last?.ap, item.last?.ask_price,
    item.results?.last?.ask, item.results?.last?.a, item.results?.last?.ap,
    item.results?.ask, item.results?.a, item.results?.ap, item.results?.ask_price,
    item.raw?.ask, item.raw?.a, item.raw?.ap, item.raw?.ask_price,
    item.raw?.last?.ask, item.raw?.last?.a, item.raw?.last?.ap,
  ];
  for (const value of candidates) {
    const number = toNumber(value);
    if (number !== null && number > 0) return number;
  }
  return null;
}

function getExecutablePriceFromQuote(item = {}, side = null, action = "mark") {
  const bid = getQuoteBid(item);
  const ask = getQuoteAsk(item);
  const cleanSide = normalizeSide(side);
  let executable = null;

  if (action === "open" && cleanSide === "BUY") executable = ask;
  else if (action === "open" && cleanSide === "SELL") executable = bid;
  else if (action === "close" && cleanSide === "BUY") executable = bid;
  else if (action === "close" && cleanSide === "SELL") executable = ask;

  if (Number.isFinite(executable) && executable > 0) return executable;
  if (bid && ask) return (bid + ask) / 2;
  return extractQuotePrice(item);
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
    if (!matched || !isFreshMarketQuote(item)) continue;

    const px = extractQuotePrice(item);
    if (Number.isFinite(px) && px > 0) return px;
  }

  return null;
}

async function resolvePriceWithFallback(symbol, body = {}, side = null, action = "mark") {
  if (isSimulatedTradingMode()) {
    const quote = getSimulatedMarketQuote(symbol, true);
    if (!quote) return null;
    simulatedActiveSymbols.add(quote.symbol);
    safeStorePrice(quote.symbol, quote.price, quote);
    const executable = getExecutablePriceFromQuote(quote, side, action);
    return Number.isFinite(executable) && executable > 0 ? executable : quote.price;
  }

  const direct = normalizePrice(body);
  if (direct) return direct;

  const store = getPriceStore();
  const found = findBestPriceMatch(symbol, store);
  if (found && isFreshMarketQuote(found)) {
    const executable = getExecutablePriceFromQuote(found, side, action);
    if (Number.isFinite(executable) && executable > 0) return executable;
  }

  const current = getCurrentPriceForSymbol(symbol);
  if (Number.isFinite(current) && current > 0) return current;

  const fallback = await fetchPolygonLastPrice(symbol, side, action);
  if (fallback?.price && Number.isFinite(fallback.price) && fallback.price > 0) {
    safeStorePrice(symbol, fallback.price, fallback);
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
  return (px - entry) * qty * sign;
}

function annotatePosition(position = {}) {
  const entryPrice = Number(position.entryPrice ?? position.price ?? position.openPrice ?? 0) || 0;
  let currentPrice = Number(position.currentPrice);
  if (!Number.isFinite(currentPrice) || currentPrice <= 0) currentPrice = getCurrentPriceForSymbol(position.symbol);
  if (!Number.isFinite(currentPrice) || currentPrice <= 0) currentPrice = entryPrice;
  const qty = Number(position.qty ?? position.quantity ?? position.amount ?? position.positionSize ?? 0) || 0;
  const side = normalizeSide(position.side || position.direction || position.positionSide);
  const sign = side === "SELL" ? -1 : 1;
  const pnl = isClosedPosition(position) ? Number(position.realizedPnl ?? position.pnl ?? 0) || 0 : (currentPrice - entryPrice) * qty * sign;
  return { ...position, entryPrice, currentPrice, qty, pnl, unrealizedPnl: pnl, isOpen: !isClosedPosition(position) };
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
    const userDoc = await User.findById(userId).catch(() => null);
    const initialBalance = Number(userDoc?.balance ?? 0) || 0;
    wallet = await Wallet.create({
      user: userId,
      balanceOwn: initialBalance,
      credit: Number(userDoc?.credit ?? 0) || 0,
      marginUsed: 0,
      leverageFactor: Number(userDoc?.leverageFactor ?? 1) || 1,
      pnl: 0,
      equityReported: initialBalance,
    });
  }

  return wallet;
}

function normalizeWalletSnapshot(wallet, openPnl = 0) {
  const balanceOwn = Number(wallet?.balanceOwn ?? wallet?.balance ?? 0) || 0;
  const credit = Number(wallet?.credit ?? 0) || 0;
  const marginUsed = Math.max(Number(wallet?.marginUsed ?? 0) || 0, 0);
  const pnl = Number(openPnl ?? 0) || 0;
  // El margen reservado ya pertenece al balance; no se suma al patrimonio.
  const equity = balanceOwn + marginUsed + pnl + credit;
  const displayedBalance = balanceOwn + pnl;
  const freeMargin = Math.max(balanceOwn + pnl, 0);
  const marginLevel = marginUsed > 0 ? (equity / marginUsed) * 100 : 0;
  return {
    balance: displayedBalance,
    balanceOwn,
    credit,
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

function serializeAccountUser(userDoc) {
  if (!userDoc) return null;
  const user = typeof userDoc.toObject === "function" ? userDoc.toObject() : userDoc;
  return {
    id: String(user._id || user.id || ""),
    _id: String(user._id || user.id || ""),
    name: user.name || "",
    username: user.username || user.name || "",
    email: user.email || "",
    phone: user.phone || "",
    address: user.address || "",
    currency: user.currency || "USD",
    balance: Number(user.balance || 0),
    credit: Number(user.credit || 0),
    leverageFactor: Number(user.leverageFactor || 1),
    verified: Boolean(user.verified),
    active: user.active !== false,
    createdAt: user.createdAt || null,
  };
}

async function buildAccountForUser(userDoc) {
  // Cargar en paralelo los datos que pertenecen a esta cuenta para responder más rápido.
  const [wallet, openPositions, allPositions, recentTransactions] = await Promise.all([
    getWalletDocForUser(userDoc._id),
    loadOpenPositionsForUser(userDoc._id),
    loadAllPositionsForUser(userDoc._id),
    loadTransactionsForUser(userDoc._id, 20),
  ]);
  const walletSnapshot = wallet?.toObject ? wallet.toObject() : wallet;
  const balance = getEffectiveBalance(userDoc, walletSnapshot);
  const openPnl = openPositions.length
    ? openPositions.reduce((sum, p) => sum + (Number(p.unrealizedPnl ?? p.pnl ?? 0) || 0), 0)
    : 0;
  const floatingProfit = openPositions.length
    ? Number(openPositions.reduce((sum, p) => sum + Math.max(Number(p.unrealizedPnl ?? p.pnl ?? 0) || 0, 0), 0).toFixed(2))
    : 0;
  const floatingLoss = openPositions.length
    ? Number(openPositions.reduce((sum, p) => sum + Math.max(-(Number(p.unrealizedPnl ?? p.pnl ?? 0) || 0), 0), 0).toFixed(2))
    : 0;
  const realizedSummary = summarizeClosedPositions(allPositions);
  const liveTotalProfit = Number((realizedSummary.totalProfit + floatingProfit).toFixed(2));
  const liveTotalLoss = Number((realizedSummary.totalLoss + floatingLoss).toFixed(2));
  const liveNetProfitLoss = Number((liveTotalProfit - liveTotalLoss).toFixed(2));
  const normalizedWallet = normalizeWalletSnapshot(walletSnapshot ? { ...walletSnapshot, balanceOwn: balance, balance } : { balanceOwn: balance, balance }, openPnl);

  return {
    account: {
      ...normalizedWallet,
      ...realizedSummary,
      floatingProfit,
      floatingLoss,
      liveTotalProfit,
      liveTotalLoss,
      liveNetProfitLoss,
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

      balance: normalizedWallet.balance,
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
    user: serializeAccountUser(userDoc),
    wallet: walletSnapshot,
    positions: openPositions,
    transactions: recentTransactions,
  };
}

function emitStateUpdates(userId, accountPayload = null, positions = null, transaction = null) {
  try {
    if (!userId) return;
    const account = accountPayload?.account || accountPayload || null;
    const ownerId = String(userId);
    const payload = { userId: ownerId, account };
    // Los datos financieros solo se envían a la sala verificada del propietario.
    const room = `user:${ownerId}`;
    io.to(room).emit("wallet_update", payload);
    io.to(room).emit("account_update", payload);
    if (Array.isArray(positions)) io.to(room).emit("positions_update", { userId: ownerId, positions });
    if (transaction) io.to(room).emit("transactions_update", { userId: ownerId, transaction });
  } catch (e) {
    console.warn("emitStateUpdates error:", e?.message || e);
  }
}

function hasAdminAccess(req) {
  try {
    const key = String(req.headers["x-admin-api-key"] || req.headers["x-admin-key"] || "");
    if (process.env.ADMIN_API_KEY && key && key === process.env.ADMIN_API_KEY) return true;
    const auth = req.headers.authorization || req.headers.Authorization || "";
    const token = String(auth).toLowerCase().startsWith("bearer ") ? String(auth).split(" ")[1] : "";
    if (!token || !process.env.JWT_SECRET) return false;
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    const role = String(payload?.role || payload?.type || "").toLowerCase();
    return role === "admin" || payload?.isAdmin === true || payload?.admin === true;
  } catch {
    return false;
  }
}

async function requireAdmin(req, res, next) {
  try {
    if (hasAdminAccess(req)) {
      const auth = req.headers.authorization || req.headers.Authorization || "";
      const token = String(auth).toLowerCase().startsWith("bearer ") ? String(auth).split(" ")[1] : "";
      if (token && process.env.JWT_SECRET) req.user = jwt.verify(token, process.env.JWT_SECRET);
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
      floatingProfit: 0,
      floatingLoss: 0,
      liveTotalProfit: 0,
      liveTotalLoss: 0,
      liveNetProfitLoss: 0,
      totalProfit: 0,
      totalLoss: 0,
      netProfitLoss: 0,
      closedTrades: 0,
      winningTrades: 0,
      losingTrades: 0,
    },
    user: serializeAccountUser(userDoc),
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
    const openRows = await Position.find({ status: { $in: ["OPEN", "open", "Open"] } }).lean();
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
      // Floating P/L must use the executable side that would close the position:
      // BUY closes at BID, SELL closes at ASK.
      const executableClose = Number(global.getExecutablePriceForSymbol?.(symbol, pos.side, "close"));
      const positionMark = Number.isFinite(executableClose) && executableClose > 0
        ? executableClose
        : currentPrice;

      const repaired = await repairLegacySimulatedForexPosition(pos, positionMark);
      if (repaired) Object.assign(pos, repaired);
      const livePnl = computePositionPnl(pos, positionMark);
      await Position.updateOne(
        {
          _id: pos._id,
          user: pos.user,
          status: { $in: ["OPEN", "open", "Open"] },
        },
        { $set: { currentPrice: positionMark, pnl: livePnl, unrealizedPnl: livePnl, updatedAt: updateTime } }
      ).catch(() => null);
    }

    const userIds = [...new Set(matchedRows.map((p) => String(p.user)))];
    for (const userId of userIds) {
      const openRows = await Position.find({
        user: userId,
        status: { $in: ["OPEN", "open", "Open"] },
      }).select("side entryPrice currentPrice qty").lean();
      const totalOpenPnl = openRows.reduce(
        (sum, position) => sum + computePositionPnl(position, position.currentPrice),
        0
      );

      const wallet = await Wallet.findOne({ user: userId });
      if (wallet) {
        wallet.pnl = Number(totalOpenPnl.toFixed(2));
        wallet.equityReported = Number((
          Number(wallet.balanceOwn || 0) +
          Number(wallet.marginUsed || 0) +
          Number(wallet.credit || 0) +
          totalOpenPnl
        ).toFixed(2));
        await wallet.save();
      }

      const user = await User.findById(userId);
      if (!user) continue;
      const account = await safeBuildAccountForUser(user);
      emitStateUpdates(user._id, account, account.positions || [], null);
    }
  } catch (e) {
    console.warn("syncLivePnL failed:", e?.message || e);
  }
}

function startSimulatedMarketTicker() {
  if (simulatedMarketTimer || !isSimulatedTradingMode()) return;

  simulatedMarketTimer = setInterval(async () => {
    try {
      if (!isSimulatedTradingMode()) return;
      const openPositions = await Position.find({
        status: { $in: ["OPEN", "open", "Open"] }
      }).select("symbol").lean();

      for (const position of openPositions) {
        const symbol = normalizeSymbol(position.symbol);
        if (symbol) simulatedActiveSymbols.add(symbol);
      }

      for (const symbol of simulatedActiveSymbols) {
        const quote = getSimulatedMarketQuote(symbol, true);
        if (quote) safeStorePrice(symbol, quote.price, quote);
      }
    } catch (error) {
      console.warn("[SIMULATION] Error actualizando precios:", error?.message || error);
    }
  }, 1000);

  simulatedMarketTimer.unref?.();
  console.log("[SIMULATION] Motor de precios iniciado: un tick por segundo y símbolo.");
}

async function applyCloseToPosition({ user, positionDoc, currentPrice, source = "api/trade/close" }) {
  const position = positionDoc?.toObject ? positionDoc.toObject() : positionDoc;
  const symbol = String(position.symbol || "").toUpperCase();
  const side = normalizeSide(position.side || position.direction);
  const entryPrice = Number(position.entryPrice ?? position.price ?? position.openPrice ?? 0) || 0;
  const qty = Number(position.qty ?? position.quantity ?? position.amount ?? 0) || 0;
  const sign = side === "SELL" ? -1 : 1;
  const closePx = Number(currentPrice) > 0 ? Number(currentPrice) : entryPrice;
  const realizedPnl = (closePx - entryPrice) * qty * sign;

  const wallet = await getWalletDocForUser(user._id);
  const balanceBefore = Number(wallet.balanceOwn ?? wallet.balance ?? user.balance ?? 0) || 0;
  const reservedMargin = Number(position.marginReserved ?? 0) || 0;
  const marginUsedBefore = Number(wallet.marginUsed ?? 0) || 0;
  const credit = Number(wallet.credit ?? 0) || 0;

  wallet.marginUsed = Math.max(marginUsedBefore - reservedMargin, 0);
  // El margen estuvo fuera del efectivo disponible mientras la posición
  // estaba abierta: al cerrarla se devuelve junto con el P/L realizado.
  wallet.balanceOwn = Math.round((balanceBefore + reservedMargin + realizedPnl) * 100) / 100;
  wallet.balance = wallet.balanceOwn;
  wallet.equity = wallet.balanceOwn + credit;
  wallet.freeMargin = Math.max(wallet.equity - wallet.marginUsed, 0);
  wallet.marginLevel = wallet.marginUsed > 0 ? (wallet.equity / wallet.marginUsed) * 100 : 0;
  wallet.updatedAt = new Date();
  await wallet.save();

  user.balance = wallet.balanceOwn;
  await user.save();

  position.status = "CLOSED";
  position.currentPrice = closePx;
  position.closePrice = closePx;
  position.realizedPnl = realizedPnl;
  position.pnl = realizedPnl;
  position.profit = realizedPnl;
  position.unrealizedPnl = 0;
  position.marginReserved = 0;
  position.closedAt = new Date();
  position.updatedAt = new Date();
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
    const user = await safeGetUserFromBearer(req);
    if (!user) return res.status(401).json({ ok: false, error: "authentication_required" });

    const requestedUserId = String(req.params.userId || "");
    const authenticatedUserId = String(user._id);
    if (!requestedUserId || requestedUserId !== authenticatedUserId) {
      return res.status(404).json({ ok: false, error: "resource_not_found" });
    }

    const transactions = await Transaction.find({ user: user._id })
      .sort({ createdAt: -1 })
      .lean();

    // Mantener la respuesta compatible con la tabla antigua; la consulta ya está limitada al token dueño.
    return res.json(transactions);
  } catch (err) {
    console.error("❌ ERROR transactions:", err);
    return res.status(500).json({ ok: false, error: "server_error" });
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
      userId: user._id,
      amount: numericAmount,
      currency: "USD",
      status: "pending",
      method: String(req.body?.method || "wallet").trim(),
      walletAddress: String(req.body?.walletAddress || req.body?.address || "").trim(),
      note: note || "",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    // Notificación solo para administradores autenticados.
    io.to("admin").emit("withdraw:new", { withdraw });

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

    // Este endpoint legacy no debe permitir reclamar archivos locales de otro cliente.
    let parsedDocumentUrl;
    try { parsedDocumentUrl = new URL(documentUrl); } catch { parsedDocumentUrl = null; }
    if (!parsedDocumentUrl || parsedDocumentUrl.protocol !== "https:" ||
        parsedDocumentUrl.username || parsedDocumentUrl.password) {
      return res.status(400).json({
        ok: false,
        error: "invalid_document_url",
        message: "Para subir un archivo privado utiliza el endpoint de carga de documentos."
      });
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

    // Los documentos nunca se transmiten a todos los clientes.
    io.to("admin").emit("document:new", { document: doc });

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
      userId: user._id,
      amount,
      currency: "USD",
      method,
      walletAddress,
      note,
      status: "pending",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    console.log("✅ WITHDRAW CREATED:", withdraw._id);

    io.to("admin").emit("withdraw:new", { withdraw });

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

    const side = normalizeSide(body.side ?? body.direction);
    let qty = normalizeQty(body);

    if (!side || !qty) {
      return res.status(400).json({ ok: false, error: "invalid_params", message: "BUY/SELL y una cantidad válida son obligatorios." });
    }

    // Evita que un doble clic abra dos posiciones iguales; libera ambos bloqueos al terminar.
    const candidateLockKey = makeOpenLockKey(user._id, symbol, side, qty);
    if (!withOpenLock(candidateLockKey)) {
      return res.status(409).json({ ok: false, error: "duplicate_order", message: "La orden ya se está procesando." });
    }
    lockKey = candidateLockKey;
    if (!withActiveOrder(lockKey)) {
      releaseOpenLock(lockKey);
      lockKey = null;
      return res.status(409).json({ ok: false, error: "duplicate_order", message: "La orden ya se está procesando." });
    }

    const wallet = await getWalletDocForUser(user._id);

    const balanceOwn =
      Number(wallet.balanceOwn ?? wallet.balance ?? user.balance ?? 0) || 0;

    const credit = Number(wallet.credit ?? 0) || 0;
    const marginUsed = Number(wallet.marginUsed ?? 0) || 0;

    const rawLeverage = Number(wallet.leverageFactor ?? user.leverage);
    const leverage =
      Number.isFinite(rawLeverage) && rawLeverage > 0 ? rawLeverage : 10;

    // =========================
    // PRICE
    // =========================
    const price = await resolvePriceWithFallback(symbol, {}, side, "open");

    if (!Number.isFinite(price) || price <= 0) {
      return res.status(409).json({
        ok: false,
        error: "live_quote_unavailable",
        message: "No hay una cotización válida para abrir esta operación.",
      });
    }

    // =========================
    // ACCOUNT + LIVE P/L
    // =========================
    const currentOpenPositions = await Position.find({
      user: user._id,
      status: { $in: ["OPEN", "open", "Open"] },
    }).select("side entryPrice currentPrice qty").lean();

    const openPnl = currentOpenPositions.reduce(
      (sum, position) => sum + computePositionPnl(position, position.currentPrice),
      0
    );
    const availableBalance = Math.max(balanceOwn + openPnl, 0);

    // El campo del formulario representa el importe solicitado. No reducir
    // silenciosamente la cantidad: se acepta completa o se rechaza completa.
    qty = Number(qty.toFixed(8));
    if (!Number.isFinite(qty) || qty <= 0) {
      return res.status(400).json({
        ok: false,
        error: "quantity_below_precision",
        message: "El monto es demasiado pequeño para abrir esta operación."
      });
    }

    const requestedNotional = Number(body.notional ?? body.amount ?? body.positionSize);
    if (Number.isFinite(requestedNotional) && requestedNotional > 0) {
      qty = Number((requestedNotional / price).toFixed(8));
    }
    if (!Number.isFinite(qty) || qty <= 0) {
      return res.status(400).json({ ok: false, error: "invalid_quantity", message: "La cantidad calculada no es válida." });
    }

    const notional = Number((qty * price).toFixed(2));
    const requiredMargin = Number((notional / leverage).toFixed(2));

    // La operación no puede superar el saldo disponible, aunque la cuenta
    // tenga apalancamiento. Las pérdidas flotantes reducen este saldo y las
    // ganancias flotantes lo aumentan.
    if (notional > availableBalance) {
      return res.status(400).json({
        ok: false,
        error: "insufficient_balance",
        message: "El importe de la operación supera el saldo disponible.",
        requestedAmount: notional,
        availableBalance: Number(availableBalance.toFixed(2)),
        requiredMargin,
      });
    }

    // =========================
    // WALLET + POSITION (ATÓMICO)
    // =========================
    // La reserva de margen y la creación de la posición se confirman juntas.
    // Si MongoDB no soporta transacciones, la operación falla sin descontar saldo.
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
            credit: Number(txUser.credit ?? 0) || 0,
            marginUsed: 0,
            leverageFactor: Number(txUser.leverageFactor ?? 1) || 1,
            pnl: 0,
            equityReported: Number(txUser.balance ?? 0) || 0,
          });
        }

        const cashBefore = Number(txWallet.balanceOwn ?? txWallet.balance ?? txUser.balance ?? 0) || 0;
        const creditNow = Number(txWallet.credit ?? 0) || 0;
        const marginBefore = Number(txWallet.marginUsed ?? 0) || 0;
        const txOpenPositions = await Position.find({
          user: txUser._id,
          status: { $in: ["OPEN", "open", "Open"] },
        }).session(session).select("side entryPrice currentPrice qty").lean();
        const txOpenPnl = txOpenPositions.reduce(
          (sum, position) => sum + computePositionPnl(position, position.currentPrice),
          0
        );
        const availableBefore = Math.max(cashBefore + txOpenPnl, 0);

        if (notional > availableBefore) {
          const error = new Error("insufficient_balance");
          error.code = "insufficient_balance";
          error.balanceOwn = cashBefore;
          error.availableBalance = availableBefore;
          error.requiredAmount = notional;
          error.requiredMargin = requiredMargin;
          throw error;
        }

        txWallet.balanceOwn = Math.round((cashBefore - requiredMargin) * 100) / 100;
        txWallet.marginUsed = Math.round((marginBefore + requiredMargin) * 100) / 100;
        txWallet.pnl = Number(txOpenPnl.toFixed(2));
        txWallet.equityReported = Number((txWallet.balanceOwn + txWallet.marginUsed + creditNow + txOpenPnl).toFixed(2));
        txWallet.updatedAt = new Date();
        await txWallet.save({ session });

        txUser.balance = txWallet.balanceOwn;
        await txUser.save({ session });

        const created = await Position.create([{
          user: txUser._id,
          symbol,
          side,
          qty,
          entryPrice: price,
          currentPrice: price,
          marginReserved: requiredMargin,
          leverage,
          priceMode: isSimulatedTradingMode() ? "simulated" : "live",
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

    const account = await safeBuildAccountForUser(committedUser);
    const annotatedPosition = annotatePosition(position.toObject());

    emitStateUpdates(user._id, account, [annotatedPosition], null);
    scheduleLivePnLSync(symbol);

    return res.json({
      ok: true,
      msg: "OPENED",
      position,
      wallet: account.wallet,
      account: account.account,
    });

  } catch (err) {
    if (err?.code === "insufficient_balance" || err?.message === "insufficient_balance") {
      return res.status(400).json({
        ok: false,
        error: "insufficient_balance",
        message: "El importe de la operación supera el saldo disponible.",
        requiredAmount: err?.requiredAmount,
        availableBalance: err?.availableBalance,
        requiredMargin: err?.requiredMargin,
        balanceOwn: err?.balanceOwn,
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

app.use("/api/auth", authRoutes);
app.use("/api/users", userRoutes);
app.use("/api/verification", verificationRoutes);
app.use("/api/wallet", walletRoutes);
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

  const sourceTimestamp = marketQuoteTimestamp(rawData || {});
  const receivedAt = Date.now();
  const quoteTimestamp = sourceTimestamp || receivedAt;
  const payload = {
    symbol: clean,
    price: numeric,
    bid: getQuoteBid(rawData || {}),
    ask: getQuoteAsk(rawData || {}),
    updatedAt: new Date(quoteTimestamp).toISOString(),
    ts: quoteTimestamp,
    receivedAt,
    raw: rawData || null,
    source: rawData?.source || "market-feed",
  };

  if (priceHandler?.prices instanceof Map) {
    priceHandler.prices.set(clean, payload);
  } else if (typeof priceHandler?.prices === "object") {
    priceHandler.prices[clean] = payload;
  }

  if (typeof updatePriceStore === "function") {
    try { updatePriceStore(clean, numeric); } catch (err) { console.warn("updatePriceStore error:", err?.message || err); }
  }

  global.priceCache = global.priceCache || {};
  global.priceCache[clean] = numeric;

  // Emitir la cotización al navegador con bid/ask y timestamp originales.
  // El frontend usa esta hora para impedir cierres con precios desactualizados.
  try {
    io.emit("price", payload);
    io.emit("price_update", payload);
  } catch (socketError) {
    console.warn("No se pudo emitir la cotización al navegador:", socketError?.message || socketError);
  }

  console.log("📥 PRICE UPDATE:", clean, numeric);
  try { scheduleLivePnLSync(clean); } catch {}
  return true;
}

async function fetchPolygonLastPrice(symbol, side = null, action = "mark") {
  try {
    const clean = normalizeSymbol(symbol);
    const apiKey = process.env.POLYGON_API_KEY;
    if (!clean || !apiKey) return null;

    const cryptoBases = ["BTC", "ETH", "SOL", "BNB", "ADA", "XRP", "DOGE", "LTC", "BCH", "AVAX", "DOT", "LINK"];
    const isForexPair = /^[A-Z]{6}$/.test(clean) &&
      !cryptoBases.some((base) => clean.startsWith(base) && ["USD", "USDT"].includes(clean.slice(base.length)));

    let url;
    let polygonSymbol = toPolygonSymbol(clean);
    if (isForexPair) {
      const from = clean.slice(0, 3);
      const to = clean.slice(3, 6);
      polygonSymbol = `${from}/${to}`;
      const baseUrl = String(process.env.POLYGON_API_BASE_URL || "https://api.massive.com").replace(/\/+$/, "");
      url = `${baseUrl}/v1/last_quote/currencies/${from}/${to}?apiKey=${encodeURIComponent(apiKey)}`;
    } else {
      const baseUrl = String(process.env.POLYGON_API_BASE_URL || "https://api.massive.com").replace(/\/+$/, "");
      url = `${baseUrl}/v2/last/trade/${encodeURIComponent(polygonSymbol)}?apiKey=${encodeURIComponent(apiKey)}`;
    }

    const response = await fetch(url, { headers: { Accept: "application/json" } });
    if (!response.ok) {
      console.warn(`⚠️ Market quote request failed for ${clean}: HTTP ${response.status}`);
      return null;
    }

    const data = await response.json();
    let bid = null;
    let ask = null;
    let price = null;

    if (isForexPair) {
      const last = data?.last || data?.results?.last || data?.results || {};
      bid = getQuoteBid(last);
      ask = getQuoteAsk(last);

      const cleanSide = normalizeSide(side);
      if (action === "open" && cleanSide === "BUY") price = ask;
      else if (action === "open" && cleanSide === "SELL") price = bid;
      else if (action === "close" && cleanSide === "BUY") price = bid;
      else if (action === "close" && cleanSide === "SELL") price = ask;

      if (!Number.isFinite(price) || price <= 0) {
        price = bid && ask ? (bid + ask) / 2 : bid || ask;
      }
    } else {
      price = extractQuotePrice(data);
      bid = getQuoteBid(data);
      ask = getQuoteAsk(data);
    }

    if (!Number.isFinite(price) || price <= 0) {
      console.warn("❌ No usable real market price returned:", clean, data?.status || data?.error || "");
      return null;
    }

    return {
      price,
      bid,
      ask,
      raw: data,
      symbol: clean,
      providerSymbol: polygonSymbol,
      source: "massive-rest",
      updatedAt: new Date().toISOString(),
    };
  } catch (err) {
    console.warn("❌ fetchPolygonLastPrice error:", err?.message || err);
    return null;
  }
}


async function safeAutoSubscribeDefaults() {
  if (!polygonSocket?.subscribe || isSimulatedTradingMode()) return;

  const subscriptions = [
    { symbol: "X:BTCUSD", kind: "trades" },
    { symbol: "X:ETHUSD", kind: "trades" },
    { symbol: "EURUSD", kind: "quotes" },
    { symbol: "AAPL", kind: "trades" },
    { symbol: "I:SPX", kind: "trades" },
  ];

  for (const item of subscriptions) {
    try {
      polygonSocket.subscribe(item.symbol, item.kind);
      console.log("🔥 AUTO SUBSCRIBED:", item.symbol, item.kind);
    } catch (subErr) {
      console.warn("❌ AUTO SUBSCRIBE ERROR:", item.symbol, subErr?.message || subErr);
    }
  }
}

io.use((socket, next) => {
  const rawToken = socket.handshake?.auth?.token ||
    String(socket.handshake?.headers?.authorization || "").replace(/^Bearer\s+/i, "");
  if (!rawToken) {
    socket.data.userId = null;
    socket.data.isAdmin = false;
    return next();
  }

  try {
    const payload = jwt.verify(String(rawToken), process.env.JWT_SECRET || "dev_secret");
    const userId = String(payload?.id || payload?.sub || payload?.userId || payload?._id || "").trim();
    if (!userId) return next(new Error("unauthorized"));
    const role = String(payload?.role || payload?.type || "").toLowerCase();
    socket.data.userId = userId;
    socket.data.isAdmin = role === "admin" || payload?.isAdmin === true || payload?.admin === true;
    return next();
  } catch {
    return next(new Error("unauthorized"));
  }
});

io.on("connection", (socket) => {
  console.log("📡 Cliente conectado:", socket.id);
  if (socket.data.userId) socket.join(`user:${String(socket.data.userId)}`);
  if (socket.data.isAdmin) socket.join("admin");

  try { socket.emit("prices_snapshot", getPriceStore() || {}); } catch { socket.emit("prices_snapshot", {}); }

  socket.on("join_user_room", ({ token, userId } = {}) => {
    try {
      // Nunca aceptar userId por sí solo: debe coincidir con un token firmado.
      let uid = String(socket.data.userId || "").trim();
      if (token) {
        const payload = jwt.verify(String(token), process.env.JWT_SECRET || "dev_secret");
        const tokenUserId = String(payload?.id || payload?.sub || payload?.userId || payload?._id || "").trim();
        if (!tokenUserId || uid && uid !== tokenUserId) throw new Error("user_mismatch");
        uid = tokenUserId;
      }
      if (!uid || userId && String(userId) !== uid) throw new Error("user_mismatch");
      socket.data.userId = uid;
      socket.join(`user:${uid}`);
      socket.emit("room_joined", { ok: true });
    } catch {
      socket.emit("room_joined", { ok: false, error: "invalid_token_or_user" });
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

  const subscribeForClient = (rawSymbol, kind = "trades") => {
    if (!rawSymbol) return;
    try {
      const cleanSymbol = normalizeSymbol(rawSymbol);
      if (!cleanSymbol) return;
      const polygonSymbol = toPolygonSymbol(cleanSymbol);

      if (isSimulatedTradingMode()) {
        simulatedActiveSymbols.add(cleanSymbol);
        const quote = getSimulatedMarketQuote(cleanSymbol, false);
        if (quote) safeStorePrice(cleanSymbol, quote.price, quote);
      } else if (polygonSocket?.subscribe && polygonSymbol) {
        polygonSocket.subscribe(polygonSymbol, kind);
      }

      socket.join(cleanSymbol);
    } catch (error) {
      console.warn("subscribe error:", error?.message || error);
    }
  };

  socket.on("subscribe", ({ symbol, kind } = {}) => subscribeForClient(symbol, kind || "trades"));
  socket.on("subscribe_symbol", ({ symbol, tvSymbol } = {}) => subscribeForClient(tvSymbol || symbol, "trades"));
  socket.on("subscribe_prices", ({ symbols } = {}) => {
    for (const symbol of Array.isArray(symbols) ? symbols : []) subscribeForClient(symbol, "quotes");
  });
  socket.on("request_prices", ({ symbols } = {}) => {
    for (const symbol of Array.isArray(symbols) ? symbols : []) subscribeForClient(symbol, "quotes");
    try { socket.emit("prices_snapshot", getPriceStore() || {}); } catch {}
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

try {
  if (isSimulatedTradingMode()) {
    console.log("Motor interno de precios activo; la ejecución utiliza las cotizaciones de la plataforma.");
  } else if (!process.env.POLYGON_API_KEY) {
    console.warn("⚠️ POLYGON_API_KEY no definido — realtime limitado");
  } else {
    polygonSocket = new PolygonSocket({
      apiKey: process.env.POLYGON_API_KEY,
      onPrice: async (data) => {
        try {
          console.log("📊 PRICE RAW:", JSON.stringify(data, null, 2));
          const symbol = extractSymbol(data);
          let finalPrice = extractPrice(data);
          console.log("🔥 EXTRACTED PRICE:", finalPrice);
          if (!symbol) {
            console.warn("❌ SYMBOL INVALID:", data);
            return;
          }
          if (!finalPrice || !Number.isFinite(finalPrice) || finalPrice <= 0) {
            try {
              console.warn("⚠️ SOCKET PRICE INVALID -> FETCH FALLBACK:", symbol);
              const fallback = await fetchPolygonLastPrice(symbol);
              finalPrice = fallback?.price || null;
              if (finalPrice && Number.isFinite(finalPrice) && finalPrice > 0) {
                safeStorePrice(symbol, finalPrice, fallback.raw);
                console.log("✅ STORE UPDATED FALLBACK:", symbol, finalPrice);
              }
            } catch (fallbackErr) {
              console.warn("❌ FALLBACK FETCH ERROR:", fallbackErr?.message || fallbackErr);
            }
          }
          if (!finalPrice || !Number.isFinite(finalPrice) || finalPrice <= 0) {
            console.warn("❌ FINAL PRICE INVALID:", symbol, finalPrice);
            return;
          }
          safeStorePrice(symbol, Number(finalPrice), data);
          console.log("✅ STORE UPDATED:", symbol, finalPrice);
          if (priceHandler?.handle) {
            try { priceHandler.handle({ ...data, symbol, price: Number(finalPrice) }); } catch (handlerErr) { console.warn("priceHandler.handle error:", handlerErr?.message || handlerErr); }
          }
          if (typeof updatePriceStore === "function") {
            try { updatePriceStore(symbol, Number(finalPrice)); } catch (storeErr) { console.warn("updatePriceStore error:", storeErr?.message || storeErr); }
          }
          scheduleLivePnLSync(symbol);
        } catch (err) {
          console.warn("onPrice handler error:", err?.message || err);
        }
      },
      onOpen: async () => {
        console.log("✅ PolygonSocket abierto");
        try { await safeAutoSubscribeDefaults(); } catch (err) { console.warn("❌ AUTO SUBSCRIBE FAILED:", err?.message || err); }
      },
      onClose: () => { console.log("❌ PolygonSocket cerrado"); },
      onError: (err) => { console.error("❌ PolygonSocket error:", err?.message || err); },
    });

    const maybe = polygonSocket.connect();
    if (maybe && typeof maybe.then === "function") {
      maybe.catch((err) => {
        console.warn("❌ PolygonSocket.connect() rejected:", err?.message || err);
        polygonSocket = null;
      });
    }
    console.log("🔌 Intentando conectar PolygonSocket...");
  }
} catch (err) {
  console.error("❌ Error inicializando PolygonSocket:", err?.message || err);
  polygonSocket = null;
}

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
    const rawSymbol = String(req.query.symbol || req.query.tvSymbol || req.query.selectedSymbol || "");
    const symbol = normalizeSymbol(rawSymbol);

    if (!symbol) {
      return res.status(400).json({ ok: false, error: "Símbolo requerido" });
    }

    // La API solo entrega cotizaciones del proveedor. Nunca genera precios ficticios.
    const price = await resolvePriceWithFallback(symbol, {}, null, "mark");
    if (!Number.isFinite(price) || price <= 0) {
      return res.status(409).json({
        ok: false,
        error: "live_quote_unavailable",
        message: `No hay un precio disponible para ${symbol}. Actualiza el mercado e inténtalo otra vez.`,
        symbol,
      });
    }

    const found = findBestPriceMatch(symbol, getPriceStore());
    return res.json({
      ok: true,
      symbol,
      price,
      currentPrice: price,
      last: price,
      close: price,
      bid: found ? getQuoteBid(found) : null,
      ask: found ? getQuoteAsk(found) : null,
      updatedAt: found?.updatedAt || found?.ts || new Date().toISOString(),
      source: found?.source || "massive-rest",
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
    if (err) {
      console.error("Error sirviendo index.html:", err);
      res.status(err.status || 500).send("Error loading app");
    }
  });
});
/* =========================
   START / SHUTDOWN
   ========================= */

const PORT = Number(process.env.PORT) || 3000;

const server = httpServer.listen(PORT, "0.0.0.0", () => {
  console.log(`🚀 Server running on ${PORT}`);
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
