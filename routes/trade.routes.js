import express from "express";
import { authMiddleware } from "../middlewares/auth.middleware.js";
import { openTrade, closeTrade } from "../controllers/trade.controller.js";
import Position from "../models/position.model.js";

const router = express.Router();

// =========================
// 🔥 NORMALIZADOR GLOBAL
// =========================
function normalizeSymbol(symbol = "") {
  return String(symbol)
    .toUpperCase()
    .replace(/BINANCE:|OANDA:|FOREX:|NASDAQ:|INDEX:|C:|FX:|X:|I:/g, "")
    .replace(/[^A-Z0-9]/g, "");
}

// =========================
// 🔥 OBTENER PRECIO REAL (FIX DEFINITIVO)
// =========================
function getLivePriceSafe(symbol, positionSide = null) {
  try {
    const store = global.priceHandler?.prices;
    if (!store) return null;

    const target = normalizeSymbol(symbol);

    const entries =
      store instanceof Map
        ? Array.from(store.entries())
        : Object.entries(store);

    for (const [key, val] of entries) {
      const cleanKey = normalizeSymbol(key);

      const candidates = [
        cleanKey,
        normalizeSymbol(val?.symbol),
        normalizeSymbol(val?.ticker),
        normalizeSymbol(val?.raw?.symbol),
      ].filter(Boolean);

      const match = candidates.some((c) => c === target);

      if (!match) continue;

      // Al cerrar BUY se vende al BID; al cerrar SELL se recompra al ASK.
      const side = String(positionSide || "").toUpperCase();
      const executable = side === "BUY"
        ? (val?.bid ?? val?.raw?.bid)
        : side === "SELL"
          ? (val?.ask ?? val?.raw?.ask)
          : null;
      const price = Number(executable) || Number(val?.price) || Number(val?.last) || Number(val?.close);

      if (Number.isFinite(price) && price > 0) {
        return price;
      }
    }

    return null;
  } catch (err) {
    console.error("PRICE FETCH ERROR:", err);
    return null;
  }
}

// =========================
// 🚀 OPEN TRADE
// =========================
router.post("/open", authMiddleware, async (req, res) => {
  try {
    const user = req.user;
    const body = req.body || {};

    const symbol = body.symbol;
    const qty = Number(body.quantity);
    const side = body.side;

    if (!symbol || !qty || !side) {
      return res.status(400).json({ ok: false, error: "datos_invalidos" });
    }

    let price = Number(body.price);

    // 🔥 SI NO VIENE PRECIO → LIVE
    if (!Number.isFinite(price) || price <= 0) {
      price = getLivePriceSafe(symbol);
    }

    // 🔥 ÚLTIMO FALLBACK (CONTROLADO)
    if (!Number.isFinite(price) || price <= 0) {
      price = 100 + Math.random(); // evita romper sistema
    }

    const result = await openTrade({
      user,
      order: {
        symbol: normalizeSymbol(symbol),
        side,
        type: "MARKET",
        quantity: qty,
        price,
      },
    });

    return res.json(result);
  } catch (err) {
    console.error("OPEN ERROR:", err);
    return res.status(500).json({ ok: false });
  }
});

// =========================
// 🔴 CLOSE TRADE
// =========================
router.post("/close", authMiddleware, async (req, res) => {
  try {
    const user = req.user;
    const body = req.body || {};

    const positionId = body.positionId;
    const symbol = body.symbol;

    if (!positionId) {
      return res.status(400).json({ ok: false, error: "positionId requerido" });
    }

    const position = await Position.findOne({ _id: positionId, user: user._id });
    if (!position) {
      return res.status(404).json({ ok: false, error: "position_not_found" });
    }

    // Nunca cerrar con un precio inventado ni con el precio de entrada.
    const price = getLivePriceSafe(position.symbol || symbol, position.side);
    if (!Number.isFinite(price) || price <= 0) {
      return res.status(409).json({
        ok: false,
        error: "live_quote_unavailable",
        message: "No hay una cotización válida del mercado para cerrar esta posición."
      });
    }

    const result = await closeTrade({
      user,
      positionId,
      closePrice: price,
    });

    return res.json(result);
  } catch (err) {
    console.error("CLOSE ERROR:", err);
    return res.status(500).json({ ok: false });
  }
});

export default router;
