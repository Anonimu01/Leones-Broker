import Wallet from "../models/wallet.model.js";
import User from "../models/user.model.js";
import Position from "../models/position.model.js";
import { summarizeClosedPositions } from "../utils/pnl-summary.js";

/**
 * Helper: calcula pnl flotante sumando posiciones abiertas (usa currentPrice si existe)
 */
const computeUnrealizedFromPositions = (positions = []) => {
  let unreal = 0;
  for (const p of positions) {
    const priceNow = Number(p.currentPrice ?? p.entryPrice ?? 0);
    const entry = Number(p.entryPrice || 0);
    const qty = Number(p.qty || 0);
    const sign = (p.side === "SHORT" || p.side === "SELL") ? -1 : 1;
    unreal += (priceNow - entry) * qty * sign;
  }
  return unreal;
};

export const getMyWallet = async (req, res) => {
  try {
    const userId = req.user?.id || req.user?._id;
    if (!userId) return res.status(401).json({ msg: "Usuario no autenticado" });

    // obtener o crear wallet
    let wallet = await Wallet.findOne({ user: userId });
    const user = await User.findById(userId);

    if (!wallet) {
      wallet = await Wallet.create({
        user: userId,
        balanceOwn: user?.balance ?? 0,
        credit: 0,
        marginUsed: 0,
        leverageFactor: 1
      });
    }

    // Consultar las posiciones propias y el historial en paralelo.
    const [positions, allPositions] = await Promise.all([
      Position.find({
        user: userId,
        status: { $in: ["OPEN", "open", "Open"] },
      }).lean(),
      Position.find({ user: userId }).lean(),
    ]);
    // If there are no open positions, there is no floating P/L to calculate.
    const unreal = positions.length ? computeUnrealizedFromPositions(positions) : 0;
    const floatingProfit = positions.length ? Number(positions.reduce((sum, p) => {
      const priceNow = Number(p.currentPrice ?? p.entryPrice ?? 0);
      const entry = Number(p.entryPrice || 0);
      const qty = Number(p.qty || 0);
      const sign = (p.side === "SHORT" || p.side === "SELL") ? -1 : 1;
      return sum + Math.max((priceNow - entry) * qty * sign, 0);
    }, 0).toFixed(2)) : 0;
    const floatingLoss = positions.length ? Number(positions.reduce((sum, p) => {
      const priceNow = Number(p.currentPrice ?? p.entryPrice ?? 0);
      const entry = Number(p.entryPrice || 0);
      const qty = Number(p.qty || 0);
      const sign = (p.side === "SHORT" || p.side === "SELL") ? -1 : 1;
      return sum + Math.max(-((priceNow - entry) * qty * sign), 0);
    }, 0).toFixed(2)) : 0;
    const realizedSummary = summarizeClosedPositions(allPositions);
    const liveTotalProfit = Number((realizedSummary.totalProfit + floatingProfit).toFixed(2));
    const liveTotalLoss = Number((realizedSummary.totalLoss + floatingLoss).toFixed(2));
    const liveNetProfitLoss = Number((liveTotalProfit - liveTotalLoss).toFixed(2));

    const balanceOwn = Number(wallet.balanceOwn ?? wallet.balance ?? user?.balance ?? 0);
    const marginUsed = Number(wallet.marginUsed || 0);
    const credit = Number(wallet.credit || 0);
    const equity = balanceOwn + marginUsed + credit + unreal;
    const marginLevel = marginUsed > 0 ? (equity / marginUsed) * 100 : Infinity;

    return res.json({
      // Saldo disponible: efectivo no reservado más el P/L flotante.
      balance: Math.round((balanceOwn + unreal) * 100) / 100,
      balanceOwn: Math.round(balanceOwn * 100) / 100,
      credit: wallet.credit,
      marginUsed: wallet.marginUsed,
      leverageFactor: wallet.leverageFactor,
      pnl: Math.round(unreal * 100) / 100,
      openPnl: Math.round(unreal * 100) / 100,
      equity: Math.round(equity * 100) / 100,
      freeMargin: Math.max(Math.round((balanceOwn + unreal) * 100) / 100, 0),
      availableBalance: Math.max(Math.round((balanceOwn + unreal) * 100) / 100, 0),
      marginLevel,
      ...realizedSummary,
      floatingProfit,
      floatingLoss,
      liveTotalProfit,
      liveTotalLoss,
      liveNetProfitLoss,
      positions // para que frontend muestre detalles
    });
  } catch (err) {
    console.error("getMyWallet error:", err);
    return res.status(500).json({ msg: "Error obteniendo wallet" });
  }
};

/**
 * POST /wallet/revoke-leverage
 * Quita el crédito/apalancamiento al usuario (se puede llamar desde admin o automáticamente)
 */
export const revokeLeverage = async (req, res) => {
  try {
    const userId = req.user?.id || req.user?._id;
    if (!userId) return res.status(401).json({ msg: "Usuario no autenticado" });

    let wallet = await Wallet.findOne({ user: userId });
    if (!wallet) return res.status(404).json({ msg: "Wallet no encontrada" });

    wallet.credit = 0;
    await wallet.save();

    return res.json({ msg: "Apalancamiento revocado", credit: wallet.credit });
  } catch (err) {
    console.error("revokeLeverage error:", err);
    return res.status(500).json({ msg: "Error revocando apalancamiento" });
  }
};
