import os from "node:os";
import v8 from "node:v8";
import { monitorEventLoopDelay } from "node:perf_hooks";

const DEFAULT_INTERVAL_MS = 30_000;
const DEFAULT_WARNING_RATIO = 0.85;
const DEFAULT_CRITICAL_RATIO = 0.92;
const GC_COOLDOWN_MS = 120_000;

let timer = null;
let histogram = null;
let lastGcAt = 0;
let lastLevel = "normal";

function readNumber(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function collectSnapshot() {
  const memory = process.memoryUsage();
  const heap = v8.getHeapStatistics();
  const heapLimit = Number(heap.heap_size_limit) || 0;
  const heapUsedRatio = heapLimit > 0 ? memory.heapUsed / heapLimit : 0;
  const eventLoopP95Ms = histogram
    ? Number((histogram.percentile(95) / 1e6).toFixed(2))
    : 0;

  return {
    timestamp: new Date().toISOString(),
    pid: process.pid,
    memory: {
      rssBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
      heapTotalBytes: memory.heapTotal,
      externalBytes: memory.external,
      arrayBuffersBytes: memory.arrayBuffers,
      heapLimitBytes: heapLimit,
      heapUsedPercent: Number((heapUsedRatio * 100).toFixed(1)),
      systemFreeBytes: os.freemem(),
      systemTotalBytes: os.totalmem()
    },
    eventLoopP95Ms
  };
}

function evaluate(snapshot, warningRatio, criticalRatio) {
  const ratio = snapshot.memory.heapLimitBytes > 0
    ? snapshot.memory.heapUsedBytes / snapshot.memory.heapLimitBytes
    : 0;
  if (ratio >= criticalRatio) return "critical";
  if (ratio >= warningRatio || snapshot.eventLoopP95Ms >= 250) return "warning";
  return "normal";
}

/**
 * Monitors this Node.js process without changing trading data, user data,
 * routes, or application caches. It cannot provision physical RAM; hosting
 * limits must be increased at the infrastructure provider.
 */
export function startMemoriaExpansiva(options = {}) {
  if (timer) return stopMemoriaExpansiva;

  const intervalMs = readNumber(
    options.intervalMs ?? process.env.MEMORIA_EXPANSIVA_INTERVAL_MS,
    DEFAULT_INTERVAL_MS,
    5_000,
    300_000
  );
  const warningRatio = readNumber(
    options.warningRatio ?? process.env.MEMORIA_EXPANSIVA_WARNING_RATIO,
    DEFAULT_WARNING_RATIO,
    0.5,
    0.98
  );
  const criticalRatio = Math.max(
    warningRatio + 0.02,
    readNumber(
      options.criticalRatio ?? process.env.MEMORIA_EXPANSIVA_CRITICAL_RATIO,
      DEFAULT_CRITICAL_RATIO,
      0.55,
      0.995
    )
  );
  const autoGc = String(
    options.autoGc ?? process.env.MEMORIA_EXPANSIVA_AUTO_GC ?? "false"
  ).toLowerCase() === "true";

  histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();

  const inspect = () => {
    try {
      const snapshot = collectSnapshot();
      const level = evaluate(snapshot, warningRatio, criticalRatio);

      if (level !== lastLevel) {
        const log = level === "normal" ? console.info : console.warn;
        log(
          `[MEMORIA-EXPANSIVA] Estado: ${level}; heap ${snapshot.memory.heapUsedPercent}%; RSS ${snapshot.memory.rssBytes} bytes; retraso p95 ${snapshot.eventLoopP95Ms} ms.`
        );
        lastLevel = level;
      }

      if (
        level === "critical" &&
        autoGc &&
        typeof global.gc === "function" &&
        Date.now() - lastGcAt >= GC_COOLDOWN_MS
      ) {
        global.gc();
        lastGcAt = Date.now();
        console.warn("[MEMORIA-EXPANSIVA] Recolección de basura solicitada bajo presión crítica.");
      }

      histogram?.reset();
    } catch (error) {
      console.warn("[MEMORIA-EXPANSIVA] No se pudo medir el proceso:", error?.message || error);
    }
  };

  inspect();
  timer = setInterval(inspect, intervalMs);
  timer.unref?.();

  console.info(
    `[MEMORIA-EXPANSIVA] Monitor activo; intervalo ${intervalMs} ms. No modifica operaciones ni datos financieros.`
  );

  return stopMemoriaExpansiva;
}

export function getMemoriaExpansivaSnapshot() {
  return collectSnapshot();
}

export function stopMemoriaExpansiva() {
  if (timer) clearInterval(timer);
  timer = null;
  if (histogram) histogram.disable();
  histogram = null;
  lastLevel = "normal";
}
