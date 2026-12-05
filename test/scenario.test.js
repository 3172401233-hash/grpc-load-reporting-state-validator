import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { analyzeScenario } from '../src/engine.js';

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = join(here, '..');
const examplePath = join(projectRoot, 'examples', 'scenario.json');
const cliPath = join(projectRoot, 'src', 'cli.js');

const scenario = JSON.parse(await readFile(examplePath, 'utf8'));
const report = analyzeScenario(scenario);

test('example scenario detects stale, out-of-generation and missing-data errors', () => {
  const codes = report.erroneousLoads.map((issue) => issue.code);
  for (const code of [
    'OLD_EPOCH_REPORT',
    'STALE_REPORT',
    'MISSING_METRICS',
    'MISSING_REPORT_AT_NOW',
    'ROUTE_WITHOUT_FRESH_REPORT',
  ]) {
    assert.ok(codes.includes(code), `expected erroneous load code ${code}`);
  }

  const oldEpoch = report.erroneousLoads.find((issue) => issue.code === 'OLD_EPOCH_REPORT');
  assert.equal(oldEpoch.backendId, 'be-a');
  assert.equal(oldEpoch.version, 5);

  const stale = report.erroneousLoads.find((issue) => issue.code === 'STALE_REPORT');
  assert.equal(stale.backendId, 'be-a');
  assert.equal(stale.version, 4);
});

test('example scenario identifies active and historical black-hole endpoints', () => {
  const holeIds = report.blackHoles.map((hole) => hole.backendId);
  assert.ok(holeIds.includes('be-dead'));
  assert.ok(holeIds.includes('be-a'));

  const dead = report.blackHoles.find((hole) => hole.backendId === 'be-dead');
  assert.equal(dead.active, true);
  assert.equal(dead.currentStatus, 'disconnected');
  assert.equal(dead.effectiveWeight, 0);
  assert.equal(dead.misroutedRouteCount, 1);

  const reconnectWindow = report.blackHoles.find((hole) => hole.backendId === 'be-a');
  assert.equal(reconnectWindow.active, false);
  assert.equal(reconnectWindow.currentStatus, 'connected');
  assert.equal(reconnectWindow.misroutedRouteCount, 1);
});

test('example scenario emits prioritized recovery actions', () => {
  const actionCodes = report.recoveryActions.map((action) => action.code);
  for (const code of [
    'EPOCH_FENCING',
    'TTL_FRESHNESS',
    'REQUEST_FIRST_REPORT',
    'BLACKHOLE_DRAIN',
    'ROUTE_GATE_CONNECTION_STATE',
    'TEST_GUARDRAIL',
  ]) {
    assert.ok(actionCodes.includes(code), `expected recovery action ${code}`);
  }
  const p1 = report.recoveryActions.filter((action) => action.priority === 'P1');
  assert.ok(p1.length >= 4);
  assert.ok(report.recoveryActions.every((action) => action.id.startsWith('R')));
});

test('corrected allocation bounds reportless backend and zeroes dead endpoint', () => {
  assert.equal(report.allocation.effective['be-dead'], 0);

  const beNew = report.endpoints.find((endpoint) => endpoint.backendId === 'be-new');
  assert.equal(beNew.effective.weight, 1);
  assert.equal(beNew.effective.source, 'fallback_no_report');

  assert.ok(report.allocation.naiveBuggy['be-new'] > 0.5);
  assert.ok(report.allocation.effective['be-new'] < report.allocation.naiveBuggy['be-new']);

  const effectiveSum = Object.values(report.allocation.effective).reduce((sum, share) => sum + share, 0);
  const naiveSum = Object.values(report.allocation.naiveBuggy).reduce((sum, share) => sum + share, 0);
  assert.ok(Math.abs(effectiveSum - 1) < 1e-5);
  assert.ok(Math.abs(naiveSum - 1) < 1e-5);
});

test('CLI --json outputs a parseable report', () => {
  const run = spawnSync(process.execPath, [cliPath, examplePath, '--json'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const parsed = JSON.parse(run.stdout);
  assert.equal(parsed.schema, 'orca-load-report-verification/v1');
  assert.ok(parsed.blackHoles.length >= 2);
  assert.ok(parsed.recoveryActions.length >= 5);
});

test('CLI default output contains the three required sections and no-gRPC notice', () => {
  const run = spawnSync(process.execPath, [cliPath, examplePath], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(run.stdout.includes('错误负载'));
  assert.ok(run.stdout.includes('黑洞端点'));
  assert.ok(run.stdout.includes('恢复动作'));
  assert.ok(run.stdout.includes('不建立真实 gRPC 连接'));
});

test('CLI --check exits 1 when an active black hole exists', () => {
  const run = spawnSync(process.execPath, [cliPath, examplePath, '--check'], { encoding: 'utf8' });
  assert.equal(run.status, 1);
});

test('CLI exits 2 for a missing input file', () => {
  const run = spawnSync(process.execPath, [cliPath, join(projectRoot, 'does-not-exist.json')], {
    encoding: 'utf8',
  });
  assert.equal(run.status, 2);
});
