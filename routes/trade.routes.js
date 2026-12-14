import express from "express";
import { authMiddleware } from "../middlewares/auth.middleware.js";
import { openTrade, closeTrade } from "../controllers/trade.controller.js";
import Position from "../models/position.model.js";

const router = express.Router();

function normalizeSymbol(symbol = "") {
  return String(symbol)
    .toUpperCase()
    .replace(/BINANCE:|OANDA:|FOREX:|NASDAQ:|INDEX:|C:|FX:|X:|I:/g, "")
    .replace(/[^A-Z0-9]/g, "");
}

function getLivePriceSafe(symbol, positionSide = null) {
  try {
    const store = global.priceHandler?.prices;
    if (!store) return null;
    const target = normalizeSymbol(symbol);
    const entries = store instanceof Map ? Array.from(store.entries()) : Object.entries(store);

    for (const [key, val] of entries) {
      const candidates = [
        normalizeSymbol(key),
        normalizeSymbol(val?.symbol),
        normalizeSymbol(val?.ticker),
        normalizeSymbol(val?.raw?.symbol),
      ].filter(Boolean);
      if (!candidates.some((candidate) => candidate === target)) continue;

      const side = String(positionSide || "").toUpperCase();
      const executable = side === "BUY"
        ? (val?.ask ?? val?.raw?.ask ?? val?.raw?.ap)
        : side === "SELL"
          ? (val?.bid ?? val?.raw?.bid ?? val?.raw?.bp)
          : null;
      const price = Number(executable) || Number(val?.price) || Number(val?.last) || Number(val?.close);
      if (Number.isFinite(price) && price > 0) return price;
    }
    return null;
  } catch (err) {
    console.error("PRICE FETCH ERROR:", err);
    return null;
  }
}

function getUserId(user) {
  return user?._id || user?.id || user?.userId || null;
}

router.post("/open", authMiddleware, async (req, res) => {
  try {
    const user = req.user;
    const body = req.body || {};
    const symbol = body.symbol;
    // Aceptar los nombres enviados por las distintas interfaces del broker.
    const qty = Number(body.quantity ?? body.qty ?? body.positionSize ?? body.amount);
    const side = body.side;

    const normalizedSide = String(side || "").trim().toUpperCase();
    if (!symbol || !Number.isFinite(qty) || qty <= 0 || !["BUY", "SELL"].includes(normalizedSide)) {
      return res.status(400).json({ ok: false, error: "datos_invalidos" });
    }

    // El precio de ejecución se obtiene del servidor, nunca de un precio enviado por el navegador.
    const price = getLivePriceSafe(symbol, normalizedSide);
    if (!Number.isFinite(price) || price <= 0) {
      return res.status(409).json({ ok: false, error: "live_quote_unavailable", message: "No hay una cotización válida para este símbolo; no se abrió ninguna operación." });
    }

    const result = await openTrade({
      user,
      order: { symbol: normalizeSymbol(symbol), side: normalizedSide, type: "MARKET", quantity: qty, price },
    });
    return res.json(result);
  } catch (err) {
    console.error("OPEN ERROR:", err);
    return res.status(500).json({ ok: false, error: err?.message || "open_failed" });
  }
});

router.post("/close", authMiddleware, async (req, res) => {
  try {
    const user = req.user;
    const userId = getUserId(user);
    const body = req.body || {};
    const positionId = body.positionId || body.id || body.tradeId;

    if (!userId) return res.status(401).json({ ok: false, error: "unauthorized" });
    if (!positionId) return res.status(400).json({ ok: false, error: "positionId requerido" });

    let position;
    try {
      position = await Position.findById(positionId);
    } catch (lookupError) {
      if (lookupError?.name === "CastError") {
        return res.status(404).json({ ok: false, error: "position_not_found" });
      }
      throw lookupError;
    }

    const ownerId = position?.user?._id || position?.user;
    if (!position || String(ownerId) !== String(userId)) {
      return res.status(404).json({ ok: false, error: "position_not_found" });
    }

    const suppliedPrice = Number(body.price ?? body.currentPrice);
    const price = Number.isFinite(suppliedPrice) && suppliedPrice > 0
      ? suppliedPrice
      : (getLivePriceSafe(position.symbol || body.symbol, position.side) || Number(position.currentPrice));
    if (!Number.isFinite(price) || price <= 0) {
      return res.status(409).json({
        ok: false,
        error: "live_quote_unavailable",
        message: "No hay una cotización válida del mercado para cerrar esta posición."
      });
    }

    const result = await closeTrade({ user, positionId: position._id, closePrice: price });
    if (!result?.ok) {
      const status = result?.error === "position_not_found" ? 404 : 409;
      return res.status(status).json({ ok: false, error: result?.error || "close_failed" });
    }
    return res.json(result);
  } catch (err) {
    console.error("CLOSE ERROR:", err);
    return res.status(500).json({ ok: false, error: err?.message || "close_failed" });
  }
});

export default router;
