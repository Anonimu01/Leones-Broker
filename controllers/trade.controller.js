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
  return Math.round(n * 100) / 100;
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

function getUserId(user) {
  return user?._id || user?.id || user?.userId || user?.sub || null;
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
      credit: Number(userDoc?.credit ?? 0),
      marginUsed: 0,
      pnl: 0,
      equity: Number(userDoc?.balance ?? 0),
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
  wallet.pnl = pnl;
  wallet.equity = wallet.balanceOwn + margin + pnl + wallet.credit;
  wallet.freeMargin = wallet.balanceOwn + pnl + wallet.credit;

  await wallet.save({ session });
}

// =======================
// 🚀 OPEN TRADE (FIX FINAL ESTABLE)
// =======================
export const openTrade = async ({ user, order }) => {
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const userId = getUserId(user);
    if (!userId) throw new Error("invalid_user");

    let { symbol, side, quantity, price, type } = order;

    symbol = normalizeSymbol(symbol);
    side = normalizeSide(side);
    quantity = Number(quantity);

    if (!symbol || !Number.isFinite(quantity) || quantity <= 0) {
      throw new Error("invalid_order");
    }

    // No abrir operaciones con un precio inventado. Se usa el precio enviado
    // por el flujo de ejecución o la última cotización conocida por el servidor.
    let entryPrice = normalizePrice(price) || getMarketPrice(symbol);
    if (!entryPrice) throw new Error("live_quote_unavailable");

    priceCache[symbol] = entryPrice;

    const wallet = await getOrCreateWallet(userId, session);
    const leverageValue = Number(wallet.leverageFactor ?? user?.leverageFactor ?? 1);
    const leverage = Number.isFinite(leverageValue) && leverageValue >= 1 ? leverageValue : 1;
    const notional = roundUSD(quantity * entryPrice);
    const margin = Math.max(0.01, roundUSD(notional / leverage));

    const openPositions = await Position.find({
      user: userId,
      status: { $in: ["OPEN", "open", "Open"] },
    }).session(session).select("side entryPrice currentPrice qty").lean();

    const openPnl = roundUSD(openPositions.reduce((sum, position) => {
      const current = Number(position.currentPrice ?? position.entryPrice ?? 0);
      return sum + computePnl({
        side: normalizeSide(position.side),
        entryPrice: position.entryPrice,
        exitPrice: current,
        qty: position.qty,
      });
    }, 0));

    const availableBalance = roundUSD(Number(wallet.balanceOwn || 0) + openPnl);
    if (notional > availableBalance || margin > Number(wallet.balanceOwn || 0)) {
      const err = new Error("insufficient_balance");
      err.requiredAmount = notional;
      err.availableBalance = Math.max(availableBalance, 0);
      throw err;
    }

    wallet.balanceOwn = roundUSD(Number(wallet.balanceOwn || 0) - margin);
    wallet.marginUsed = roundUSD(Number(wallet.marginUsed || 0) + margin);
    wallet.pnl = openPnl;
    wallet.equityReported = roundUSD(wallet.balanceOwn + wallet.marginUsed + openPnl + Number(wallet.credit || 0));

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
          leverage,
          pnl: 0,
          unrealizedPnl: 0,
          status: "OPEN",
        },
      ],
      { session }
    );

    await recalc(userId, session);
    await User.updateOne(
      { _id: userId },
      { $set: { balance: wallet.balanceOwn } },
      { session }
    );

    await session.commitTransaction();
    session.endSession();

    return { ok: true, data: position[0] };

  } catch (err) {
    await session.abortTransaction();
    session.endSession();

    return {
      ok: false,
      error: err.message,
      message: err.message === "insufficient_balance"
        ? "El monto de la operación supera el saldo disponible."
        : err.message,
      requiredAmount: err.requiredAmount,
      availableBalance: err.availableBalance,
    };
  }
};

// =======================
// 🔴 CLOSE TRADE
// =======================
export const closeTrade = async ({ user, positionId, closePrice }) => {
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const userId = getUserId(user);

    const position = await Position.findById(positionId).session(session);
    const ownerId = position?.user?._id || position?.user;
    if (!position || String(ownerId) !== String(userId) || String(position.status || "").toUpperCase() !== "OPEN") {
      throw new Error("position_not_found");
    }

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

    const releasedMargin = roundUSD(Number(position.marginReserved || 0));
    wallet.balanceOwn = roundUSD(Number(wallet.balanceOwn || 0) + releasedMargin + pnl);

    await wallet.save({ session });

    position.status = "CLOSED";
    position.closePrice = exit;
    position.pnl = pnl;
    position.realizedPnl = pnl;
    position.closedAt = new Date();
    position.marginReserved = 0;

    await position.save({ session });

    await recalc(userId, session);
    await User.updateOne(
      { _id: userId },
      { $set: { balance: wallet.balanceOwn } },
      { session }
    );

    // El saldo visible incluye el P/L flotante de las posiciones que siguen abiertas.
    // El P/L de la posición cerrada ya quedó incorporado una sola vez en balanceOwn.
    const remainingOpenPositions = await Position.find({
      user: userId,
      status: "OPEN",
    }).session(session).select("pnl").lean();

    const openPnl = roundUSD(
      remainingOpenPositions.reduce((sum, item) => sum + (Number(item.pnl) || 0), 0)
    );
    const updatedWallet = await Wallet.findOne({ user: userId }).session(session);
    const balanceOwn = roundUSD(Number(updatedWallet?.balanceOwn ?? wallet.balanceOwn) || 0);
    const displayedBalance = roundUSD(balanceOwn + openPnl);
    const marginUsed = roundUSD(Number(updatedWallet?.marginUsed) || 0);
    const credit = roundUSD(Number(updatedWallet?.credit) || 0);
    const equity = roundUSD(balanceOwn + marginUsed + openPnl + credit);
    const freeMargin = roundUSD(Math.max(balanceOwn + openPnl + credit, 0));

    const account = {
      balance: displayedBalance,
      balanceOwn,
      openPnl,
      pnl: openPnl,
      equity,
      marginUsed,
      freeMargin,
      availableBalance: freeMargin,
    };

    await session.commitTransaction();
    session.endSession();

    return {
      ok: true,
      pnl,
      marginReleased: releasedMargin,
      balance: displayedBalance,
      account,
    };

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

    const positions = await Position.find({ status: { $in: ["OPEN", "open", "Open"] } });
    const userIds = new Set();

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
      p.unrealizedPnl = pnl;

      await p.save();
      userIds.add(String(p.user));
    }

    for (const userId of userIds) {
      await recalc(userId);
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
