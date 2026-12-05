import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeScenario } from '../src/engine.js';

function analyze(items, overrides = {}) {
  return analyzeScenario({
    now: 5000,
    policy: { reportTtlMs: 5000, sensitivity: 2 },
    endpoints: [{ backendId: 'be-missing', baseWeight: 1 }],
    items,
    ...overrides,
  });
}

test('endpoint without any report uses fallback weight while naive zero-fill inflates it', () => {
  const report = analyze([
    { kind: 'event', type: 'connect', backendId: 'be-missing', at: 0, epoch: 1 },
    { kind: 'event', type: 'route', backendId: 'be-missing', at: 1000, count: 50 },
  ]);
  const endpoint = report.endpoints[0];

  assert.equal(endpoint.effective.source, 'fallback_no_report');
  assert.equal(endpoint.effective.weight, 1);
  assert.equal(endpoint.naive.source, 'zero_filled_missing');
  assert.ok(Math.abs(endpoint.naive.weight - 20) < 1e-9);
  assert.ok(report.erroneousLoads.some((issue) => issue.code === 'MISSING_REPORT_AT_NOW'));
  assert.ok(report.erroneousLoads.some((issue) => issue.code === 'ROUTE_WITHOUT_FRESH_REPORT'));
});

test('report with all null metrics falls back instead of becoming zero load', () => {
  const report = analyze([
    { kind: 'event', type: 'connect', backendId: 'be-missing', at: 0, epoch: 1 },
    { kind: 'report', backendId: 'be-missing', version: 1, epoch: 1, generatedAt: 1000, receivedAt: 1100, qps: null, cpu: null, queue: null },
  ]);
  const endpoint = report.endpoints[0];
  const missingIssue = report.erroneousLoads.find((issue) => issue.code === 'MISSING_METRICS');

  assert.equal(endpoint.effective.source, 'fallback_missing_all_metrics');
  assert.equal(endpoint.effective.weight, 1);
  assert.deepEqual(missingIssue.detail.missing.sort(), ['cpu', 'qps', 'queue']);
});

test('partial metrics are computed from available values (missing is not zero)', () => {
  const report = analyze([
    { kind: 'event', type: 'connect', backendId: 'be-missing', at: 0, epoch: 1 },
    { kind: 'report', backendId: 'be-missing', version: 1, epoch: 1, generatedAt: 1000, receivedAt: 1100, qps: null, cpu: 0.9, queue: null },
  ]);
  const endpoint = report.endpoints[0];

  assert.equal(endpoint.effective.source, 'load_report');
  assert.deepEqual(endpoint.missingMetrics.sort(), ['qps', 'queue']);
  assert.ok(Math.abs(endpoint.pressure - 0.9) < 1e-9);
  assert.ok(Math.abs(endpoint.effective.weight - 1 / 2.8) < 1e-6);
  assert.ok(endpoint.naive.weight > endpoint.effective.weight * 3);
});

test('report accepted early but expired at snapshot falls back to base weight', () => {
  const report = analyze(
    [
      { kind: 'event', type: 'connect', backendId: 'be-missing', at: 0, epoch: 1 },
      { kind: 'report', backendId: 'be-missing', version: 1, epoch: 1, generatedAt: 0, receivedAt: 100, qps: 1000, cpu: 1, queue: 100 },
    ],
    { now: 10_000 },
  );
  const endpoint = report.endpoints[0];

  assert.equal(endpoint.freshness.fresh, false);
  assert.equal(endpoint.effective.source, 'fallback_report_expired');
  assert.equal(endpoint.effective.weight, 1);
  assert.ok(report.erroneousLoads.some((issue) => issue.code === 'REPORT_EXPIRED_AT_NOW'));
});

test('explicit undefined metrics behave like missing and do not throw', () => {
  const report = analyze([
    { kind: 'event', type: 'connect', backendId: 'be-missing', at: 0, epoch: 1 },
    { kind: 'report', backendId: 'be-missing', version: 1, epoch: 1, generatedAt: 1000, receivedAt: 1100 },
  ]);
  const endpoint = report.endpoints[0];

  assert.equal(endpoint.effective.source, 'fallback_missing_all_metrics');
  assert.equal(endpoint.missingMetrics.length, 3);
});
