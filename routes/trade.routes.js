import express from "express";
import { authMiddleware } from "../middlewares/auth.middleware.js";
import { openTrade, closeTrade } from "../controllers/trade.controller.js";
import Position from "../models/position.model.js";

const router = express.Router();

function normalizeSymbol(symbol = "") {
  return String(symbol)
    .trim()
    .toUpperCase()
    .replace(/^(BINANCE:|OANDA:|FOREX:|NASDAQ:|INDEX:|C:|FX:|X:|I:|TVC:)/, "")
    .replace(/[^A-Z0-9]/g, "");
}

function getLivePriceSafe(symbol, positionSide = null, action = "mark") {
  const executable = Number(global.getExecutablePriceForSymbol?.(symbol, positionSide, action));
  return Number.isFinite(executable) && executable > 0 ? executable : null;
}

function getUserId(user) {
  return user?._id || user?.id || user?.userId || null;
}

function getFreshStoredPrice(position = {}) {
  const price = Number(position.currentPrice);
  const entry = Number(position.entryPrice);
  if (!Number.isFinite(price) || price <= 0) return null;

  const createdAt = new Date(position.createdAt || 0).getTime();
  const updatedAt = new Date(position.updatedAt || 0).getTime();
  const changedFromEntry = Number.isFinite(entry) && entry > 0 && Math.abs(price - entry) > 1e-10;
  const refreshedAfterOpen = Number.isFinite(createdAt) && Number.isFinite(updatedAt) &&
    createdAt > 0 && updatedAt > createdAt + 250;
  const quoteAge = Date.now() - updatedAt;
  const quoteIsRecent = Number.isFinite(quoteAge) && quoteAge >= 0 && quoteAge <= 120000;

  return (changedFromEntry || refreshedAfterOpen) && quoteIsRecent ? price : null;
}

router.post("/open", authMiddleware, async (req, res) => {
  try {
    const user = req.user;
    const body = req.body || {};
    const symbol = body.symbol;
    // Aceptar los nombres enviados por las distintas interfaces del broker.
    const qty = Number(body.quantity ?? body.qty ?? body.positionSize ?? body.amount);
    const side = body.side ?? body.direction;

    if (!symbol || !qty || !side) {
      return res.status(400).json({ ok: false, error: "datos_invalidos" });
    }

    let price = await global.resolveLivePrice?.(symbol, {}, side, "open");
    if (!Number.isFinite(Number(price)) || Number(price) <= 0) price = getLivePriceSafe(symbol, side, "open");
    if (!Number.isFinite(Number(price)) || Number(price) <= 0) {
      return res.status(409).json({
        ok: false,
        error: "live_quote_unavailable",
        message: "No hay una cotización válida para abrir esta operación.",
      });
    }

    const requestedNotional = Number(body.notional ?? body.amount ?? body.positionSize);
    const executionQty = Number.isFinite(requestedNotional) && requestedNotional > 0
      ? Number((requestedNotional / price).toFixed(8))
      : qty;
    if (!Number.isFinite(executionQty) || executionQty <= 0) {
      return res.status(400).json({ ok: false, error: "invalid_quantity" });
    }

    const result = await openTrade({
      user,
      order: { symbol: normalizeSymbol(symbol), side, type: "MARKET", quantity: executionQty, price },
    });
    if (!result?.ok) {
      const status = result?.error === "insufficient_balance" ? 400 : 409;
      return res.status(status).json(result);
    }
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

    const positionStatus = String(position.status || "").toUpperCase();
    if (positionStatus === "CLOSED") {
      const previousClosePrice = Number(position.closePrice ?? position.currentPrice ?? position.entryPrice);
      const alreadyClosed = await closeTrade({
        user: { _id: userId },
        positionId: position._id,
        closePrice: previousClosePrice,
      });
      if (alreadyClosed?.ok) return res.json(alreadyClosed);
      return res.status(409).json({ ok: false, error: alreadyClosed?.error || "position_not_open" });
    }
    if (positionStatus !== "OPEN") {
      return res.status(409).json({ ok: false, error: "position_not_open" });
    }

    // Ambos endpoints cierran con el precio ejecutable del mismo motor del servidor.
    const serverQuote = getLivePriceSafe(position.symbol || body.symbol, position.side, "close") ||
      await global.resolveLivePrice?.(position.symbol || body.symbol, {}, position.side, "close");
    const suppliedPrice = Number(body.price ?? body.currentPrice);
    const suppliedTimestamp = Number(body.priceTimestamp);
    const suppliedAge = Date.now() - suppliedTimestamp;
    const suppliedQuoteIsFresh = body.priceSource === "live" &&
      Number.isFinite(suppliedPrice) && suppliedPrice > 0 &&
      Number.isFinite(suppliedTimestamp) && suppliedAge >= 0 && suppliedAge <= 120000;
    const storedPrice = getFreshStoredPrice(position);
    const price = Number(serverQuote) > 0 ? Number(serverQuote) :
      (suppliedQuoteIsFresh ? suppliedPrice : null) ||
      storedPrice;
    if (!Number.isFinite(price) || price <= 0) {
      return res.status(409).json({
        ok: false,
        error: "live_quote_unavailable",
        message: "No hay una cotización válida del mercado para cerrar esta posición."
      });
    }

    if (typeof global.repairSimulatedForexPosition === "function") {
      const repaired = await global.repairSimulatedForexPosition(position, price);
      if (repaired) Object.assign(position, repaired);
    }

    const result = await closeTrade({ user: { _id: userId }, positionId: position._id, closePrice: price });
    if (!result?.ok) {
      const status = result?.error === "position_not_found"
        ? 404
        : result?.retryable
          ? 503
          : 409;
      if (result?.retryable) res.set("Retry-After", "1");
      return res.status(status).json({
        ok: false,
        error: result?.error || "close_failed",
        retryable: Boolean(result?.retryable),
      });
    }
    return res.json(result);
  } catch (err) {
    console.error("CLOSE ERROR:", err);
    return res.status(500).json({ ok: false, error: err?.message || "close_failed" });
  }
});

export default router;
