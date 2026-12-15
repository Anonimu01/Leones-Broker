import express from "express";
import authMiddleware from "../middlewares/auth.middleware.js";

// 🔥 IMPORTA EL BUENO
import { closeTrade } from "../controllers/trade.controller.js";
import Position from "../models/position.model.js";

const router = express.Router();

function getLivePriceFromApp(req, symbol) {
  try {
    const store = req?.app?.locals?.priceHandler?.prices || global.priceHandler?.prices;
    if (!store) return null;
    const clean = String(symbol || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    const entries = store instanceof Map ? Array.from(store.entries()) : Object.entries(store);
    for (const [key, value] of entries) {
      const candidates = [key, value?.symbol, value?.ticker, value?.raw?.symbol]
        .filter(Boolean)
        .map(item => String(item).toUpperCase().replace(/[^A-Z0-9]/g, ""));
      if (!candidates.includes(clean)) continue;
      const price = Number(value?.price ?? value?.last ?? value?.close ?? value?.bid ?? value?.ask ?? value);
      if (Number.isFinite(price) && price > 0) return price;
    }
    return null;
  } catch {
    return null;
  }
}

/*
============================
 GET POSITIONS
============================
*/
router.get("/", authMiddleware, async (req, res) => {
  try {
    const positions = await Position.find({ user: req.user._id });
    res.json({ ok: true, data: positions });
  } catch (err) {
    console.error(err);
    res.status(500).json({ ok: false });
  }
});

/*
============================
 🔥 CLOSE POSITION REAL
============================
*/
router.post("/close", authMiddleware, async (req, res) => {
  try {
    const { positionId, symbol, price } = req.body;

    if (!positionId) {
      return res.status(400).json({
        ok: false,
        error: "positionId requerido"
      });
    }

    // Usar la última cotización del feed del servidor; nunca inventar un precio.
    const closePrice = Number(price) > 0 ? Number(price) : getLivePriceFromApp(req, symbol);

    const result = await closeTrade({
      user: req.user,
      positionId,
      closePrice
    });

    return res.json(result);

  } catch (err) {
    console.error("CLOSE ERROR:", err);
    res.status(500).json({ ok: false });
  }
});

/*
============================
 CLOSE ALL
============================
*/
router.post("/close-all", authMiddleware, async (req, res) => {
  try {
    const positions = await Position.find({
      user: req.user._id,
      status: "OPEN"
    });

    let results = [];

    for (const pos of positions) {
      const price = pos.currentPrice || pos.entryPrice;

      const result = await closeTrade({
        user: req.user,
        positionId: pos._id,
        closePrice: price
      });

      results.push(result);
    }

    res.json({ ok: true, results });

  } catch (err) {
    console.error(err);
    res.status(500).json({ ok: false });
  }
});

export default router;
