import mongoose from "mongoose";

const WalletSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, unique: true },

  // saldo disponible (retirable) colocado por admin o por sistema
  balanceOwn: { type: Number, default: 0 },

  // crédito / apalancamiento otorgado por admin (no disponible para retiro)
  credit: { type: Number, default: 0 },

  // margen usado por posiciones abiertas
  marginUsed: { type: Number, default: 0 },

  // factor de apalancamiento (por ejemplo 10 -> 10x)
  leverageFactor: { type: Number, default: 1 },

  // campos opcionales para reporting
  pnl: { type: Number, default: 0 },
  equityReported: { type: Number, default: 0 }
}, { timestamps: true });

// virtuals for convenience
WalletSchema.virtual("freeMargin").get(function () {
  // New positions reserve margin by deducting it from balanceOwn.
  // Subtracting marginUsed again would double-count that reservation.
  const balance = Number(this.balanceOwn) || 0;
  const credit = Number(this.credit) || 0;
  const pnl = Number(this.pnl) || 0;
  return Math.max(balance + credit + pnl, 0);
});

export default mongoose.model("Wallet", WalletSchema);
