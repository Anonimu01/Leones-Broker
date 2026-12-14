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
  try {
    const handler = global.priceHandler;
    const executable = Number(global.getExecutablePriceForSymbol?.(symbol, positionSide, action));
    if (Number.isFinite(executable) && executable > 0) return executable;

    const direct = handler?.getPrice?.(symbol);
    const bid = Number(direct?.bid ?? direct?.raw?.b ?? direct?.raw?.bp);
    const ask = Number(direct?.ask ?? direct?.raw?.a ?? direct?.raw?.ap);
    const sideName = String(positionSide || "").toUpperCase();
    const sidePrice = sideName === "BUY"
      ? (action === "close" ? bid : ask)
      : sideName === "SELL"
        ? (action === "close" ? ask : bid)
        : null;
    if (Number.isFinite(sidePrice) && sidePrice > 0) return sidePrice;

    const directPrice = Number(direct?.price ?? direct);
    if (Number.isFinite(directPrice) && directPrice > 0) return directPrice;

    const centralPrice = Number(global.getCurrentPriceForSymbol?.(symbol));
    if (Number.isFinite(centralPrice) && centralPrice > 0) return centralPrice;

    const store = handler?.prices;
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
        ? (val?.bid ?? val?.raw?.bid ?? val?.raw?.bp)
        : side === "SELL"
          ? (val?.ask ?? val?.raw?.ask ?? val?.raw?.ap)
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

    const result = await openTrade({
      user,
      order: { symbol: normalizeSymbol(symbol), side, type: "MARKET", quantity: qty, price },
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

    // El precio del servidor es prioritario; el del navegador solo respalda
    // símbolos sin cotización cargada en el proveedor del servidor.
    const serverQuote = getLivePriceSafe(position.symbol || body.symbol, position.side, "close") ||
      await global.resolveLivePrice?.(position.symbol || body.symbol, {}, position.side, "close");
    const suppliedPrice = body.priceSource === "last-known" ? null : Number(body.price ?? body.currentPrice);
    const storedPrice = getFreshStoredPrice(position);
    const price = Number(serverQuote) > 0 ? Number(serverQuote) :
      (Number.isFinite(suppliedPrice) && suppliedPrice > 0 ? suppliedPrice : null) ||
      storedPrice;
    if (!Number.isFinite(price) || price <= 0) {
      return res.status(409).json({
        ok: false,
        error: "live_quote_unavailable",
        message: "No hay una cotización válida del mercado para cerrar esta posición."
      });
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
