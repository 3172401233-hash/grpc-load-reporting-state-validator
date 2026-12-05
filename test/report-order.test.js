import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeScenario } from '../src/engine.js';

function buildInput(items, overrides = {}) {
  return {
    now: 100000,
    policy: { reportTtlMs: 10_000_000, sensitivity: 2 },
    endpoints: [{ backendId: 'be-order', baseWeight: 1, qpsCapacity: 1000, queueCapacity: 100 }],
    items,
    ...overrides,
  };
}

const orderedItems = [
  { kind: 'event', type: 'connect', backendId: 'be-order', at: 0, epoch: 1 },
  { kind: 'report', backendId: 'be-order', version: 5, epoch: 1, generatedAt: 100, receivedAt: 200, qps: 100, cpu: 0.1, queue: 1 },
  { kind: 'report', backendId: 'be-order', version: 3, epoch: 1, generatedAt: 200, receivedAt: 300, qps: 900, cpu: 0.9, queue: 90 },
  { kind: 'report', backendId: 'be-order', version: 5, epoch: 1, generatedAt: 100, receivedAt: 400, qps: 100, cpu: 0.1, queue: 1 },
  { kind: 'report', backendId: 'be-order', version: 6, epoch: 1, generatedAt: 500, receivedAt: 600, qps: 500, cpu: 0.5, queue: 50 },
];

test('out-of-order and duplicate reports are rejected by the version cursor', () => {
  const report = analyzeScenario(buildInput(orderedItems));
  const endpoint = report.endpoints[0];

  assert.equal(endpoint.reportStats.received, 4);
  assert.equal(endpoint.reportStats.accepted, 2);
  assert.equal(endpoint.reportStats.rejected, 2);

  const codes = report.erroneousLoads.map((issue) => issue.code);
  assert.ok(codes.includes('REPORT_OUT_OF_ORDER'));
  assert.ok(codes.includes('REPORT_DUPLICATE'));

  const outOfOrder = report.erroneousLoads.find((issue) => issue.code === 'REPORT_OUT_OF_ORDER');
  assert.equal(outOfOrder.version, 3);
  assert.equal(outOfOrder.detail.reasons[0], 'REPORT_OUT_OF_ORDER');

  assert.equal(endpoint.latestReport.version, 6);
  assert.equal(endpoint.latestReport.qps, 500);
  assert.equal(endpoint.effective.source, 'load_report');
});

test('the older high-load report never influences the effective weight', () => {
  const report = analyzeScenario(buildInput(orderedItems));
  const endpoint = report.endpoints[0];

  assert.ok(Math.abs(endpoint.pressure - 0.5) < 1e-6);
  assert.ok(Math.abs(endpoint.effective.weight - 0.5) < 1e-6);
});

test('version cursor is isolated per connection epoch after reconnect', () => {
  const items = [
    ...orderedItems,
    { kind: 'event', type: 'reconnect', backendId: 'be-order', at: 1000, epoch: 2 },
    { kind: 'event', type: 'connect', backendId: 'be-order', at: 1100, epoch: 2 },
    { kind: 'report', backendId: 'be-order', version: 1, epoch: 2, generatedAt: 1200, receivedAt: 1300, qps: 10, cpu: 0.05, queue: 0 },
  ];
  const report = analyzeScenario(buildInput(items));
  const endpoint = report.endpoints[0];

  assert.equal(endpoint.connection.epoch, 2);
  assert.equal(endpoint.latestReport.version, 1);
  assert.equal(endpoint.latestReport.epoch, 2);
  assert.equal(endpoint.reportStats.accepted, 3);
  assert.equal(endpoint.effective.source, 'load_report');
});

test('non-integer or negative versions are rejected as invalid', () => {
  const report = analyzeScenario(buildInput([
    { kind: 'event', type: 'connect', backendId: 'be-order', at: 0, epoch: 1 },
    { kind: 'report', backendId: 'be-order', version: 2.5, epoch: 1, generatedAt: 100, receivedAt: 200, qps: 1, cpu: 0.1, queue: 1 },
    { kind: 'report', backendId: 'be-order', version: -1, epoch: 1, generatedAt: 100, receivedAt: 300, qps: 1, cpu: 0.1, queue: 1 },
  ]));
  const codes = report.erroneousLoads.map((issue) => issue.code);
  assert.equal(report.endpoints[0].reportStats.accepted, 0);
  assert.equal(report.endpoints[0].reportStats.rejected, 2);
  assert.ok(codes.filter((code) => code === 'INVALID_VERSION').length === 2);
});
