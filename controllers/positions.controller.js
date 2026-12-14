import mongoose from "mongoose";
import Position from "../models/position.model.js";
import Wallet from "../models/wallet.model.js";
import User from "../models/user.model.js";

const money = (value) => Math.round((Number(value) || 0) * 100) / 100;
const directionSign = (side) => (
  side === "SHORT" || side === "SELL" ? -1 : 1
);

/**
 * GET /positions
 */
export const getPositions = async (req, res) => {
  try {
    const userId = req.user?.id || req.user?._id;
    if (!userId) {
      return res.status(401).json({ ok: false, msg: "Usuario no autenticado" });
    }

    const positions = await Position.find({
      user: userId,
      status: "OPEN"
    }).lean();

    return res.json({ ok: true, data: positions });
  } catch (err) {
    console.error("getPositions error:", err);
    return res.status(500).json({
      ok: false,
      msg: "Error obteniendo posiciones"
    });
  }
};

/**
 * POST /positions/close
 * Devuelve el margen reservado y aplica el P/L realizado exactamente una vez.
 */
export const closePosition = async (req, res) => {
  const userId = req.user?.id || req.user?._id;
  const { id, currentPrice } = req.body;

  if (!userId) {
    return res.status(401).json({ ok: false, msg: "Usuario no autenticado" });
  }
  if (!id) {
    return res.status(400).json({ ok: false, msg: "Id requerido" });
  }

  const session = await mongoose.startSession();
  let result;

  try {
    await session.withTransaction(async () => {
      const pos = await Position.findOne({
        _id: id,
        user: userId,
        status: "OPEN"
      }).session(session);

      if (!pos) {
        const error = new Error("Posición no encontrada o ya cerrada");
        error.statusCode = 404;
        throw error;
      }

      const priceNow = Number(currentPrice ?? pos.currentPrice ?? pos.entryPrice ?? 0);
      const entry = Number(pos.entryPrice || 0);
      const qty = Number(pos.qty ?? pos.quantity ?? 0);
      if (!Number.isFinite(priceNow) || !Number.isFinite(entry) || !Number.isFinite(qty) || qty < 0) {
        const error = new Error("Datos de precio o cantidad inválidos");
        error.statusCode = 400;
        throw error;
      }

      const realized = money((priceNow - entry) * qty * directionSign(pos.side));
      const reserved = money(pos.marginReserved || 0);
      const wallet = await Wallet.findOne({ user: userId }).session(session);

      if (!wallet) {
        const error = new Error("No se encontró la billetera del usuario");
        error.statusCode = 404;
        throw error;
      }

      // El efectivo ya tenía descontado el margen al abrir:
      // al cerrar se devuelve el margen y se suma (o resta) el P/L realizado.
      wallet.balanceOwn = money(Number(wallet.balanceOwn || 0) + reserved + realized);
      wallet.marginUsed = Math.max(0, money(Number(wallet.marginUsed || 0) - reserved));

      pos.status = "CLOSED";
      pos.realizedPnl = realized;
      pos.pnl = realized;
      pos.unrealizedPnl = 0;
      pos.currentPrice = priceNow;
      pos.closePrice = priceNow;
      pos.marginReserved = 0;
      pos.closedAt = new Date();
      await pos.save({ session });

      // Recalcular el P/L flotante de las posiciones que siguen abiertas.
      const remaining = await Position.find({
        user: userId,
        status: "OPEN"
      }).session(session).lean();
      const floatingPnl = money(remaining.reduce((sum, item) => {
        const mark = Number(item.currentPrice ?? item.entryPrice ?? 0);
        const open = Number(item.entryPrice || 0);
        const amount = Number(item.qty ?? item.quantity ?? 0);
        return sum + (mark - open) * amount * directionSign(item.side);
      }, 0));

      wallet.pnl = floatingPnl;
      wallet.equityReported = money(
        wallet.balanceOwn + Number(wallet.marginUsed || 0) +
        Number(wallet.credit || 0) + floatingPnl
      );
      await wallet.save({ session });

      await User.updateOne(
        { _id: userId },
        { $set: { balance: wallet.balanceOwn } },
        { session }
      );

      result = {
        realizedPnl: realized,
        releasedMargin: reserved,
        newBalance: wallet.balanceOwn,
        floatingPnl,
        equity: wallet.equityReported
      };
    });

    return res.json({
      ok: true,
      msg: "Posición cerrada y saldo actualizado",
      data: result
    });
  } catch (err) {
    console.error("closePosition error:", err);
    return res.status(err.statusCode || 500).json({
      ok: false,
      msg: err.message || "Error cerrando posición"
    });
  } finally {
    await session.endSession();
  }
};

/**
 * POST /positions/close-all
 * Cierra todas las posiciones y consolida cada resultado una sola vez.
 */
export const closeAllPositions = async (req, res) => {
  const userId = req.user?.id || req.user?._id;
  if (!userId) {
    return res.status(401).json({ ok: false, msg: "Usuario no autenticado" });
  }

  const session = await mongoose.startSession();
  let result;

  try {
    await session.withTransaction(async () => {
      const openPositions = await Position.find({
        user: userId,
        status: "OPEN"
      }).session(session);

      if (!openPositions.length) {
        result = { closed: 0, totalRealized: 0, newBalance: null };
        return;
      }

      const wallet = await Wallet.findOne({ user: userId }).session(session);
      if (!wallet) {
        const error = new Error("No se encontró la billetera del usuario");
        error.statusCode = 404;
        throw error;
      }

      let totalRealized = 0;
      let totalReleasedMargin = 0;

      for (const pos of openPositions) {
        const priceNow = Number(pos.currentPrice ?? pos.entryPrice ?? 0);
        const entry = Number(pos.entryPrice || 0);
        const qty = Number(pos.qty ?? pos.quantity ?? 0);
        if (!Number.isFinite(priceNow) || !Number.isFinite(entry) || !Number.isFinite(qty) || qty < 0) {
          throw new Error(`Datos inválidos en la posición ${pos._id}`);
        }

        const realized = money((priceNow - entry) * qty * directionSign(pos.side));
        const reserved = money(pos.marginReserved || 0);
        totalRealized = money(totalRealized + realized);
        totalReleasedMargin = money(totalReleasedMargin + reserved);

        pos.status = "CLOSED";
        pos.realizedPnl = realized;
        pos.pnl = realized;
        pos.unrealizedPnl = 0;
        pos.closePrice = priceNow;
        pos.currentPrice = priceNow;
        pos.marginReserved = 0;
        pos.closedAt = new Date();
        await pos.save({ session });
      }

      wallet.balanceOwn = money(
        Number(wallet.balanceOwn || 0) + totalReleasedMargin + totalRealized
      );
      wallet.marginUsed = Math.max(
        0,
        money(Number(wallet.marginUsed || 0) - totalReleasedMargin)
      );
      wallet.pnl = 0;
      wallet.equityReported = money(
        wallet.balanceOwn + Number(wallet.marginUsed || 0) + Number(wallet.credit || 0)
      );
      await wallet.save({ session });

      await User.updateOne(
        { _id: userId },
        { $set: { balance: wallet.balanceOwn } },
        { session }
      );

      result = {
        closed: openPositions.length,
        totalRealized,
        releasedMargin: totalReleasedMargin,
        newBalance: wallet.balanceOwn,
        floatingPnl: 0,
        equity: wallet.equityReported
      };
    });

    return res.json({
      ok: true,
      msg: "Posiciones cerradas y saldo actualizado",
      data: result
    });
  } catch (err) {
    console.error("closeAllPositions error:", err);
    return res.status(err.statusCode || 500).json({
      ok: false,
      msg: err.message || "Error cerrando posiciones"
    });
  } finally {
    await session.endSession();
  }
};
