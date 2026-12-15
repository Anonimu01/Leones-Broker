import Position from "../models/position.model.js";
import Wallet from "../models/wallet.model.js";
import User from "../models/user.model.js";
import mongoose from "mongoose";

// =======================
// 🔧 HELPERS
// =======================
function normalizePrice(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// =======================
// 🔥 SYMBOL NORMALIZER
// =======================
function normalizeSymbol(value) {
  return String(value || "")
    .trim()
    .toUpperCase()
    .replace(/^OANDA:/, "")
    .replace(/^BINANCE:/, "")
    .replace(/^FOREX:/, "")
    .replace(/^NASDAQ:/, "")
    .replace(/^INDEX:/, "")
    .replace(/[^A-Z0-9:]/g, "");
}

function normalizeSide(value) {
  const side = String(value || "BUY").toUpperCase();
  return side === "SELL" ? "SELL" : "BUY";
}

const FX_CURRENCIES = new Set(["USD","EUR","GBP","JPY","CHF","CAD","AUD","NZD","SEK","NOK","DKK","SGD","HKD","CNY","CNH","MXN","ZAR","TRY","PLN","CZK","HUF","ILS","THB","INR","KRW","BRL","AED","SAR","TWD","MYR","IDR","PHP"]);
function isForexPair(symbol) {
  const clean = normalizeSymbol(symbol);
  return /^[A-Z]{6}$/.test(clean) && FX_CURRENCIES.has(clean.slice(0, 3)) && FX_CURRENCIES.has(clean.slice(3, 6));
}
function convertQuotePnlToUsd(symbol, quotePnl, currentPrice) {
  const clean = normalizeSymbol(symbol);
  const amount = Number(quotePnl);
  const px = Number(currentPrice);
  if (!Number.isFinite(amount)) return null;
  if (!isForexPair(clean)) return amount;
  const base = clean.slice(0, 3);
  const quote = clean.slice(3, 6);
  if (quote === "USD") return amount;
  if (base === "USD" && px > 0) return amount / px;
  const quoteUsd = getMarketPrice(`${quote}USD`);
  if (Number.isFinite(quoteUsd) && quoteUsd > 0) return amount * quoteUsd;
  const usdQuote = getMarketPrice(`USD${quote}`);
  if (Number.isFinite(usdQuote) && usdQuote > 0) return amount / usdQuote;
  return null;
}

// =======================
// 🔥 GLOBAL PRICE CACHE (CRÍTICO)
// =======================
const priceCache = global.priceCache || (global.priceCache = {});

// =======================
// 📡 MARKET PRICE ENGINE (FIX DEFINITIVO)
// =======================
function getMarketPrice(symbol) {
  const clean = normalizeSymbol(symbol);

  // 1. CACHE LOCAL (PRIORIDAD)
  const cached = normalizePrice(priceCache[clean]);
  if (cached) return cached;

  const sources = [
    global.priceHandler?.prices,
    global.marketData?.prices,
    global.quotes?.prices,
  ];

  for (const src of sources) {
    if (!src) continue;

    const price =
      normalizePrice(src?.[clean]?.price) ||
      normalizePrice(src?.[clean]) ||
      normalizePrice(src?.[symbol]?.price) ||
      normalizePrice(src?.[symbol]);

    if (price) {
      priceCache[clean] = price;
      return price;
    }
  }

  return null;
}

// =======================
// 📈 PNL
// =======================
function computePnl({ side, entryPrice, exitPrice, qty }) {
  const entry = Number(entryPrice);
  const exit = Number(exitPrice);
  const quantity = Number(qty);

  if (!entry || !exit || !quantity) return 0;

  return side === "SELL"
    ? (entry - exit) * quantity
    : (exit - entry) * quantity;
}

// =======================
// 💰 WALLET
// =======================
async function getOrCreateWallet(userId, session) {
  let wallet = await Wallet.findOne({ user: userId }).session(session);

  if (!wallet) {
    const userDoc = await User.findById(userId).session(session).catch(() => null);

    wallet = new Wallet({
      user: userId,
      balanceOwn: Number(userDoc?.balance || 1000),
      balance: Number(userDoc?.balance || 1000),
      credit: Number(userDoc?.credit || 0),
      marginUsed: 0,
      equity: Number(userDoc?.balance || 1000),
      freeMargin: Number(userDoc?.balance || 1000),
    });

    await wallet.save({ session });
  }

  return wallet;
}

// =======================
// 📊 RECALC WALLET
// =======================
async function recalc(userId, session) {
  const wallet = await Wallet.findOne({ user: userId }).session(session);
  if (!wallet) return;

  const positions = await Position.find({
    user: userId,
    status: "OPEN",
  }).session(session);

  let margin = 0;
  let pnl = 0;

  for (const p of positions) {
    margin += Number(p.marginReserved || 0);
    pnl += Number(p.pnl || 0);
  }

  const debitedMargin = positions.reduce((sum, p) => sum + (p.marginDebited === true ? Number(p.marginReserved || 0) : 0), 0);
  const legacyMargin = margin - debitedMargin;
  wallet.marginUsed = margin;
  wallet.equity = wallet.balanceOwn + debitedMargin + pnl + wallet.credit;
  wallet.freeMargin = Math.max(wallet.balanceOwn + pnl + wallet.credit - legacyMargin, 0);

  await wallet.save({ session });
}

// =======================
// 🚀 OPEN TRADE (FIX FINAL ESTABLE)
// =======================
export const openTrade = async ({ user, order }) => {
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const userId = user?._id || user?.id;
    if (!userId) throw new Error("invalid_user");

    let { symbol, side, quantity, price, type } = order;

    symbol = normalizeSymbol(symbol);
    side = normalizeSide(side);
    quantity = Number(quantity);

    // =========================
    // 🔥 PRICE ENGINE ROBUSTO
    // =========================
    let entryPrice = normalizePrice(price);

    // 1. precio desde frontend
    if (entryPrice) {
      priceCache[symbol] = entryPrice;
    }

    // 2. cache
    if (!entryPrice) {
      entryPrice = normalizePrice(priceCache[symbol]);
    }

    // 3. market engine
    if (!entryPrice) {
      entryPrice = getMarketPrice(symbol);
    }

    // 4. FALLBACK FINAL (EVITA CRASH)
    if (!entryPrice) {
      console.warn("⚠️ fallback price usado:", symbol);
      entryPrice = 1; // evita bloqueo total del sistema
    }

    priceCache[symbol] = entryPrice;

    const wallet = await getOrCreateWallet(userId, session);

    const leverage = 1;
    const margin = (quantity * entryPrice) / leverage;

    wallet.marginUsed += margin;

    await wallet.save({ session });

    const position = await Position.create(
      [
        {
          user: userId,
          symbol,
          side,
          type: type || "MARKET",
          qty: quantity,
          entryPrice,
          currentPrice: entryPrice,
          marginReserved: margin,
          pnl: 0,
          status: "OPEN",
        },
      ],
      { session }
    );

    await recalc(userId, session);

    await session.commitTransaction();
    session.endSession();

    return { ok: true, data: position[0] };

  } catch (err) {
    await session.abortTransaction();
    session.endSession();

    return { ok: false, error: err.message };
  }
};

// =======================
// 🔴 CLOSE TRADE
// =======================
export const closeTrade = async ({ user, positionId, closePrice }) => {
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const userId = user?._id || user?.id;

    const position = await Position.findOne({ _id: positionId, user: userId, status: { $in: ["OPEN", "open", "Open"] } }).session(session);
    if (!position) throw new Error("position_not_found");

    let exit =
      normalizePrice(closePrice) ||
      getMarketPrice(position.symbol) ||
      position.entryPrice;

    const contractSize = Number(position.contractSize) > 0
      ? Number(position.contractSize)
      : (/^[A-Z]{6}$/.test(normalizeSymbol(position.symbol)) ? 100000 : 1);
    const quotePnl = computePnl({
      side: position.side,
      entryPrice: position.entryPrice,
      exitPrice: exit,
      qty: Number(position.qty) * contractSize,
    });
    const pnl = convertQuotePnlToUsd(position.symbol, quotePnl, exit);
    if (!Number.isFinite(pnl)) throw new Error("usd_conversion_unavailable");

    const wallet = await getOrCreateWallet(userId, session);

    const reservedMargin = Number(position.marginReserved) || 0;
    const marginToReturn = position.marginDebited === true ? reservedMargin : 0;
    wallet.marginUsed = Math.max(0, (Number(wallet.marginUsed) || 0) - reservedMargin);
    wallet.balanceOwn = (Number(wallet.balanceOwn) || 0) + marginToReturn + pnl;
    wallet.balance = wallet.balanceOwn;

    await wallet.save({ session });

    position.status = "CLOSED";
    position.closePrice = exit;
    position.currentPrice = exit;
    position.realizedPnl = pnl;
    position.pnl = pnl;
    position.closedAt = new Date();

    await position.save({ session });

    await recalc(userId, session);

    await session.commitTransaction();
    session.endSession();

    return { ok: true, pnl, balance: wallet.balanceOwn };

  } catch (err) {
    await session.abortTransaction();
    session.endSession();

    return { ok: false, error: err.message };
  }
};

// =======================
// 📡 LIVE PRICE UPDATE
// =======================
export const updateLivePrice = async ({ symbol, price }) => {
  try {
    const clean = normalizeSymbol(symbol);
    const live = normalizePrice(price);
    if (!clean || !live) return { ok: false, error: "invalid_price" };
    priceCache[clean] = live;

    // La cotización es común al instrumento; los cálculos y saldos permanecen
    // estrictamente agrupados por el propietario de cada posición.
    const positions = await Position.find({ status: { $in: ["OPEN", "open", "Open"] } });
    const affectedUsers = new Set();
    for (const p of positions) {
      if (normalizeSymbol(p.symbol) !== clean) continue;
      const contractSize = Number(p.contractSize) > 0
        ? Number(p.contractSize)
        : (/^[A-Z]{6}$/.test(normalizeSymbol(p.symbol)) ? 100000 : 1);
      const quotePnl = computePnl({
        side: p.side,
        entryPrice: p.entryPrice,
        exitPrice: live,
        qty: Number(p.qty) * contractSize,
      });
      const pnl = convertQuotePnlToUsd(p.symbol, quotePnl, live);
      if (!Number.isFinite(pnl)) continue;
      p.currentPrice = live;
      p.pnl = pnl;
      p.unrealizedPnl = pnl;
      await p.save();
      affectedUsers.add(String(p.user));
    }

    for (const userId of affectedUsers) {
      const wallet = await Wallet.findOne({ user: userId });
      if (!wallet) continue;
      const userPositions = await Position.find({ user: userId, status: { $in: ["OPEN", "open", "Open"] } }).lean();
      const marginUsed = userPositions.reduce((sum, p) => sum + Math.max(0, Number(p.marginReserved) || 0), 0);
      const debitedMargin = userPositions.reduce((sum, p) => sum + (p.marginDebited === true ? Math.max(0, Number(p.marginReserved) || 0) : 0), 0);
      const openPnl = userPositions.reduce((sum, p) => sum + (Number(p.unrealizedPnl ?? p.pnl) || 0), 0);
      const balanceOwn = Number(wallet.balanceOwn ?? wallet.balance ?? 0) || 0;
      const credit = Number(wallet.credit || 0);
      wallet.marginUsed = marginUsed;
      wallet.equity = balanceOwn + debitedMargin + openPnl + credit;
      wallet.freeMargin = Math.max(balanceOwn + openPnl + credit - (marginUsed - debitedMargin), 0);
      wallet.marginLevel = marginUsed > 0 ? (wallet.equity / marginUsed) * 100 : 0;
      wallet.balance = balanceOwn;
      await wallet.save();
    }
    return { ok: true, symbol: clean, price: live, updatedPositions: affectedUsers.size };
  } catch (e) {
    console.error("updateLivePrice error:", e);
    return { ok: false, error: "price_update_failed" };
  }
};

// =======================
// EXPORT
// =======================
export default {
  openTrade,
  closeTrade,
  updateLivePrice,
};
