import os from "node:os";
import v8 from "node:v8";
import path from "node:path";
import { promises as fs } from "node:fs";
import { monitorEventLoopDelay } from "node:perf_hooks";

const DEFAULT_INTERVAL_MS = 30_000;
const GC_COOLDOWN_MS = 120_000;
const CGROUP_MEMORY_FILES = [
  "/sys/fs/cgroup/memory.max",
  "/sys/fs/cgroup/memory/memory.limit_in_bytes"
];

let timer = null;
let histogram = null;
let lastGcAt = 0;
let lastLevel = "normal";
let inspectionInProgress = false;

function boundedNumber(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function parseStoragePaths(value) {
  const configured = String(value || "").split(path.delimiter).map((item) => item.trim()).filter(Boolean);
  return configured.length ? configured : [path.resolve(process.cwd(), "uploads")];
}

async function readContainerMemoryLimit() {
  for (const file of CGROUP_MEMORY_FILES) {
    try {
      const raw = (await fs.readFile(file, "utf8")).trim();
      if (raw === "max") continue;
      const limit = Number(raw);
      if (Number.isFinite(limit) && limit > 0 && limit < Number.MAX_SAFE_INTEGER / 2) return limit;
    } catch {}
  }
  return null;
}

async function readStorage(paths) {
  const results = [];
  for (const directory of paths) {
    try {
      const stat = await fs.statfs(directory);
      const totalBytes = Number(stat.blocks) * Number(stat.bsize);
      const freeBytes = Number(stat.bavail) * Number(stat.bsize);
      const usedBytes = Math.max(0, totalBytes - freeBytes);
      results.push({
        path: directory,
        totalBytes,
        freeBytes,
        usedBytes,
        usedPercent: totalBytes > 0 ? Number((usedBytes / totalBytes * 100).toFixed(1)) : 0
      });
    } catch (error) {
      results.push({ path: directory, available: false, error: error?.code || "storage_unavailable" });
    }
  }
  return results;
}

export function evaluateMemoriaSnapshot(snapshot, thresholds = {}) {
  const warningMemory = thresholds.warningMemory ?? 0.85;
  const criticalMemory = thresholds.criticalMemory ?? 0.92;
  const warningStorage = thresholds.warningStorage ?? 0.85;
  const criticalStorage = thresholds.criticalStorage ?? 0.95;
  const memoryRatio = snapshot.memory?.containerLimitBytes
    ? snapshot.memory.rssBytes / snapshot.memory.containerLimitBytes
    : (snapshot.memory?.heapLimitBytes ? snapshot.memory.heapUsedBytes / snapshot.memory.heapLimitBytes : 0);
  const storageRatio = Math.max(0, ...(snapshot.storage || []).filter((item) => item.available !== false).map((item) => item.usedPercent / 100));
  if (memoryRatio >= criticalMemory || storageRatio >= criticalStorage) return "critical";
  if (memoryRatio >= warningMemory || storageRatio >= warningStorage || snapshot.eventLoopP95Ms >= 250) return "warning";
  return "normal";
}

export async function getMemoriaExpansivaSnapshot(options = {}) {
  const memory = process.memoryUsage();
  const heap = v8.getHeapStatistics();
  const heapLimitBytes = Number(heap.heap_size_limit) || 0;
  const containerLimitBytes = await readContainerMemoryLimit();
  const storagePaths = options.storagePaths || parseStoragePaths(process.env.MEMORIA_EXPANSIVA_STORAGE_PATHS);
  const storage = await readStorage(storagePaths);
  return {
    timestamp: new Date().toISOString(),
    pid: process.pid,
    memory: {
      rssBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
      heapTotalBytes: memory.heapTotal,
      externalBytes: memory.external,
      arrayBuffersBytes: memory.arrayBuffers,
      heapLimitBytes,
      containerLimitBytes,
      heapUsedPercent: heapLimitBytes > 0 ? Number((memory.heapUsed / heapLimitBytes * 100).toFixed(1)) : 0,
      rssOfContainerPercent: containerLimitBytes ? Number((memory.rss / containerLimitBytes * 100).toFixed(1)) : null
    },
    storage,
    eventLoopP95Ms: histogram ? Number((histogram.percentile(95) / 1e6).toFixed(2)) : 0
  };
}

/**
 * Observability only: never evicts user files or alters trading/account data.
 * Actual RAM, disk and replica scaling must be configured in the hosting provider.
 */
export function startMemoriaExpansiva(options = {}) {
  if (timer) return stopMemoriaExpansiva;

  const intervalMs = boundedNumber(
    options.intervalMs ?? process.env.MEMORIA_EXPANSIVA_INTERVAL_MS,
    DEFAULT_INTERVAL_MS,
    5_000,
    300_000
  );
  const thresholds = {
    warningMemory: boundedNumber(options.warningMemory ?? process.env.MEMORIA_EXPANSIVA_WARNING_MEMORY, 0.85, 0.5, 0.98),
    criticalMemory: boundedNumber(options.criticalMemory ?? process.env.MEMORIA_EXPANSIVA_CRITICAL_MEMORY, 0.92, 0.55, 0.995),
    warningStorage: boundedNumber(options.warningStorage ?? process.env.MEMORIA_EXPANSIVA_WARNING_STORAGE, 0.85, 0.5, 0.98),
    criticalStorage: boundedNumber(options.criticalStorage ?? process.env.MEMORIA_EXPANSIVA_CRITICAL_STORAGE, 0.95, 0.55, 0.999)
  };
  thresholds.criticalMemory = Math.max(thresholds.criticalMemory, thresholds.warningMemory + 0.02);
  thresholds.criticalStorage = Math.max(thresholds.criticalStorage, thresholds.warningStorage + 0.02);

  histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();

  const inspect = async () => {
    if (inspectionInProgress) return;
    inspectionInProgress = true;
    try {
      const snapshot = await getMemoriaExpansivaSnapshot(options);
      snapshot.eventLoopP95Ms = histogram ? Number((histogram.percentile(95) / 1e6).toFixed(2)) : 0;
      const level = evaluateMemoriaSnapshot(snapshot, thresholds);
      if (level !== lastLevel) {
        const log = level === "normal" ? console.info : console.warn;
        log("[MEMORIA-EXPANSIVA]", JSON.stringify({
          level,
          memory: snapshot.memory,
          storage: snapshot.storage,
          eventLoopP95Ms: snapshot.eventLoopP95Ms
        }));
        lastLevel = level;
      }

      const autoGc = String(options.autoGc ?? process.env.MEMORIA_EXPANSIVA_AUTO_GC ?? "false").toLowerCase() === "true";
      if (level === "critical" && autoGc && typeof global.gc === "function" && Date.now() - lastGcAt >= GC_COOLDOWN_MS) {
        global.gc();
        lastGcAt = Date.now();
        console.warn("[MEMORIA-EXPANSIVA] Se solicitó recolección de basura por presión crítica.");
      }
      histogram?.reset();
    } catch (error) {
      console.warn("[MEMORIA-EXPANSIVA] No se pudo completar la inspección:", error?.message || error);
    } finally {
      inspectionInProgress = false;
    }
  };

  void inspect();
  timer = setInterval(() => void inspect(), intervalMs);
  timer.unref?.();
  console.info("[MEMORIA-EXPANSIVA] Monitor de memoria, almacenamiento y event loop activo; intervalo", intervalMs, "ms.");
  return stopMemoriaExpansiva;
}

export function stopMemoriaExpansiva() {
  if (timer) clearInterval(timer);
  timer = null;
  if (histogram) histogram.disable();
  histogram = null;
  inspectionInProgress = false;
  lastLevel = "normal";
}
