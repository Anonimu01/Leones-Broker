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

// El saldo de la cuenta se contabiliza en dólares enteros.
function roundUSD(value) {
  const n = Number(value) || 0;
  return Math.sign(n) * Math.round(Math.abs(n));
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
  const side = String(value || "").trim().toUpperCase();
  return side === "BUY" || side === "SELL" ? side : "";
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
      balanceOwn: Number(userDoc?.balance ?? 0),
      balance: Number(userDoc?.balance ?? 0),
      credit: Number(userDoc?.credit ?? 0),
      marginUsed: 0,
      equity: Number(userDoc?.balance ?? 0) + Number(userDoc?.credit ?? 0),
      freeMargin: Number(userDoc?.balance ?? 0) + Number(userDoc?.credit ?? 0),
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

  wallet.marginUsed = margin;
  wallet.equity = wallet.balanceOwn + pnl + wallet.credit;
  wallet.freeMargin = wallet.equity - margin;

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
    if (!symbol || !["BUY", "SELL"].includes(side) || !Number.isFinite(quantity) || quantity <= 0) {
      throw new Error("invalid_order");
    }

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

    // Nunca abrir una operación con un precio inventado o una cotización ausente.
    if (!entryPrice) throw new Error("live_quote_unavailable");

    priceCache[symbol] = entryPrice;

    const wallet = await getOrCreateWallet(userId, session);

    const leverage = 1;
    const margin = Math.max(1, roundUSD((quantity * entryPrice) / leverage));
    const openPositions = await Position.find({ user: userId, status: "OPEN" }).session(session);
    const openPnl = openPositions.reduce((sum, p) => sum + Number(p.pnl || 0), 0);
    const equity = Number(wallet.balanceOwn || 0) + Number(wallet.credit || 0) + openPnl;
    const availableMargin = equity - Number(wallet.marginUsed || 0);
    if (margin > availableMargin) throw new Error("insufficient_free_margin");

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

    const position = await Position.findById(positionId).session(session);
    const ownerId = position?.user?._id || position?.user;
    if (!position || String(ownerId) !== String(userId)) throw new Error("position_not_found");
    if (position.status !== "OPEN") throw new Error("position_already_closed");

    const exit = normalizePrice(closePrice);
    if (!exit) {
      throw new Error("live_quote_unavailable");
    }

    const pnl = roundUSD(computePnl({
      side: position.side,
      entryPrice: position.entryPrice,
      exitPrice: exit,
      qty: position.qty,
    }));

    const wallet = await getOrCreateWallet(userId, session);

    wallet.balanceOwn += pnl;
    wallet.balance = wallet.balanceOwn;

    await wallet.save({ session });

    const closedPosition = await Position.findOneAndUpdate(
      { _id: position._id, user: userId, status: "OPEN" },
      { $set: { status: "CLOSED", closePrice: exit, currentPrice: exit, pnl, profit: pnl, realizedPnl: pnl, closedAt: new Date() } },
      { new: true, session, runValidators: true }
    );
    if (!closedPosition) throw new Error("position_already_closed");

    await recalc(userId, session);

    await session.commitTransaction();
    session.endSession();

    return { ok: true, pnl, balance: wallet.balanceOwn, freeMargin: wallet.freeMargin, positionId: String(position._id) };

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
    if (!live) return;

    priceCache[clean] = live;

    const positions = await Position.find({ status: "OPEN" });

    for (const p of positions) {
      if (normalizeSymbol(p.symbol) !== clean) continue;

      const pnl = roundUSD(computePnl({
        side: p.side,
        entryPrice: p.entryPrice,
        exitPrice: live,
        qty: p.qty,
      }));

      p.currentPrice = live;
      p.pnl = pnl;

      await p.save();
    }
  } catch (e) {
    console.error("updateLivePrice error:", e);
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
