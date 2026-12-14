// Aviso de margen al 30% y liquidación total al 10%.
import mongoose from "mongoose";
import Wallet from "../models/wallet.model.js";
import Position from "../models/position.model.js";
import User from "../models/user.model.js";

let _intervalId = null;
let _running = false;
let _tickRunning = false;

const money = (value) => Math.round((Number(value) || 0) * 100) / 100;

export const startRiskWatcher = ({ intervalMs = 5000, alertThreshold = 30, closeThreshold = 10 } = {}) => {
  if (_running) return;
  _running = true;
  console.log(`[RISK JOB] activo: intervalo=${intervalMs}ms aviso=${alertThreshold}% cierre=${closeThreshold}%`);

  _intervalId = setInterval(async () => {
    if (_tickRunning) return;
    _tickRunning = true;
    try {
      const walletIds = await Wallet.find({ marginUsed: { $gt: 0 } }).distinct("_id");
      for (const walletId of walletIds) {
        const session = await mongoose.startSession();
        let alertLevel = null;
        let liquidated = false;
        try {
          await session.withTransaction(async () => {
            const wallet = await Wallet.findById(walletId).session(session);
            if (!wallet) return;
            const positions = await Position.find({
              user: wallet.user,
              status: "OPEN",
            }).session(session);

            const cash = Number(wallet.balanceOwn ?? wallet.balance ?? 0) || 0;
            const credit = Number(wallet.credit ?? 0) || 0;
            const marginUsed = Math.max(Number(wallet.marginUsed ?? 0) || 0, 0);
            const openPnl = positions.reduce((sum, pos) => {
              const current = Number(pos.currentPrice ?? pos.entryPrice ?? 0);
              const entry = Number(pos.entryPrice ?? 0);
              const qty = Number(pos.qty ?? pos.quantity ?? 0);
              const side = String(pos.side || pos.direction || "").toUpperCase();
              return sum + (current - entry) * qty * (side === "SELL" || side === "SHORT" ? -1 : 1);
            }, 0);

            const equity = cash + marginUsed + credit + openPnl;
            const marginLevel = marginUsed > 0 ? (equity / marginUsed) * 100 : Infinity;
            alertLevel = Number.isFinite(marginLevel) ? marginLevel : null;

            if (positions.length && Number.isFinite(marginLevel) && marginLevel <= closeThreshold) {
              let totalRealized = 0;

              for (const pos of positions) {
                const closePrice = Number(pos.currentPrice ?? pos.entryPrice ?? 0);
                const entry = Number(pos.entryPrice ?? 0);
                const qty = Number(pos.qty ?? pos.quantity ?? 0);
                const side = String(pos.side || pos.direction || "").toUpperCase();
                const realized = money((closePrice - entry) * qty * (side === "SELL" || side === "SHORT" ? -1 : 1));
                totalRealized = money(totalRealized + realized);

                pos.status = "CLOSED";
                pos.closePrice = closePrice;
                pos.currentPrice = closePrice;
                pos.realizedPnl = realized;
                pos.pnl = realized;
                pos.profit = realized;
                pos.marginReserved = 0;
                pos.unrealizedPnl = 0;
                pos.closedAt = new Date();
                pos.updatedAt = new Date();
                await pos.save({ session });
              }

              // Como se liquidan todas las posiciones de esta billetera,
              // se devuelve el margen agregado una sola vez, incluso si una
              // posición antigua no tenía guardado su marginReserved.
              const cashAfter = money(cash + marginUsed + totalRealized);
              const marginAfter = 0;

              wallet.balanceOwn = cashAfter;
              wallet.marginUsed = marginAfter;
              wallet.pnl = 0;
              wallet.equity = money(cashAfter + marginAfter + credit);
              wallet.equityReported = wallet.equity;
              wallet.freeMargin = money(cashAfter + credit);
              wallet.marginLevel = marginAfter > 0 ? (wallet.equity / marginAfter) * 100 : 0;
              wallet.updatedAt = new Date();
              await wallet.save({ session });

              await User.updateOne(
                { _id: wallet.user },
                { $set: { balance: cashAfter } },
                { session }
              );
              liquidated = true;
            } else {
              wallet.pnl = money(openPnl);
              wallet.equity = money(equity);
              wallet.equityReported = wallet.equity;
              wallet.freeMargin = money(cash + credit + openPnl);
              wallet.marginLevel = Number.isFinite(marginLevel) ? marginLevel : 0;
              wallet.updatedAt = new Date();
              await wallet.save({ session });
            }
          });
        } catch (err) {
          console.error("[RISK JOB] error procesando wallet", walletId, err);
        } finally {
          await session.endSession();
        }

        if (liquidated) {
          console.warn(`[RISK JOB] liquidación user wallet=${walletId}`);
        } else if (alertLevel !== null && alertLevel <= alertThreshold && alertLevel > closeThreshold) {
          console.warn(`[RISK JOB] aviso de margen: wallet=${walletId}, nivel=${alertLevel.toFixed(2)}%`);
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
