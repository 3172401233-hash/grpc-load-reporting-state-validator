export const METRIC_KEYS = ['qps', 'cpu', 'queue'];

export const DEFAULT_POLICY = {
  reportTtlMs: 5000,
  sensitivity: 2,
  qpsCapacity: 1000,
  queueCapacity: 100,
  metricWeights: { qps: 0.35, cpu: 0.45, queue: 0.2 },
  naiveEpsilon: 0.05,
};

export function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

export function clamp01(value) {
  if (!isFiniteNumber(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export function round6(value) {
  return Math.round(value * 1e6) / 1e6;
}

export function normalizeMetric(key, value, caps = {}) {
  if (key === 'cpu') return clamp01(value);
  const capacity = key === 'qps' ? caps.qpsCapacity : caps.queueCapacity;
  if (!isFiniteNumber(capacity) || capacity <= 0) return clamp01(value);
  return clamp01(value / capacity);
}

export function mergePolicy(policy = {}) {
  return {
    ...DEFAULT_POLICY,
    ...policy,
    metricWeights: { ...DEFAULT_POLICY.metricWeights, ...(policy.metricWeights ?? {}) },
  };
}

export function metricPressure(report = {}, caps = {}, metricWeights = DEFAULT_POLICY.metricWeights) {
  const weights = { ...DEFAULT_POLICY.metricWeights, ...metricWeights };
  const components = [];
  const missing = [];

  for (const key of METRIC_KEYS) {
    const value = report[key];
    if (!isFiniteNumber(value)) {
      missing.push(key);
      continue;
    }
    components.push({
      key,
      pressure: normalizeMetric(key, value, caps),
      weight: weights[key],
    });
  }

  if (components.length === 0) {
    return { pressure: null, components, missing };
  }

  const totalWeight = components.reduce((sum, component) => sum + component.weight, 0);
  const pressure = components.reduce(
    (sum, component) => sum + (component.pressure * component.weight) / totalWeight,
    0,
  );

  return { pressure: clamp01(pressure), components, missing };
}

export function loadWeight({ baseWeight = 1, pressure, sensitivity = DEFAULT_POLICY.sensitivity } = {}) {
  if (!isFiniteNumber(pressure)) return null;
  const base = isFiniteNumber(baseWeight) && baseWeight > 0 ? baseWeight : 1;
  return base / (1 + sensitivity * clamp01(pressure));
}

export function zeroFillReport(report = {}) {
  return {
    qps: isFiniteNumber(report.qps) ? report.qps : 0,
    cpu: isFiniteNumber(report.cpu) ? report.cpu : 0,
    queue: isFiniteNumber(report.queue) ? report.queue : 0,
  };
}

export function naiveLoadAllocation(report = {}, options = {}) {
  const {
    baseWeight = 1,
    epsilon = DEFAULT_POLICY.naiveEpsilon,
    caps = {},
    metricWeights = DEFAULT_POLICY.metricWeights,
  } = options;
  const { pressure } = metricPressure(zeroFillReport(report), caps, metricWeights);
  const base = isFiniteNumber(baseWeight) && baseWeight > 0 ? baseWeight : 1;
  return {
    pressure: pressure ?? 0,
    weight: base / (epsilon + (pressure ?? 0)),
  };
}

export function normalizeShares(weightsById) {
  const entries = Object.entries(weightsById);
  const total = entries.reduce(
    (sum, [, weight]) => sum + (isFiniteNumber(weight) && weight > 0 ? weight : 0),
    0,
  );
  if (total <= 0) {
    return Object.fromEntries(entries.map(([id]) => [id, 0]));
  }
  return Object.fromEntries(
    entries.map(([id, weight]) => [
      id,
      round6(isFiniteNumber(weight) && weight > 0 ? weight / total : 0),
    ]),
  );
}
