import express from "express";
import authMiddleware from "../middlewares/auth.middleware.js";

// 🔥 IMPORTA EL BUENO
import { closeTrade } from "../controllers/trade.controller.js";
import Position from "../models/position.model.js";

const router = express.Router();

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

    const position = await Position.findOne({ _id: positionId, user: req.user._id });
    if (!position) {
      return res.status(404).json({ ok: false, error: "position_not_found" });
    }

    // Este endpoint no debe inventar precios para liquidar operaciones.
    const closePrice = Number(price);
    if (!Number.isFinite(closePrice) || closePrice <= 0) {
      return res.status(409).json({
        ok: false,
        error: "live_quote_unavailable",
        message: "No hay una cotización válida del mercado para cerrar esta posición."
      });
    }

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
