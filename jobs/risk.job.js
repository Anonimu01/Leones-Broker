// jobs/risk.job.js
// Vigila el margen por cuenta y liquida las posiciones abiertas una sola vez.
import Wallet from "../models/wallet.model.js";
import Position from "../models/position.model.js";
import User from "../models/user.model.js";

let _intervalId = null;
let _running = false;
let _busy = false;

function positionPnl(position) {
  const stored = Number(position.unrealizedPnl ?? position.pnl);
  if (Number.isFinite(stored)) return stored;
  const entry = Number(position.entryPrice || 0);
  const current = Number(position.currentPrice ?? entry);
  const qty = Number(position.qty || 0);
  const contract = Number(position.contractSize) > 0 ? Number(position.contractSize) : 1;
  const side = String(position.side || "BUY").toUpperCase();
  const sign = side === "SELL" || side === "SHORT" ? -1 : 1;
  return (current - entry) * qty * contract * sign;
}

export const startRiskWatcher = ({ intervalMs = 30_000, alertThreshold = 30, closeThreshold = 10 } = {}) => {
  if (_running) return;
  _running = true;
  console.log(`[RISK JOB] watcher iniciado. interval=${intervalMs}ms alert=${alertThreshold}% close=${closeThreshold}%`);

  _intervalId = setInterval(async () => {
    if (_busy) return;
    _busy = true;
    try {
      const wallets = await Wallet.find({ marginUsed: { $gt: 0 } }).select("_id user").lean();
      for (const row of wallets) {
        try {
          const wallet = await Wallet.findById(row._id);
          if (!wallet) continue;
          const positions = await Position.find({ user: wallet.user, status: { $in: ["OPEN", "open", "Open"] } });
          if (!positions.length) continue;

          const openPnl = positions.reduce((sum, p) => sum + positionPnl(p), 0);
          const marginUsed = positions.reduce((sum, p) => sum + Math.max(0, Number(p.marginReserved) || 0), 0);
          const debitedMargin = positions.reduce((sum, p) => sum + (p.marginDebited === true ? Math.max(0, Number(p.marginReserved) || 0) : 0), 0);
          const balanceOwn = Number(wallet.balanceOwn ?? wallet.balance ?? 0) || 0;
          const credit = Number(wallet.credit || 0);
          const equity = balanceOwn + debitedMargin + openPnl + credit;
          const marginLevel = marginUsed > 0 ? (equity / marginUsed) * 100 : Infinity;

          wallet.marginUsed = marginUsed;
          wallet.equity = equity;
          wallet.freeMargin = Math.max(balanceOwn + openPnl + credit - (marginUsed - debitedMargin), 0);
          wallet.balance = balanceOwn;
          wallet.marginLevel = marginUsed > 0 ? (equity / marginUsed) * 100 : 0;
          await wallet.save();

          if (Number.isFinite(marginLevel) && marginLevel <= closeThreshold) {
            let realizedTotal = 0;
            let releasedMargin = 0;
            for (const candidate of positions) {
              // El cambio condicional OPEN -> CLOSED evita liquidaciones dobles.
              const pos = await Position.findOneAndUpdate(
                { _id: candidate._id, user: wallet.user, status: { $in: ["OPEN", "open", "Open"] } },
                { $set: { status: "CLOSED", closePrice: Number(candidate.currentPrice ?? candidate.entryPrice), realizedPnl: positionPnl(candidate), pnl: positionPnl(candidate), unrealizedPnl: 0, closedAt: new Date() } },
                { new: true }
              );
              if (!pos) continue;
              const pnl = Number(pos.realizedPnl || 0);
              const reserved = Math.max(0, Number(pos.marginReserved) || 0);
              realizedTotal += pnl;
              if (pos.marginDebited === true) releasedMargin += reserved;
            }
            // Releer wallet y posiciones evita pisar un cierre manual concurrente.
            const freshWallet = await Wallet.findById(wallet._id);
            if (!freshWallet) continue;
            const remaining = await Position.find({ user: wallet.user, status: { $in: ["OPEN", "open", "Open"] } }).lean();
            freshWallet.balanceOwn = (Number(freshWallet.balanceOwn ?? freshWallet.balance ?? 0) || 0) + releasedMargin + realizedTotal;
            freshWallet.balance = freshWallet.balanceOwn;
            freshWallet.marginUsed = remaining.reduce((sum, p) => sum + Math.max(0, Number(p.marginReserved) || 0), 0);
            const remainingPnl = remaining.reduce((sum, p) => sum + positionPnl(p), 0);
            const remainingDebited = remaining.reduce((sum, p) => sum + (p.marginDebited === true ? Math.max(0, Number(p.marginReserved) || 0) : 0), 0);
            freshWallet.equity = freshWallet.balanceOwn + remainingDebited + remainingPnl + Number(freshWallet.credit || 0);
            freshWallet.freeMargin = Math.max(freshWallet.balanceOwn + remainingPnl + Number(freshWallet.credit || 0) - (freshWallet.marginUsed - remainingDebited), 0);
            freshWallet.marginLevel = freshWallet.marginUsed > 0 ? (freshWallet.equity / freshWallet.marginUsed) * 100 : 0;
            await freshWallet.save();
            await User.updateOne({ _id: wallet.user }, { $set: { balance: freshWallet.balanceOwn } });
            console.warn(`[RISK JOB] ${String(wallet.user)} marginLevel=${marginLevel.toFixed(2)}%; cerradas todas las posiciones. realized=${realizedTotal.toFixed(2)} USD`);
            continue;
          }

          if (Number.isFinite(marginLevel) && marginLevel <= alertThreshold) {
            console.warn(`[RISK JOB] ALERTA DE MARGEN ${String(wallet.user)}: ${marginLevel.toFixed(2)}% (umbral ${alertThreshold}%)`);
          }
        } catch (err) {
          console.error("[RISK JOB] error procesando wallet", row._id, err);
        }
      }
    } catch (err) {
      console.error("[RISK JOB] error general:", err);
    } finally {
      _busy = false;
    }
  }, intervalMs);
  if (_intervalId?.unref) _intervalId.unref();
  return stopRiskWatcher;
};

export const stopRiskWatcher = () => {
  if (_intervalId) clearInterval(_intervalId);
  _intervalId = null;
  _running = false;
  console.log("[RISK JOB] detenido");
};
