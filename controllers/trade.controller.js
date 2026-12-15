import Position from "../models/position.model.js";
import Wallet from "../models/wallet.model.js";
import User from "../models/user.model.js";
import mongoose from "mongoose";
import { summarizeClosedPositions } from "../utils/pnl-summary.js";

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
  wallet.freeMargin = Math.max(wallet.balanceOwn + pnl, 0);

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

    const availableBalance = roundUSD(Number(wallet.balanceOwn ?? wallet.balance ?? 0) + openPnl);
    if (notional > availableBalance) {
      const err = new Error("insufficient_balance");
      err.requiredAmount = notional;
      err.availableBalance = Math.max(availableBalance, 0);
      throw err;
    }

    wallet.balanceOwn = roundUSD(Number(wallet.balanceOwn ?? wallet.balance ?? 0) - margin);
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
          priceMode: String(process.env.TRADING_PRICE_MODE || "simulated").toLowerCase() === "live" ? "live" : "simulated",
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

// Si una segunda petición llega después del primer cierre, devolver el resultado
// existente sin volver a liberar margen ni acreditar el P/L.
async function getAlreadyClosedTradeResult(userId, positionId) {
  const closedPosition = await Position.findOne({
    _id: positionId,
    user: userId,
    status: "CLOSED",
  }).lean();
  if (!closedPosition) return null;

  const [wallet, userDoc, openPositions, allPositions] = await Promise.all([
    Wallet.findOne({ user: userId }).lean(),
    User.findById(userId).lean(),
    Position.find({ user: userId, status: { $in: ["OPEN", "open", "Open"] } })
      .select("side entryPrice currentPrice qty")
      .lean(),
    Position.find({ user: userId })
      .select("status state positionStatus closedAt closed_at realizedPnl profit pnl")
      .lean(),
  ]);

  const balanceOwn = roundUSD(Number(wallet?.balanceOwn ?? wallet?.balance ?? userDoc?.balance ?? 0));
  const credit = roundUSD(Number(wallet?.credit || 0));
  const marginUsed = roundUSD(Number(wallet?.marginUsed || 0));
  const openPnl = roundUSD(openPositions.reduce((sum, position) => {
    const current = Number(position.currentPrice ?? position.entryPrice ?? 0);
    return sum + computePnl({
      side: normalizeSide(position.side),
      entryPrice: position.entryPrice,
      exitPrice: current,
      qty: position.qty,
    });
  }, 0));
  const realizedSummary = summarizeClosedPositions(allPositions);
  const displayedBalance = roundUSD(balanceOwn + openPnl);
  const equity = roundUSD(balanceOwn + marginUsed + credit + openPnl);
  const realizedPnl = roundUSD(Number(closedPosition.realizedPnl ?? closedPosition.pnl ?? closedPosition.profit ?? 0));

  return {
    ok: true,
    alreadyClosed: true,
    ...realizedSummary,
    side: closedPosition.side,
    entryPrice: Number(closedPosition.entryPrice || 0),
    closePrice: Number(closedPosition.closePrice ?? closedPosition.currentPrice ?? 0),
    quantity: Number(closedPosition.qty || 0),
    qty: Number(closedPosition.qty || 0),
    pnl: realizedPnl,
    realizedPnl,
    marginReleased: 0,
    balanceAfter: balanceOwn,
    balance: displayedBalance,
    balanceOwn,
    mainBalance: balanceOwn,
    account: {
      balance: displayedBalance,
      balanceOwn,
      mainBalance: balanceOwn,
      ...realizedSummary,
      openPnl,
      pnl: openPnl,
      realizedPnl,
      credit,
      equity,
      marginUsed,
      freeMargin: Math.max(displayedBalance, 0),
      availableBalance: Math.max(displayedBalance, 0),
    },
    position: closedPosition,
  };
}

// =======================
// 🔴 CLOSE TRADE
// =======================
export const closeTrade = async ({ user, positionId, closePrice }) => {
  const userId = getUserId(user);
  if (!userId) return { ok: false, error: "invalid_user" };

  const exit = normalizePrice(closePrice);
  if (!exit) return { ok: false, error: "live_quote_unavailable" };

  const session = await mongoose.startSession();
  const maxAttempts = 5;

  try {
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        // withTransaction reintenta los errores transitorios del driver.
        // El bucle exterior cubre WriteConflict (código 112) aunque el servidor
        // no devuelva la etiqueta TransientTransactionError.
        const result = await session.withTransaction(async () => {
          const position = await Position.findOne({
            _id: positionId,
            user: userId,
            status: { $in: ["OPEN", "open", "Open"] },
          }).session(session);

          if (!position) throw new Error("position_not_found");

          // Compatibilidad con posiciones guardadas por versiones anteriores.
          const entryPrice = Number(
            position.entryPrice ?? position.openPrice ?? position.price ?? position.avgPrice ?? 0
          );
          const quantity = Number(
            position.qty ?? position.quantity ?? position.amount ?? position.size ?? 0
          );
          const side = String(position.side || position.direction || "BUY").toUpperCase();
          const sign = ["SELL", "SHORT", "PUT", "BEAR"].includes(side) ? -1 : 1;

          if (!Number.isFinite(entryPrice) || entryPrice <= 0 ||
              !Number.isFinite(quantity) || quantity <= 0) {
            throw new Error("invalid_position_amount");
          }

          // P/L realizado: positivo suma al efectivo y negativo lo descuenta.
          const realizedPnl = roundUSD((exit - entryPrice) * quantity * sign);

          const wallet = await getOrCreateWallet(userId, session);
          const balanceBefore = roundUSD(Number(wallet.balanceOwn ?? wallet.balance ?? 0));
          const marginUsedBefore = roundUSD(Math.max(Number(wallet.marginUsed || 0), 0));

          // Algunas operaciones antiguas no guardaron marginReserved aunque
          // el margen sí se descontó de la billetera. Recuperar esa reserva
          // repartiendo el margen no asignado entre las posiciones legacy.
          const openPositionsBefore = await Position.find({
            user: userId,
            status: { $in: ["OPEN", "open", "Open"] },
          })
            .session(session)
            .select("marginReserved entryPrice qty leverage")
            .lean();

          const storedMarginTotal = roundUSD(openPositionsBefore.reduce(
            (sum, item) => sum + Math.max(Number(item.marginReserved || 0), 0),
            0
          ));
          const legacyPositions = openPositionsBefore.filter(
            (item) => !(Number(item.marginReserved) > 0)
          );
          const legacyNotionalTotal = legacyPositions.reduce(
            (sum, item) => sum + Math.max(Number(item.entryPrice || 0) * Number(item.qty || 0), 0),
            0
          );
          const unassignedMargin = roundUSD(Math.max(marginUsedBefore - storedMarginTotal, 0));
          const storedPositionMargin = Math.max(Number(position.marginReserved || 0), 0);
          const positionNotional = Math.max(entryPrice * quantity, 0);
          const fallbackLeverage = Math.max(
            Number(position.leverage) || Number(wallet.leverageFactor) || 1,
            1
          );
          const otherLegacyPositions = legacyPositions.filter(
            (item) => String(item._id) !== String(position._id)
          );
          const legacyShare = otherLegacyPositions.length === 0
            ? unassignedMargin
            : legacyNotionalTotal > 0
              ? unassignedMargin * (positionNotional / legacyNotionalTotal)
              : 0;
          const derivedMargin = positionNotional / fallbackLeverage;
          const requestedMarginRelease = storedPositionMargin > 0
            ? storedPositionMargin
            : unassignedMargin > 0
              ? legacyShare
              : marginUsedBefore <= 0
                ? derivedMargin
                : 0;
          const safeMarginRelease = marginUsedBefore > 0
            ? Math.min(Math.max(requestedMarginRelease, 0), marginUsedBefore)
            : Math.max(requestedMarginRelease, 0);
          const releasedMargin = roundUSD(safeMarginRelease);

          const balanceAfter = roundUSD(
            balanceBefore + releasedMargin + realizedPnl
          );

          const closedAt = new Date();
          const closedFields = {
            status: "CLOSED",
            currentPrice: exit,
            closePrice: exit,
            qty: quantity,
            pnl: realizedPnl,
            profit: realizedPnl,
            realizedPnl,
            unrealizedPnl: 0,
            marginReserved: 0,
            closedAt,
            updatedAt: closedAt,
          };

          // Actualización condicional: una posición solo puede acreditarse
          // una vez, aunque lleguen dos solicitudes de cierre simultáneas.
          const closeWrite = await Position.updateOne(
            {
              _id: position._id,
              user: userId,
              status: { $in: ["OPEN", "open", "Open"] },
            },
            { $set: closedFields },
            { session }
          );

          const matched = closeWrite.matchedCount ?? closeWrite.n ?? 0;
          if (matched !== 1) throw new Error("position_not_found");

          // Leer el historial dentro de la misma transacción para devolver
          // el acumulado ya actualizado junto con el nuevo saldo del cierre.
          const allPositionsForSummary = await Position.find({ user: userId })
            .session(session)
            .select("status state positionStatus closedAt closed_at realizedPnl profit pnl")
            .lean();
          const realizedSummary = summarizeClosedPositions(allPositionsForSummary);

          const remainingOpenPositions = await Position.find({
            user: userId,
            status: { $in: ["OPEN", "open", "Open"] },
          })
            .session(session)
            .select("marginReserved pnl")
            .lean();

          // Mantener el total de margen de la billetera y liberar solamente
          // la reserva de esta operación. Así las posiciones legacy sin campo
          // marginReserved no hacen que se pierda el margen de las demás.
          const remainingMargin = roundUSD(Math.max(marginUsedBefore - releasedMargin, 0));
          const openPnl = roundUSD(remainingOpenPositions.reduce(
            (sum, item) => sum + (Number(item.pnl) || 0), 0
          ));

          wallet.balanceOwn = balanceAfter;
          wallet.marginUsed = remainingMargin;
          wallet.pnl = openPnl;
          wallet.equityReported = roundUSD(
            balanceAfter + remainingMargin + Number(wallet.credit || 0) + openPnl
          );
          wallet.updatedAt = new Date();
          await wallet.save({ session });

          // Sincronizar el saldo que otras pantallas leen desde User.balance.
          await User.updateOne(
            { _id: userId },
            { $set: { balance: balanceAfter } },
            { session }
          );

          const displayedBalance = roundUSD(balanceAfter + openPnl);
          const equity = roundUSD(
            balanceAfter + remainingMargin + Number(wallet.credit || 0) + openPnl
          );
          const freeMargin = roundUSD(Math.max(balanceAfter + openPnl, 0));

          return {
            ok: true,
            ...realizedSummary,
            side,
            entryPrice,
            closePrice: exit,
            quantity,
            qty: quantity,
            pnl: realizedPnl,
            realizedPnl,
            marginReleased: releasedMargin,
            balanceBefore,
            balanceAfter,
            balance: displayedBalance,
            balanceOwn: balanceAfter,
            mainBalance: balanceAfter,
            account: {
              balance: displayedBalance,
              balanceOwn: balanceAfter,
              mainBalance: balanceAfter,
              ...realizedSummary,
              openPnl,
              pnl: openPnl,
              realizedPnl,
              credit: Number(wallet.credit || 0),
              equity,
              marginUsed: remainingMargin,
              freeMargin,
              availableBalance: freeMargin,
            },
            position: { ...position.toObject(), ...closedFields },
          };
        }, {
          readPreference: "primary",
          readConcern: { level: "snapshot" },
          writeConcern: { w: "majority" },
        });

        return result;
      } catch (err) {
        if (String(err?.message || "") === "position_not_found") {
          if (session.inTransaction()) {
            await session.abortTransaction().catch(() => {});
          }
          const alreadyClosed = await getAlreadyClosedTradeResult(userId, positionId).catch(() => null);
          if (alreadyClosed) return alreadyClosed;
        }

        const unknownCommit = typeof err?.hasErrorLabel === "function" &&
          err.hasErrorLabel("UnknownTransactionCommitResult");
        const transientLabel = typeof err?.hasErrorLabel === "function" &&
          err.hasErrorLabel("TransientTransactionError");
        const writeConflict = Number(err?.code) === 112 ||
          err?.codeName === "WriteConflict" ||
          /write conflict during plan execution|writeconflict/i.test(String(err?.message || ""));
        const retryable = !unknownCommit && (transientLabel || writeConflict);

        if (!retryable || attempt === maxAttempts - 1) {
          if (retryable) {
            console.error("closeTrade: conflictos de escritura agotaron los reintentos:", err);
            return { ok: false, error: "write_conflict_retry_exhausted", retryable: true };
          }
          return { ok: false, error: err?.message || "close_failed" };
        }

        if (session.inTransaction()) {
          await session.abortTransaction().catch(() => {});
        }
        await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
      }
    }

    return { ok: false, error: "write_conflict_retry_exhausted", retryable: true };
  } catch (err) {
    console.error("closeTrade error:", err);
    return { ok: false, error: err?.message || "close_failed" };
  } finally {
    await session.endSession();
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

      const updateResult = await Position.updateOne(
        {
          _id: p._id,
          user: p.user,
          status: { $in: ["OPEN", "open", "Open"] },
        },
        {
          $set: {
            currentPrice: live,
            pnl,
            unrealizedPnl: pnl,
            updatedAt: new Date(),
          },
        }
      );

      // Una cotización tardía no debe tocar una posición ya cerrada.
      if ((updateResult.matchedCount ?? updateResult.n ?? 0) > 0) {
        userIds.add(String(p.user));
      }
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
