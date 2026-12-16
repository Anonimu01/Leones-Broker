import express from "express";
import crypto from "crypto";
import mongoose from "mongoose";
import Deposit from "../models/deposit.model.js";
import User from "../models/user.model.js";
import Wallet from "../models/wallet.model.js";
import Transaction from "../utils/transactions.js";
import authMiddleware from "../middlewares/auth.middleware.js";

const router = express.Router();
const PRODUCT_ID = process.env.DODO_PRODUCT_ID || "pdt_0NtmaK8BmDNPBSJEs9hqI";
const API_VERSION = process.env.DODO_API_VERSION || "2025-03-01";

function dodoBaseUrl() {
  return process.env.DODO_PAYMENTS_ENVIRONMENT === "test_mode"
    ? "https://test.dodopayments.com"
    : "https://live.dodopayments.com";
}

function requireAdmin(req, res, next) {
  const configured = String(process.env.ADMIN_API_KEY || "");
  const supplied = String(req.get("x-admin-api-key") || "");
  if (!configured || !supplied) {
    return res.status(401).json({ ok: false, error: "admin_auth_required" });
  }
  const a = Buffer.from(configured);
  const b = Buffer.from(supplied);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(403).json({ ok: false, error: "admin_auth_invalid" });
  }
  next();
}

function verifyDodoWebhook(req) {
  const secret = String(process.env.DODO_WEBHOOK_SECRET || "");
  const webhookId = req.get("webhook-id");
  const timestamp = req.get("webhook-timestamp");
  const signatureHeader = req.get("webhook-signature") || "";
  if (!secret || !webhookId || !timestamp || !req.rawBody) return false;

  const timestampNumber = Number(timestamp);
  if (!Number.isFinite(timestampNumber) || Math.abs(Date.now() / 1000 - timestampNumber) > 300) return false;

  let key;
  try {
    key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  } catch {
    return false;
  }
  if (!key.length) return false;

  const signedPayload = Buffer.concat([
    Buffer.from(webhookId + "." + timestamp + "."),
    req.rawBody
  ]);
  const expected = crypto.createHmac("sha256", key).update(signedPayload).digest("base64");

  return signatureHeader.split(" ").some((entry) => {
    const match = entry.match(/^v1,(.+)$/);
    if (!match) return false;
    const received = Buffer.from(match[1]);
    const expectedBuffer = Buffer.from(expected);
    return received.length === expectedBuffer.length && crypto.timingSafeEqual(received, expectedBuffer);
  });
}

// Cliente autenticado: el ID del usuario nunca se acepta desde el navegador.
router.post("/checkout", authMiddleware, async (req, res) => {
  try {
    if (!process.env.DODO_PAYMENTS_API_KEY) {
      return res.status(503).json({ ok: false, error: "dodo_not_configured" });
    }

    const amount = Number(req.body?.amount);
    const minAmount = Number(process.env.DODO_MIN_DEPOSIT || 5);
    const maxAmount = Number(process.env.DODO_MAX_DEPOSIT || 10000);
    if (!Number.isFinite(amount) || amount < minAmount || amount > maxAmount || Math.round(amount * 100) !== amount * 100) {
      return res.status(400).json({ ok: false, error: "invalid_amount", minAmount, maxAmount });
    }

    const user = await User.findById(req.user.id).select("_id name email").lean();
    if (!user) return res.status(401).json({ ok: false, error: "user_not_found" });

    const currency = String(process.env.DODO_CURRENCY || "USD").toUpperCase();
    const amountMinor = Math.round(amount * 100);
    const deposit = await Deposit.create({
      userId: user._id,
      productId: PRODUCT_ID,
      amountMinor,
      currency
    });

    const response = await fetch(dodoBaseUrl() + "/checkout-sessions", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + process.env.DODO_PAYMENTS_API_KEY,
        "Content-Type": "application/json",
        "X-Api-Version": API_VERSION
      },
      body: JSON.stringify({
        product_cart: [{ product_id: PRODUCT_ID, quantity: 1, amount: amountMinor }],
        customer: { email: user.email, name: user.name },
        return_url: (process.env.DODO_RETURN_URL || (process.env.BASE_URL || "https://lions-empire.com") + "/depositos.html?deposit=return"),
        metadata: {
          depositId: String(deposit._id),
          userId: String(user._id),
          purpose: "wallet_deposit"
        }
      }),
      signal: AbortSignal.timeout(20000)
    });

    const payload = await response.json().catch(() => ({}));
    if (!response.ok || !payload.checkout_url) {
      await Deposit.updateOne({ _id: deposit._id, status: "checkout_created" }, { $set: { status: "failed" } });
      const providerCode = String(payload?.code || payload?.error?.code || payload?.type || "unknown");
      console.error("[DODO] checkout failed:", {
        status: response.status,
        code: providerCode,
        message: String(payload?.message || payload?.error?.message || "No message returned").slice(0, 500)
      });
      return res.status(502).json({
        ok: false,
        error: "Dodo rechazó la creación del checkout (HTTP " + response.status + ", código " + providerCode + ").",
        providerStatus: response.status,
        providerCode
      });
    }

    await Deposit.updateOne(
      { _id: deposit._id },
      { $set: { checkoutId: String(payload.session_id || ""), checkoutUrl: payload.checkout_url } }
    );
    return res.json({ ok: true, depositId: String(deposit._id), checkoutUrl: payload.checkout_url });
  } catch (error) {
    console.error("[DODO] checkout error:", error?.message || error);
    return res.status(500).json({ ok: false, error: "checkout_error" });
  }
});

router.get("/mine", authMiddleware, async (req, res) => {
  try {
    const deposits = await Deposit.find({ userId: req.user.id })
      .select("amountMinor currency status checkoutId paidAt creditedAt createdAt")
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
    return res.json({ ok: true, deposits });
  } catch (error) {
    return res.status(500).json({ ok: false, error: "deposit_history_error" });
  }
});

// Acredita una vez, dentro de una transacción, después de validar el pago de Dodo.
async function creditDepositAutomatically(depositId) {
  const session = await mongoose.startSession();
  let credited;
  try {
    await session.withTransaction(async () => {
      const deposit = await Deposit.findOneAndUpdate(
        { _id: depositId, status: "paid_pending_admin" },
        {
          $set: {
            status: "credited",
            creditedAt: new Date(),
            creditedBy: "dodo_webhook_auto",
            adminNote: "Acreditación automática tras confirmación del pago Dodo Payments."
          }
        },
        { new: true, session }
      );

      if (!deposit) {
        const latest = await Deposit.findById(depositId).session(session).lean();
        if (latest?.status === "credited") {
          credited = {
            depositId: String(latest._id),
            userId: String(latest.userId),
            alreadyCredited: true
          };
          return;
        }
        throw new Error("deposit_not_pending");
      }

      const user = await User.findById(deposit.userId).session(session);
      if (!user) throw new Error("deposit_user_not_found");

      const amount = deposit.amountMinor / 100;
      const wallet = await Wallet.findOneAndUpdate(
        { user: user._id },
        { $inc: { balanceOwn: amount } },
        { new: true, upsert: true, setDefaultsOnInsert: true, session }
      );
      const balanceAfter = Number(wallet.balanceOwn) || 0;
      const balanceBefore = balanceAfter - amount;

      await Transaction.create([{
        user: user._id,
        userId: String(user._id),
        type: "deposit",
        amount,
        status: "completed",
        note: "Depósito Dodo Payments acreditado automáticamente",
        balanceBefore,
        balanceAfter,
        meta: { depositId: String(deposit._id), paymentId: deposit.paymentId, provider: "dodo" },
        source: "routes/deposit.routes.js",
        createdAt: new Date()
      }], { session });

      credited = {
        depositId: String(deposit._id),
        userId: String(user._id),
        amount,
        balanceAfter,
        alreadyCredited: false
      };
    });
    return credited;
  } finally {
    await session.endSession();
  }
}

// Dodo confirma el pago y el servidor acredita automáticamente la wallet.
router.post("/webhook", (req, res, next) => {
  if (!verifyDodoWebhook(req)) return res.status(401).json({ ok: false, error: "invalid_webhook_signature" });
  next();
}, async (req, res) => {
  try {
    const event = req.body || {};
    const eventType = String(event.type || event.event_type || "");
    if (eventType !== "payment.succeeded" && eventType !== "payment.succeeded.v2") {
      return res.json({ ok: true, ignored: true });
    }

    const data = event.data || {};
    const metadata = data.metadata || {};
    const depositId = String(metadata.depositId || metadata.deposit_id || "");
    const paymentId = String(data.payment_id || data.id || "");
    const webhookEventId = String(req.get("webhook-id") || "");
    if (!mongoose.isValidObjectId(depositId) || !paymentId) {
      return res.status(400).json({ ok: false, error: "missing_deposit_metadata" });
    }

    const deposit = await Deposit.findById(depositId);
    if (!deposit) return res.status(404).json({ ok: false, error: "deposit_not_found" });
    if (String(metadata.userId || metadata.user_id || "") !== String(deposit.userId)) {
      return res.status(400).json({ ok: false, error: "deposit_user_mismatch" });
    }

    const paidAmount = Number(data.total_amount ?? data.amount);
    const paidCurrency = String(data.currency || deposit.currency).toUpperCase();
    if (paidAmount !== deposit.amountMinor || paidCurrency !== deposit.currency) {
      return res.status(400).json({ ok: false, error: "payment_amount_mismatch" });
    }
    if (deposit.paymentId && deposit.paymentId !== paymentId) {
      return res.status(409).json({ ok: false, error: "payment_already_linked" });
    }
    if (deposit.status === "credited") {
      return res.json({ ok: true, status: "credited", alreadyCredited: true });
    }
    if (deposit.status !== "checkout_created" && deposit.status !== "paid_pending_admin") {
      return res.status(409).json({ ok: false, error: "deposit_not_payable" });
    }

    if (deposit.status === "checkout_created") {
      const updated = await Deposit.findOneAndUpdate(
        { _id: deposit._id, status: "checkout_created" },
        {
          $set: {
            status: "paid_pending_admin",
            paymentId,
            webhookEventId,
            paidAt: new Date()
          }
        },
        { new: true }
      );
      if (!updated) {
        const latest = await Deposit.findById(deposit._id).lean();
        if (latest?.status === "credited") {
          return res.json({ ok: true, status: "credited", alreadyCredited: true });
        }
        if (!latest || latest.status !== "paid_pending_admin") {
          return res.status(409).json({ ok: false, error: "deposit_state_changed" });
        }
      }
    }

    // Si la transacción falla, se devuelve 500 para que Dodo reintente el webhook.
    const result = await creditDepositAutomatically(deposit._id);
    return res.json({ ok: true, status: "credited", credited: result });
  } catch (error) {
    console.error("[DODO] automatic credit webhook error:", error?.message || error);
    const status = error.message === "deposit_user_not_found" ? 404 : 500;
    return res.status(status).json({ ok: false, error: "automatic_deposit_credit_failed" });
  }
});

// Panel administrativo: estado completo y actualizado de depósitos Dodo.
// El webhook es quien confirma el pago y acredita la wallet; este endpoint solo refleja el resultado.
router.get("/admin/status", requireAdmin, async (req, res) => {
  try {
    const deposits = await Deposit.find({})
      .populate("userId", "name email")
      .sort({ createdAt: -1 })
      .limit(200)
      .lean();
    const counts = {
      total: deposits.length,
      credited: deposits.filter((item) => item.status === "credited").length,
      waiting: deposits.filter((item) => item.status === "checkout_created").length,
      processing: deposits.filter((item) => item.status === "paid_pending_admin").length,
      failed: deposits.filter((item) => item.status === "failed" || item.status === "cancelled").length
    };
    return res.json({ ok: true, counts, deposits, checkedAt: new Date().toISOString() });
  } catch (error) {
    console.error("[DODO] admin status error:", error?.message || error);
    return res.status(500).json({ ok: false, error: "admin_deposit_status_error" });
  }
});

// Compatibilidad: solo casos que requieren recuperación técnica, nunca aprobación normal.
router.get("/admin/pending", requireAdmin, async (req, res) => {
  try {
    const deposits = await Deposit.find({ status: "paid_pending_admin" })
      .populate("userId", "name email")
      .sort({ paidAt: 1 })
      .limit(200)
      .lean();
    return res.json({ ok: true, deposits });
  } catch (error) {
    return res.status(500).json({ ok: false, error: "admin_deposit_list_error" });
  }
});

// Acreditación protegida, transaccional e idempotente: nunca acredita dos veces.
router.post("/admin/:id/credit", requireAdmin, async (req, res) => {
  const session = await mongoose.startSession();
  try {
    let credited;
    await session.withTransaction(async () => {
      const deposit = await Deposit.findOneAndUpdate(
        { _id: req.params.id, status: "paid_pending_admin" },
        {
          $set: {
            status: "credited",
            creditedAt: new Date(),
            creditedBy: String(req.get("x-admin-actor") || "admin"),
            adminNote: String(req.body?.note || "").slice(0, 500)
          }
        },
        { new: true, session }
      );
      if (!deposit) throw new Error("deposit_not_pending");

      const user = await User.findById(deposit.userId).session(session);
      if (!user) throw new Error("deposit_user_not_found");

      const amount = deposit.amountMinor / 100;
      const wallet = await Wallet.findOneAndUpdate(
        { user: user._id },
        { $inc: { balanceOwn: amount } },
        { new: true, upsert: true, setDefaultsOnInsert: true, session }
      );
      const balanceAfter = Number(wallet.balanceOwn) || 0;
      const balanceBefore = balanceAfter - amount;

      await Transaction.create([{
        user: user._id,
        userId: String(user._id),
        type: "deposit",
        amount,
        status: "completed",
        note: "Depósito Dodo Payments acreditado por administración",
        balanceBefore,
        balanceAfter,
        meta: { depositId: String(deposit._id), paymentId: deposit.paymentId, provider: "dodo" },
        source: "routes/deposit.routes.js",
        createdAt: new Date()
      }], { session });

      credited = { depositId: String(deposit._id), userId: String(user._id), amount, balanceAfter };
    });
    return res.json({ ok: true, credited });
  } catch (error) {
    const status = error.message === "deposit_not_pending" ? 409 : error.message === "deposit_user_not_found" ? 404 : 500;
    console.error("[DODO] admin credit error:", error?.message || error);
    return res.status(status).json({ ok: false, error: error.message || "deposit_credit_error" });
  } finally {
    await session.endSession();
  }
});

export default router;
