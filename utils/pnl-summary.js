/**
 * Resume el resultado REALIZADO de operaciones cerradas.
 * Las ganancias se acumulan por separado y las pérdidas se expresan en positivo
 * para que el resultado neto siempre sea: ganancias - pérdidas.
 */
function isClosedPosition(position = {}) {
  const status = String(position.status || position.state || position.positionStatus || "").toLowerCase().trim();
  return status.includes("close") || status === "closed" || !!position.closedAt || !!position.closed_at;
}

function realizedValue(position = {}) {
  const fields = [position.realizedPnl, position.profit, position.pnl];
  const values = fields
    .filter((value) => value !== null && value !== undefined && value !== "")
    .map(Number)
    .filter(Number.isFinite);

  if (!values.length) return 0;
  return values.find((value) => value !== 0) ?? values[0];
}

function money(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

export function summarizeClosedPositions(positions = []) {
  let totalProfit = 0;
  let totalLoss = 0;
  let closedTrades = 0;
  let winningTrades = 0;
  let losingTrades = 0;

  for (const position of Array.isArray(positions) ? positions : []) {
    if (!isClosedPosition(position)) continue;

    closedTrades += 1;
    const pnl = realizedValue(position);

    if (pnl > 0) {
      totalProfit += pnl;
      winningTrades += 1;
    } else if (pnl < 0) {
      totalLoss += Math.abs(pnl);
      losingTrades += 1;
    }
  }

  totalProfit = money(totalProfit);
  totalLoss = money(totalLoss);

  return {
    totalProfit,
    totalLoss,
    netProfitLoss: money(totalProfit - totalLoss),
    closedTrades,
    winningTrades,
    losingTrades,
  };
}
