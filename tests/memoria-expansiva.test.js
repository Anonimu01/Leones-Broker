import test from "node:test";
import assert from "node:assert/strict";
import { evaluateMemoriaSnapshot } from "../services/memoria-expansiva.js";

const base = {
  memory: { rssBytes: 400, heapUsedBytes: 300, heapLimitBytes: 1000, containerLimitBytes: 1000 },
  storage: [{ available: true, usedPercent: 40 }],
  eventLoopP95Ms: 20
};

test("clasifica uso normal de recursos", () => {
  assert.equal(evaluateMemoriaSnapshot(base), "normal");
});

test("advierte cuando la memoria del contenedor supera el umbral", () => {
  const snapshot = { ...base, memory: { ...base.memory, rssBytes: 900 } };
  assert.equal(evaluateMemoriaSnapshot(snapshot), "warning");
});

test("marca presión crítica por memoria o almacenamiento", () => {
  const memory = { ...base, memory: { ...base.memory, rssBytes: 960 } };
  const storage = { ...base, storage: [{ available: true, usedPercent: 97 }] };
  assert.equal(evaluateMemoriaSnapshot(memory), "critical");
  assert.equal(evaluateMemoriaSnapshot(storage), "critical");
});

test("advierte ante retraso alto del event loop", () => {
  assert.equal(evaluateMemoriaSnapshot({ ...base, eventLoopP95Ms: 300 }), "warning");
});

test("ignora rutas de almacenamiento no disponibles para el cálculo", () => {
  assert.equal(evaluateMemoriaSnapshot({ ...base, storage: [{ available: false }] }), "normal");
});
