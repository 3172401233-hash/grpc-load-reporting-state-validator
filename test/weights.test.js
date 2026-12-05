import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  metricPressure,
  loadWeight,
  naiveLoadAllocation,
  normalizeShares,
  clamp01,
} from '../src/weights.js';

test('metricPressure normalizes qps/cpu/queue against capacities', () => {
  const result = metricPressure(
    { qps: 500, cpu: 0.5, queue: 50 },
    { qpsCapacity: 1000, queueCapacity: 100 },
  );
  assert.equal(result.missing.length, 0);
  const byKey = Object.fromEntries(result.components.map((component) => [component.key, component.pressure]));
  assert.equal(byKey.qps, 0.5);
  assert.equal(byKey.cpu, 0.5);
  assert.equal(byKey.queue, 0.5);
  assert.ok(Math.abs(result.pressure - 0.5) < 1e-12);
});

test('missing metrics are excluded and weights renormalized instead of zero-filled', () => {
  const result = metricPressure({ qps: null, cpu: 0.9, queue: undefined });
  assert.deepEqual(result.missing.sort(), ['qps', 'queue']);
  assert.equal(result.components.length, 1);
  assert.ok(Math.abs(result.pressure - 0.9) < 1e-12);
});

test('all metrics missing yields null pressure (unknown load)', () => {
  const result = metricPressure({ qps: null, cpu: null, queue: null });
  assert.equal(result.pressure, null);
  assert.deepEqual(result.missing, ['qps', 'cpu', 'queue']);
});

test('loadWeight is bounded, positive and monotonic in pressure', () => {
  assert.equal(loadWeight({ baseWeight: 1, pressure: 0, sensitivity: 2 }), 1);
  assert.ok(Math.abs(loadWeight({ baseWeight: 1, pressure: 1, sensitivity: 2 }) - 1 / 3) < 1e-12);
  assert.ok(loadWeight({ pressure: 0.1 }) > loadWeight({ pressure: 0.9 }));
  assert.equal(loadWeight({ pressure: null }), null);
});

test('naive allocation zero-fills missing metrics and inflates zero load', () => {
  const zeroLoad = naiveLoadAllocation({}, { baseWeight: 1, epsilon: 0.05 });
  assert.equal(zeroLoad.pressure, 0);
  assert.ok(Math.abs(zeroLoad.weight - 20) < 1e-9);

  const saturated = naiveLoadAllocation(
    { qps: 1000, cpu: 1, queue: 100 },
    { epsilon: 0.05 },
  );
  assert.ok(saturated.weight < 1.1);
  assert.ok(zeroLoad.weight > saturated.weight * 10);
});

test('normalizeShares sums to one and handles all-zero weights', () => {
  const shares = normalizeShares({ a: 3, b: 1 });
  assert.ok(Math.abs(shares.a - 0.75) < 1e-6);
  assert.ok(Math.abs(shares.b - 0.25) < 1e-6);
  assert.deepEqual(normalizeShares({ a: 0, b: 0 }), { a: 0, b: 0 });
});

test('clamp01 guards out-of-range and non-finite values', () => {
  assert.equal(clamp01(1.7), 1);
  assert.equal(clamp01(-0.2), 0);
  assert.equal(clamp01(Number.NaN), 0);
});
