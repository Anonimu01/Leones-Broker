import Position from "../models/position.model.js";
import { closeTrade as settleTrade } from "./trade.controller.js";

function getUserId(user) {
  return user?._id || user?.id || user?.userId || null;
}

/**
 * GET /positions
 */
export const getPositions = async (req, res) => {
  try {
    const userId = getUserId(req.user);
    if (!userId) return res.status(401).json({ ok: false, msg: "Usuario no autenticado" });

    const positions = await Position.find({
      user: userId,
      status: { $in: ["OPEN", "open", "Open"] }
    }).sort({ createdAt: -1 }).lean();

    return res.json({ ok: true, data: positions, positions });
  } catch (err) {
    console.error("getPositions error:", err);
    return res.status(500).json({ ok: false, msg: "Error obteniendo posiciones" });
  }
};

/**
 * POST /positions/close
 * Reutiliza el mismo cierre transaccional del flujo principal:
 * devuelve margen reservado + P/L realizado y actualiza Wallet y User.
 */
export const closePosition = async (req, res) => {
  try {
    const userId = getUserId(req.user);
    const positionId = req.body?.id || req.body?.positionId || req.body?.tradeId;
    if (!userId) return res.status(401).json({ ok: false, msg: "Usuario no autenticado" });
    if (!positionId) return res.status(400).json({ ok: false, msg: "Id requerido" });

    const position = await Position.findOne({
      _id: positionId,
      user: userId,
      status: { $in: ["OPEN", "open", "Open"] }
    }).lean();

    if (!position) return res.status(404).json({ ok: false, msg: "Posición no encontrada" });

    const closePrice = Number(
      req.body?.currentPrice ??
      req.body?.closePrice ??
      position.currentPrice ??
      position.entryPrice
    );
    if (!Number.isFinite(closePrice) || closePrice <= 0) {
      return res.status(409).json({ ok: false, error: "live_quote_unavailable" });
    }

    const result = await settleTrade({
      user: { _id: userId },
      positionId: position._id,
      closePrice
    });
    if (!result?.ok) {
      const status = result.error === "position_not_found" ? 404 : result.retryable ? 503 : 409;
      return res.status(status).json({ ok: false, error: result.error, retryable: Boolean(result.retryable) });
    }

    return res.json({
      ...result,
      msg: "Posición cerrada",
      data: {
        realizedPnl: result.realizedPnl,
        marginReleased: result.marginReleased,
        newBalance: result.balanceAfter,
        account: result.account
      }
    });
  } catch (err) {
    console.error("closePosition error:", err);
    return res.status(500).json({ ok: false, msg: "Error cerrando posición", error: err?.message });
  }
};

/**
 * POST /positions/close-all
 * Cada posición se liquida a través del mismo cierre transaccional e idempotente.
 */
export const closeAllPositions = async (req, res) => {
  try {
    const userId = getUserId(req.user);
    if (!userId) return res.status(401).json({ ok: false, msg: "Usuario no autenticado" });

    const openPositions = await Position.find({
      user: userId,
      status: { $in: ["OPEN", "open", "Open"] }
    }).sort({ createdAt: 1 }).lean();

    if (!openPositions.length) {
      return res.json({ ok: true, msg: "No hay posiciones abiertas", data: { closed: 0 } });
    }

    const results = [];
    for (const position of openPositions) {
      const closePrice = Number(position.currentPrice ?? position.entryPrice ?? 0);
      if (!Number.isFinite(closePrice) || closePrice <= 0) {
        results.push({ ok: false, positionId: String(position._id), error: "live_quote_unavailable" });
        continue;
      }

      const result = await settleTrade({
        user: { _id: userId },
        positionId: position._id,
        closePrice
      });
      results.push({ ...result, positionId: String(position._id) });
    }

    const lastSuccess = [...results].reverse().find((item) => item?.ok);
    const totalRealized = Math.round(
      results.reduce((sum, item) => sum + (item?.ok ? Number(item.realizedPnl || 0) : 0), 0) * 100
    ) / 100;

    return res.json({
      ok: results.every((item) => item?.ok),
      msg: "Cierre de operaciones completado",
      data: {
        closed: results.filter((item) => item?.ok).length,
        totalRealized,
        newBalance: lastSuccess?.balanceAfter ?? null,
        account: lastSuccess?.account ?? null,
        results
      }
    });
  } catch (err) {
    console.error("closeAllPositions error:", err);
    return res.status(500).json({ ok: false, msg: "Error cerrando posiciones", error: err?.message });
  }
};
