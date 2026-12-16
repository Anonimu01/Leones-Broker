import mongoose from "mongoose";

const depositSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
  provider: { type: String, default: "dodo", immutable: true },
  productId: { type: String, required: true },
  amountMinor: { type: Number, required: true, min: 1 },
  currency: { type: String, required: true, uppercase: true, default: "USD" },
  status: {
    type: String,
    enum: ["checkout_created", "paid_pending_admin", "credited", "failed", "cancelled"],
    default: "checkout_created",
    index: true
  },
  checkoutId: { type: String, default: "" },
  checkoutUrl: { type: String, default: "" },
  paymentId: { type: String, unique: true, sparse: true },
  webhookEventId: { type: String, unique: true, sparse: true },
  paidAt: { type: Date },
  creditedAt: { type: Date },
  creditedBy: { type: String, default: "" },
  adminNote: { type: String, default: "" }
}, { timestamps: true });

depositSchema.index({ userId: 1, createdAt: -1 });
export default mongoose.models.Deposit || mongoose.model("Deposit", depositSchema);
