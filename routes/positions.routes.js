import express from "express";
import authMiddleware from "../middlewares/auth.middleware.js";
import { closeTrade } from "../controllers/trade.controller.js";
import Position from "../models/position.model.js";

const router = express.Router();

function normalizeQuoteSymbol(value = "") {
  return String(value)
    .trim()
    .toUpperCase()
    .replace(/^(OANDA:|TVC:|BINANCE:|FOREX:|NASDAQ:|INDEX:|C:|FX:|X:|I:)/, "")
    .replace(/[^A-Z0-9]/g, "");
}

function getExecutableCloseQuote(symbol, side) {
  const handler = global.priceHandler;
  const direct = handler?.getPrice?.(symbol);
  const directPrice = Number(direct?.price ?? direct);
  if (Number.isFinite(directPrice) && directPrice > 0) return directPrice;

  const centralPrice = Number(global.getCurrentPriceForSymbol?.(symbol));
  if (Number.isFinite(centralPrice) && centralPrice > 0) return centralPrice;

  const store = handler?.prices;
  if (!store) return null;
  const target = normalizeQuoteSymbol(symbol);
  const entries = store instanceof Map ? Array.from(store.entries()) : Object.entries(store);
  for (const [key, quote] of entries) {
    const candidates = [key, quote?.symbol, quote?.ticker, quote?.raw?.symbol]
      .filter(Boolean).map(normalizeQuoteSymbol);
    if (!candidates.some((candidate) => candidate === target)) continue;
    const executable = String(side || "").toUpperCase() === "BUY"
      ? (quote?.bid ?? quote?.raw?.bid ?? quote?.raw?.bp)
      : (quote?.ask ?? quote?.raw?.ask ?? quote?.raw?.ap);
    const price = Number(executable) || Number(quote?.price) || Number(quote?.last) || Number(quote?.close);
    if (Number.isFinite(price) && price > 0) return price;
  }
  return null;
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

  return changedFromEntry || refreshedAfterOpen ? price : null;
}

router.get("/", authMiddleware, async (req, res) => {
  try {
    const userId = getUserId(req.user);
    if (!userId) return res.status(401).json({ ok: false, error: "unauthorized" });
    const positions = await Position.find({ user: userId });
    return res.json({ ok: true, data: positions });
  } catch (err) {
    console.error("GET POSITIONS ERROR:", err);
    return res.status(500).json({ ok: false, error: "positions_fetch_failed" });
  }
});

router.post("/close", authMiddleware, async (req, res) => {
  try {
    const user = req.user;
    const userId = getUserId(user);
    const body = req.body || {};
    const positionId = body.positionId || body.id || body.tradeId;
    const symbol = body.symbol;
    const price = body.price;

    if (!userId) return res.status(401).json({ ok: false, error: "unauthorized" });
    if (!positionId || typeof positionId !== "string" && typeof positionId !== "object") {
      return res.status(400).json({ ok: false, error: "positionId requerido" });
    }

    // Buscar primero por ID; la propiedad se valida por separado para admitir
    // sesiones donde el middleware expone id en vez de _id.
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
    if (String(position.status || "").toUpperCase() !== "OPEN") {
      return res.status(409).json({ ok: false, error: "position_not_open" });
    }

    // Priorizar siempre el precio del proveedor del servidor. El precio enviado
    // por el navegador solo sirve como respaldo cuando el servidor no tiene esa
    // cotización cargada (por ejemplo, símbolos que no están suscritos en Polygon).
    const serverQuote = getExecutableCloseQuote(position.symbol || symbol, position.side);
    const suppliedPrice = body.priceSource === "last-known" ? null : Number(price);
    const storedPrice = getFreshStoredPrice(position);
    const closePrice = serverQuote ||
      (Number.isFinite(suppliedPrice) && suppliedPrice > 0 ? suppliedPrice : null) ||
      storedPrice;

    const priceSource = serverQuote ? "server-live" :
      (Number.isFinite(suppliedPrice) && suppliedPrice > 0 ? "client-live-fallback" : "position-last");

    if (!Number.isFinite(closePrice) || closePrice <= 0) {
      return res.status(409).json({
        ok: false,
        error: "live_quote_unavailable",
        message: "No hay una cotización válida del mercado para cerrar esta posición."
      });
    }

    const result = await closeTrade({ user: { _id: userId }, positionId: position._id, closePrice });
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
    return res.json({ ...result, priceSource });
  } catch (err) {
    console.error("CLOSE POSITION ERROR:", err);
    return res.status(500).json({ ok: false, error: err?.message || "close_failed" });
  }
});

router.post("/close-all", authMiddleware, async (req, res) => {
  try {
    const userId = getUserId(req.user);
    if (!userId) return res.status(401).json({ ok: false, error: "unauthorized" });
    const positions = await Position.find({ user: userId, status: "OPEN" });
    const results = [];

    for (const pos of positions) {
      const price = getExecutableCloseQuote(pos.symbol, pos.side) || getFreshStoredPrice(pos);
      if (!price) {
        results.push({ ok: false, positionId: String(pos._id), error: "live_quote_unavailable" });
        continue;
      }
      results.push(await closeTrade({ user: { _id: userId }, positionId: pos._id, closePrice: price }));
    }

    return res.json({ ok: results.every((item) => item?.ok), results });
  } catch (err) {
    console.error("CLOSE ALL ERROR:", err);
    return res.status(500).json({ ok: false, error: err?.message || "close_all_failed" });
  }
});

export default router;
