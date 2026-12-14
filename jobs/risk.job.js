// Aviso de margen al 30% y liquidación total al 10%.
import Wallet from "../models/wallet.model.js";
import Position from "../models/position.model.js";

let _intervalId = null;
let _running = false;
let _tickRunning = false;

export const startRiskWatcher = ({ intervalMs = 5000, alertThreshold = 30, closeThreshold = 10 } = {}) => {
  if (_running) return;
  _running = true;
  console.log(`[RISK JOB] activo: intervalo=${intervalMs}ms aviso=${alertThreshold}% cierre=${closeThreshold}%`);

  _intervalId = setInterval(async () => {
    if (_tickRunning) return;
    _tickRunning = true;
    try {
      const wallets = await Wallet.find({ marginUsed: { $gt: 0 } }).select("_id user balanceOwn balance credit marginUsed").lean();
      for (const row of wallets) {
        try {
          const wallet = await Wallet.findById(row._id);
          if (!wallet) continue;
          const positions = await Position.find({ user: wallet.user, status: { $in: ["OPEN", "open"] } });
          const openPnl = positions.reduce((sum, pos) => {
            const current = Number(pos.currentPrice ?? pos.entryPrice ?? 0);
            const entry = Number(pos.entryPrice ?? 0);
            const qty = Number(pos.qty ?? pos.quantity ?? 0);
            const side = String(pos.side || pos.direction || "").toUpperCase();
            return sum + (current - entry) * qty * (side === "SELL" || side === "SHORT" ? -1 : 1);
          }, 0);
          const credit = Number(wallet.credit ?? 0) || 0;
          const balance = Number(wallet.balanceOwn ?? wallet.balance ?? 0) || 0;
          const marginUsed = Math.max(Number(wallet.marginUsed ?? 0) || 0, 0);
          const equity = balance + credit + openPnl;
          const marginLevel = marginUsed > 0 ? equity / marginUsed * 100 : Infinity;

          wallet.equity = equity;
          wallet.freeMargin = Math.max(equity - marginUsed, 0);
          wallet.marginLevel = Number.isFinite(marginLevel) ? marginLevel : 0;

          if (positions.length && Number.isFinite(marginLevel) && marginLevel <= closeThreshold) {
            console.warn(`[RISK JOB] liquidación user=${wallet.user}, margen=${marginLevel.toFixed(2)}%`);
            for (const pos of positions) {
              // Liquidar con el último precio simulado persistido, sin inventar cotizaciones.
              const closePrice = Number(pos.currentPrice ?? pos.entryPrice ?? 0);
              const entry = Number(pos.entryPrice ?? 0);
              const qty = Number(pos.qty ?? pos.quantity ?? 0);
              const side = String(pos.side || pos.direction || "").toUpperCase();
              const realized = (closePrice - entry) * qty * (side === "SELL" || side === "SHORT" ? -1 : 1);
              wallet.balanceOwn = (Number(wallet.balanceOwn ?? wallet.balance ?? 0) || 0) + (Number(pos.marginReserved) || 0) + realized;
              wallet.marginUsed = Math.max(0, (Number(wallet.marginUsed) || 0) - (Number(pos.marginReserved) || 0));
              pos.status = "CLOSED";
              pos.currentPrice = closePrice;
              pos.closePrice = closePrice;
              pos.realizedPnl = realized;
              pos.pnl = realized;
              pos.marginReserved = 0;
              pos.unrealizedPnl = 0;
              pos.closedAt = new Date();
              pos.updatedAt = new Date();
              await pos.save();
            }
            const finalEquity = (Number(wallet.balanceOwn) || 0) + credit;
            wallet.equity = finalEquity;
            wallet.freeMargin = Math.max(finalEquity - Math.max(Number(wallet.marginUsed) || 0, 0), 0);
            wallet.marginLevel = Number(wallet.marginUsed) > 0 ? finalEquity / Number(wallet.marginUsed) * 100 : 0;
          }
          wallet.updatedAt = new Date();
          await wallet.save();
          if (!positions.length && marginUsed <= 0) continue;
          if (Number.isFinite(marginLevel) && marginLevel <= alertThreshold && marginLevel > closeThreshold) {
            console.warn(`[RISK JOB] aviso 30%: user=${wallet.user}, nivel=${marginLevel.toFixed(2)}%`);
          }
        } catch (err) {
          console.error("[RISK JOB] error procesando wallet", row._id, err);
        }
      }
    } catch (err) {
      console.error("[RISK JOB] error general:", err);
    } finally {
      _tickRunning = false;
    }
  }, intervalMs);
  if (_intervalId?.unref) _intervalId.unref();
  return stopRiskWatcher;
};

export const stopRiskWatcher = () => {
  if (_intervalId) clearInterval(_intervalId);
  _intervalId = null;
  _running = false;
  _tickRunning = false;
  console.log("[RISK JOB] detenido");
};
