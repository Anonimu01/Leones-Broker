import dotenv from "dotenv";
import mongoose from "mongoose";
import Wallet from "../models/wallet.model.js";
import Position from "../models/position.model.js";
import User from "../models/user.model.js";

dotenv.config();

const apply = process.argv.includes("--apply");
const money = (value) => Math.round((Number(value) || 0) * 100) / 100;

async function main() {
  if (!process.env.MONGO_URI) throw new Error("MONGO_URI no está configurado.");
  await mongoose.connect(process.env.MONGO_URI);

  let scanned = 0;
  let updated = 0;
  let skipped = 0;

  try {
    const ids = await Wallet.find({}).distinct("_id");
    for (const id of ids) {
      scanned += 1;
      const wallet = await Wallet.findById(id).lean();
      if (!wallet || Number(wallet.marginAccountingVersion || 0) >= 1) {
        skipped += 1;
        continue;
      }

      const positions = await Position.find({
        user: wallet.user,
        status: { $in: ["OPEN", "open"] },
      }).lean();

      const reserved = money(positions.reduce((sum, p) => sum + (Number(p.marginReserved) || 0), 0));
      const cashBefore = Number(wallet.balanceOwn ?? wallet.balance ?? 0) || 0;
      if (cashBefore + 0.000001 < reserved) {
        console.error(JSON.stringify({
          walletId: String(id),
          action: "MANUAL_REVIEW_REQUIRED",
          reason: "El efectivo es menor que el margen reservado; no se modificó.",
          cashBefore,
          reserved,
        }));
        skipped += 1;
        continue;
      }

      const user = await User.findById(wallet.user).lean();
      const cashAfter = money(cashBefore - reserved);
      const credit = Number(wallet.credit || 0);
      const openPnl = money(positions.reduce((sum, p) => sum + (Number(p.unrealizedPnl ?? p.pnl) || 0), 0));
      const report = {
        walletId: String(id),
        openPositions: positions.length,
        cashBefore,
        marginToReserve: reserved,
        cashAfter,
        openPnl,
        mode: apply ? "APPLY" : "DRY_RUN",
      };

      if (apply) {
        const session = await mongoose.startSession();
        try {
          await session.withTransaction(async () => {
            const current = await Wallet.findById(id).session(session);
            if (!current || Number(current.marginAccountingVersion || 0) >= 1) return;
            const currentPositions = await Position.find({
              user: current.user,
              status: { $in: ["OPEN", "open"] },
            }).session(session);
            const currentReserved = money(currentPositions.reduce((sum, p) => sum + (Number(p.marginReserved) || 0), 0));
            const currentCash = Number(current.balanceOwn ?? current.balance ?? 0) || 0;
            if (currentCash + 0.000001 < currentReserved) {
              throw new Error("MANUAL_REVIEW_REQUIRED: efectivo menor que margen reservado");
            }
            const nextCash = money(currentCash - currentReserved);
            const nextPnl = money(currentPositions.reduce((sum, p) => sum + (Number(p.unrealizedPnl ?? p.pnl) || 0), 0));
            const nextCredit = Number(current.credit || 0);
            current.balanceOwn = nextCash;
            current.marginUsed = currentReserved;
            current.pnl = nextPnl;
            current.equity = money(nextCash + currentReserved + nextCredit + nextPnl);
            current.equityReported = current.equity;
            current.freeMargin = money(nextCash + nextCredit + nextPnl);
            current.marginAccountingVersion = 1;
            await current.save({ session });
            await User.updateOne({ _id: current.user }, { $set: { balance: nextCash } }, { session });
          });
          updated += 1;
        } finally {
          await session.endSession();
        }
      } else {
        updated += 1;
      }
      console.log(JSON.stringify(report));
    }
  } finally {
    await mongoose.disconnect();
  }

  console.log(JSON.stringify({ mode: apply ? "APPLY" : "DRY_RUN", scanned, updated, skipped }));
}

main().catch(async (error) => {
  console.error("[MARGIN RECONCILIATION FAILED]", error.message || error);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
