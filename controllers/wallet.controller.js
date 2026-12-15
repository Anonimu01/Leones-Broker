import Wallet from "../models/wallet.model.js";
import User from "../models/user.model.js";
import Position from "../models/position.model.js";

/**
 * Helper: calcula pnl flotante sumando posiciones abiertas (usa currentPrice si existe)
 */
const FX_CURRENCY_CODES = new Set([
  "USD", "EUR", "GBP", "JPY", "CHF", "CAD", "AUD", "NZD",
  "SEK", "NOK", "DKK", "SGD", "HKD", "CNY", "CNH", "MXN",
  "ZAR", "TRY", "PLN", "CZK", "HUF", "ILS", "THB", "INR",
  "KRW", "BRL", "AED", "SAR", "TWD", "MYR", "IDR", "PHP"
]);

const computeUnrealizedFromPositions = (positions = []) => {
  let unreal = 0;
  for (const p of positions) {
    const storedPnl = Number(p.unrealizedPnl ?? p.pnl);
    if (Number.isFinite(storedPnl)) {
      unreal += storedPnl;
      continue;
    }

    const priceNow = Number(p.currentPrice ?? p.entryPrice ?? 0);
    const entry = Number(p.entryPrice || 0);
    const qty = Number(p.qty || 0);
    const sign = (p.side === "SHORT" || p.side === "SELL") ? -1 : 1;
    const explicitContractSize = Number(p.contractSize);
    const symbol = String(p.symbol || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    const contractSize = Number.isFinite(explicitContractSize) && explicitContractSize > 0
      ? explicitContractSize
      : symbol === "XAUUSD" ? 100
      : symbol === "XAGUSD" ? 5000
      : /^[A-Z]{6}$/.test(symbol) && FX_CURRENCY_CODES.has(symbol.slice(0, 3)) && FX_CURRENCY_CODES.has(symbol.slice(3, 6)) ? 100000
      : 1;
    unreal += (priceNow - entry) * qty * sign * contractSize;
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

    // traer posiciones abiertas para calcular pnl si es necesario
    const positions = await Position.find({ user: userId, status: "OPEN" }).lean();
    const unreal = computeUnrealizedFromPositions(positions);

    const marginAlreadyDebited = positions.reduce((sum, position) => (
      position.marginDebited ? sum + (Number(position.marginReserved) || 0) : sum
    ), 0);
    const legacyMarginNotDebited = positions.reduce((sum, position) => (
      !position.marginDebited ? sum + (Number(position.marginReserved) || 0) : sum
    ), 0);
    const marginUsed = Number(wallet.marginUsed) || 0;
    const equity = (Number(wallet.balanceOwn) || 0) + (Number(wallet.credit) || 0) + unreal + marginAlreadyDebited;
    const freeMargin = Math.max((Number(wallet.balanceOwn) || 0) + (Number(wallet.credit) || 0) + unreal - legacyMarginNotDebited, 0);
    const marginLevel = marginUsed > 0 ? (equity / marginUsed) * 100 : 0;

    return res.json({
      balanceOwn: wallet.balanceOwn,
      credit: wallet.credit,
      marginUsed,
      freeMargin,
      availableBalance: freeMargin,
      leverageFactor: wallet.leverageFactor,
      pnl: unreal,
      equity,
      marginLevel,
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
