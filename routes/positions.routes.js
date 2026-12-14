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
  // Este resolver solo devuelve precios con timestamp reciente y lado BID/ASK correcto.
  const executable = Number(global.getExecutablePriceForSymbol?.(symbol, side, "close"));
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

  const updatedAge = Date.now() - updatedAt;
  const quoteIsRecent = Number.isFinite(updatedAge) && updatedAge >= 0 && updatedAge <= 120000;
  return (changedFromEntry || refreshedAfterOpen) && quoteIsRecent ? price : null;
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

    // Priorizar siempre el precio del proveedor del servidor. El precio enviado
    // por el navegador solo sirve como respaldo cuando el servidor no tiene esa
    // cotización cargada (por ejemplo, símbolos que no están suscritos en Polygon).
    const positionSymbol = position.symbol || symbol;
    const serverQuote = getExecutableCloseQuote(positionSymbol, position.side) ||
      await global.resolveLivePrice?.(positionSymbol, {}, position.side, "close");
    const suppliedPrice = Number(price);
    const suppliedTimestamp = Number(body.priceTimestamp);
    const suppliedAge = Date.now() - suppliedTimestamp;
    const suppliedQuoteIsFresh = body.priceSource === "live" &&
      Number.isFinite(suppliedPrice) && suppliedPrice > 0 &&
      Number.isFinite(suppliedTimestamp) && suppliedAge >= 0 && suppliedAge <= 120000;
    const storedPrice = getFreshStoredPrice(position);
    const closePrice = Number(serverQuote) > 0 ? Number(serverQuote) :
      (suppliedQuoteIsFresh ? suppliedPrice : null) ||
      storedPrice;

    const priceSource = Number(serverQuote) > 0 ? "server-live" :
      (suppliedQuoteIsFresh ? "client-live-fallback" : "position-last");

    if (!Number.isFinite(closePrice) || closePrice <= 0) {
      return res.status(409).json({
        ok: false,
        error: "live_quote_unavailable",
        message: "No hay un precio disponible para cerrar esta operación. Actualiza el mercado e inténtalo otra vez."
      });
    }

    // Corregir entradas Forex dañadas por el antiguo precio aleatorio.
    // Se mantiene el margen reservado y el notional original; no se inventa una pérdida.
    if (typeof global.repairSimulatedForexPosition === "function") {
      const repairedPosition = await global.repairSimulatedForexPosition(position, closePrice);
      if (repairedPosition) position = repairedPosition;
    }

    const entryPrice = Number(position.entryPrice || 0);
    const cleanMarketSymbol = normalizeQuoteSymbol(positionSymbol);
    const looksLikeForex = /^[A-Z]{6}$/.test(cleanMarketSymbol) &&
      !/^(BTC|ETH|SOL|BNB|ADA|XRP|DOGE|LTC|BCH|AVAX|DOT|LINK)/.test(cleanMarketSymbol);
    if (looksLikeForex && entryPrice > 0 && closePrice > 0) {
      const ratio = Math.max(entryPrice, closePrice) / Math.min(entryPrice, closePrice);
      if (ratio > 20) {
        return res.status(409).json({
          ok: false,
          error: "position_price_mismatch",
          message: "El precio de entrada guardado no coincide con el precio Forex real. Se bloqueó el cierre para evitar registrar una pérdida falsa. Esta posición necesita revisión antes de liquidarse.",
          entryPrice,
          marketPrice: closePrice,
        });
      }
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
      const price = getExecutableCloseQuote(pos.symbol, pos.side) ||
        await global.resolveLivePrice?.(pos.symbol, {}, pos.side, "close") ||
        getFreshStoredPrice(pos);
      if (price && typeof global.repairSimulatedForexPosition === "function") {
        const repaired = await global.repairSimulatedForexPosition(pos, price);
        if (repaired) Object.assign(pos, repaired);
      }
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
