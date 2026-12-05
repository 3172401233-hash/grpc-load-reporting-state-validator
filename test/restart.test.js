import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeScenario } from '../src/engine.js';

const T = 1_700_000_000_000;

function restartInput() {
  return {
    name: 'backend-restart',
    now: T + 9500,
    policy: { reportTtlMs: 5000, sensitivity: 2 },
    endpoints: [{ backendId: 'be-a', baseWeight: 1, qpsCapacity: 1000, queueCapacity: 100 }],
    items: [
      { kind: 'event', type: 'connect', backendId: 'be-a', at: T, epoch: 1 },
      { kind: 'report', backendId: 'be-a', version: 1, epoch: 1, generatedAt: T + 1000, receivedAt: T + 1100, qps: 100, cpu: 0.2, queue: 2 },
      { kind: 'report', backendId: 'be-a', version: 2, epoch: 1, generatedAt: T + 2000, receivedAt: T + 2100, qps: 800, cpu: 0.9, queue: 90 },
      { kind: 'event', type: 'reconnect', backendId: 'be-a', at: T + 5000, epoch: 2 },
      { kind: 'event', type: 'route', backendId: 'be-a', at: T + 5100, count: 10 },
      { kind: 'report', backendId: 'be-a', version: 1, generatedAt: T + 900, receivedAt: T + 6100, qps: 100, cpu: 0.2, queue: 2 },
      { kind: 'event', type: 'connect', backendId: 'be-a', at: T + 7000, epoch: 2 },
      { kind: 'report', backendId: 'be-a', version: 2, epoch: 1, generatedAt: T + 2000, receivedAt: T + 7200, qps: 800, cpu: 0.9, queue: 90 },
      { kind: 'report', backendId: 'be-a', version: 1, epoch: 2, generatedAt: T + 8000, receivedAt: T + 8100, qps: 150, cpu: 0.25, queue: 5 },
      { kind: 'event', type: 'route', backendId: 'be-a', at: T + 9000, count: 5 },
    ],
  };
}

test('backend restart/reconnect fences old-epoch replay and stale reports', () => {
  const report = analyzeScenario(restartInput());
  const codes = report.erroneousLoads.map((issue) => issue.code);

  assert.ok(codes.includes('OLD_EPOCH_REPORT'));
  assert.ok(codes.includes('STALE_REPORT'));

  const oldEpochIssue = report.erroneousLoads.find((issue) => issue.code === 'OLD_EPOCH_REPORT');
  assert.deepEqual(
    oldEpochIssue.detail.reasons.sort(),
    ['OLD_EPOCH_REPORT', 'REPORT_DUPLICATE', 'STALE_REPORT'].sort(),
  );

  const endpoint = report.endpoints[0];
  assert.equal(endpoint.connection.epoch, 2);
  assert.equal(endpoint.latestReport.epoch, 2);
  assert.equal(endpoint.latestReport.version, 1);
  assert.equal(endpoint.latestReport.qps, 150);

  assert.ok(Math.abs(endpoint.pressure - 0.175) < 1e-9);
  assert.ok(Math.abs(endpoint.effective.weight - 1 / 1.35) < 1e-6);

  const hole = report.blackHoles.find((entry) => entry.backendId === 'be-a');
  assert.ok(hole);
  assert.equal(hole.active, false);
  assert.equal(hole.misroutedRouteCount, 1);

  const actionCodes = report.recoveryActions.map((action) => action.code);
  assert.ok(actionCodes.includes('EPOCH_FENCING'));
  assert.ok(actionCodes.includes('TTL_FRESHNESS'));
  assert.ok(actionCodes.includes('ROUTE_GATE_CONNECTION_STATE'));
});

test('after reconnect with no fresh report, a connected endpoint falls back to baseWeight', () => {
  const report = analyzeScenario({
    now: T + 8000,
    policy: { reportTtlMs: 5000 },
    endpoints: [{ backendId: 'be-a', baseWeight: 2 }],
    items: [
      { kind: 'event', type: 'connect', backendId: 'be-a', at: T, epoch: 1 },
      { kind: 'report', backendId: 'be-a', version: 1, epoch: 1, generatedAt: T + 1000, receivedAt: T + 1100, qps: 800, cpu: 0.9, queue: 90 },
      { kind: 'event', type: 'reconnect', backendId: 'be-a', at: T + 5000, epoch: 2 },
      { kind: 'event', type: 'connect', backendId: 'be-a', at: T + 6000, epoch: 2 },
    ],
  });
  const endpoint = report.endpoints[0];

  assert.equal(endpoint.connection.status, 'connected');
  assert.equal(endpoint.latestReport, null);
  assert.equal(endpoint.effective.source, 'fallback_no_report');
  assert.equal(endpoint.effective.weight, 2);
  assert.ok(report.erroneousLoads.some(
    (issue) => issue.code === 'MISSING_REPORT_AT_NOW' && issue.backendId === 'be-a',
  ));
});

test('disconnected endpoint gets zero effective weight and is an active black hole', () => {
  const report = analyzeScenario({
    now: T + 9000,
    policy: { reportTtlMs: 5000 },
    endpoints: [{ backendId: 'be-dead', baseWeight: 1 }],
    items: [
      { kind: 'event', type: 'connect', backendId: 'be-dead', at: T, epoch: 1 },
      { kind: 'report', backendId: 'be-dead', version: 1, epoch: 1, generatedAt: T + 1000, receivedAt: T + 1100, qps: 400, cpu: 0.5, queue: 20 },
      { kind: 'event', type: 'disconnect', backendId: 'be-dead', at: T + 8000 },
      { kind: 'event', type: 'route', backendId: 'be-dead', at: T + 8500, count: 7 },
    ],
  });
  const endpoint = report.endpoints[0];
  const hole = report.blackHoles.find((entry) => entry.backendId === 'be-dead');

  assert.equal(endpoint.effective.weight, 0);
  assert.equal(endpoint.effective.source, 'connection_disconnected');
  assert.ok(hole);
  assert.equal(hole.active, true);
  assert.equal(hole.misroutedRouteCount, 1);
  assert.ok(report.recoveryActions.some((action) => action.code === 'BLACKHOLE_DRAIN'));

  assert.ok(endpoint.naive.weight > 1);
  assert.ok(report.allocation.naiveBuggy['be-dead'] > 0);
  assert.equal(report.allocation.effective['be-dead'], 0);
});
