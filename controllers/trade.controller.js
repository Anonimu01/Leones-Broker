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
  const side = String(value || "BUY").toUpperCase();
  return side === "SELL" ? "SELL" : "BUY";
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
    const balance = Number(userDoc?.balance ?? 0) || 0;
    const credit = Number(userDoc?.credit ?? 0) || 0;
    wallet = new Wallet({
      user: userId,
      balanceOwn: balance,
      balance,
      credit,
      marginUsed: 0,
      leverageFactor: Number(userDoc?.leverage ?? userDoc?.leverageFactor ?? 1) || 1,
      equity: balance + credit,
      freeMargin: balance + credit,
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
  let marginMovedToReserve = 0;
  let pnl = 0;
  for (const p of positions) {
    margin += Number(p.marginReserved || 0);
    marginMovedToReserve += Number(p.marginReservedOwn || 0) + Number(p.marginReservedCredit || 0);
    pnl += Number(p.pnl || 0);
  }

  wallet.marginUsed = margin;
  wallet.marginMovedToReserve = marginMovedToReserve;
  wallet.equity = wallet.balanceOwn + marginMovedToReserve + pnl + wallet.credit;
  wallet.freeMargin = Math.max(wallet.equity - margin, 0);
  wallet.marginLevel = margin > 0 ? (wallet.equity / margin) * 100 : 0;
  await wallet.save({ session });
  return wallet;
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

    const userDoc = await User.findById(userId).session(session);
    if (!userDoc) throw new Error("invalid_user");

    let { symbol, side, quantity, price, type } = order;
    symbol = normalizeSymbol(symbol);
    side = normalizeSide(side);
    quantity = Number(quantity);
    if (!symbol || !Number.isFinite(quantity) || quantity <= 0) throw new Error("invalid_order");

    let entryPrice = normalizePrice(price);
    if (entryPrice) priceCache[symbol] = entryPrice;
    if (!entryPrice) entryPrice = normalizePrice(priceCache[symbol]);
    if (!entryPrice) entryPrice = getMarketPrice(symbol);
    if (!entryPrice) {
      console.warn("⚠️ fallback price usado:", symbol);
      entryPrice = 1;
    }
    priceCache[symbol] = entryPrice;

    const wallet = await getOrCreateWallet(userId, session);
    const leverageValue = Number(wallet.leverageFactor ?? userDoc.leverage ?? 1);
    const leverage = Number.isFinite(leverageValue) && leverageValue > 0 ? leverageValue : 1;
    const margin = Math.max(1, roundUSD((quantity * entryPrice) / leverage));

    const ownAvailable = Math.max(Number(wallet.balanceOwn ?? 0) || 0, 0);
    const creditAvailable = Math.max(Number(wallet.credit ?? 0) || 0, 0);
    if (margin > ownAvailable + creditAvailable) throw new Error("insufficient_margin");

    const marginReservedOwn = Math.min(margin, ownAvailable);
    const marginReservedCredit = Math.max(margin - marginReservedOwn, 0);

    wallet.balanceOwn = ownAvailable - marginReservedOwn;
    wallet.balance = wallet.balanceOwn;
    wallet.credit = creditAvailable - marginReservedCredit;
    wallet.marginUsed = Number(wallet.marginUsed || 0) + margin;
    await wallet.save({ session });

    userDoc.balance = wallet.balanceOwn;
    userDoc.credit = wallet.credit;
    await userDoc.save({ session });

    const [position] = await Position.create([{
      user: userId,
      symbol,
      side,
      type: type || "MARKET",
      qty: quantity,
      entryPrice,
      currentPrice: entryPrice,
      marginReserved: margin,
      marginReservedOwn,
      marginReservedCredit,
      leverage,
      pnl: 0,
      status: "OPEN",
    }], { session });

    const updatedWallet = await recalc(userId, session);
    await session.commitTransaction();
    session.endSession();

    return {
      ok: true,
      data: position,
      balance: updatedWallet?.balanceOwn ?? wallet.balanceOwn,
      marginUsed: updatedWallet?.marginUsed ?? wallet.marginUsed,
      equity: updatedWallet?.equity ?? wallet.equity,
      freeMargin: updatedWallet?.freeMargin ?? wallet.freeMargin,
    };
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
    if (!userId) throw new Error("invalid_user");

    const position = await Position.findOne({
      _id: positionId,
      user: userId,
      status: "OPEN",
    }).session(session);

    if (!position) throw new Error("position_not_found");

    const exit = normalizePrice(closePrice);
    if (!exit) throw new Error("live_quote_unavailable");

    const pnl = roundUSD(computePnl({
      side: position.side,
      entryPrice: position.entryPrice,
      exitPrice: exit,
      qty: position.qty,
    }));

    const wallet = await getOrCreateWallet(userId, session);
    const marginReservedOwn = Number(position.marginReservedOwn ?? 0) || 0;
    const marginReservedCredit = Number(position.marginReservedCredit ?? 0) || 0;

    // Devolver el margen a su fuente original y aplicar el P/L una sola vez.
    wallet.balanceOwn = Number(wallet.balanceOwn || 0) + marginReservedOwn + pnl;
    wallet.balance = wallet.balanceOwn;
    wallet.credit = Number(wallet.credit || 0) + marginReservedCredit;

    position.status = "CLOSED";
    position.closePrice = exit;
    position.currentPrice = exit;
    position.pnl = pnl;
    position.realizedPnl = pnl;
    position.closedAt = new Date();
    await position.save({ session });

    await User.updateOne(
      { _id: userId },
      { $set: { balance: wallet.balanceOwn, credit: wallet.credit } },
      { session }
    );

    const updatedWallet = await recalc(userId, session);
    await session.commitTransaction();
    session.endSession();

    return {
      ok: true,
      pnl,
      balance: updatedWallet?.balanceOwn ?? wallet.balanceOwn,
      marginReleased: Number(position.marginReserved || 0),
      account: {
        balance: updatedWallet?.balanceOwn ?? wallet.balanceOwn,
        balanceOwn: updatedWallet?.balanceOwn ?? wallet.balanceOwn,
        credit: updatedWallet?.credit ?? wallet.credit,
        marginUsed: updatedWallet?.marginUsed ?? wallet.marginUsed,
        equity: updatedWallet?.equity ?? wallet.equity,
        freeMargin: updatedWallet?.freeMargin ?? wallet.freeMargin,
      },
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
