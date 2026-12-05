import {
  METRIC_KEYS,
  mergePolicy,
  metricPressure,
  loadWeight,
  naiveLoadAllocation,
  normalizeShares,
  isFiniteNumber,
  round6,
} from './weights.js';

const HEALTHY_CONNECTION = 'connected';

const REJECTION_PRIORITY = [
  'INVALID_VERSION',
  'OLD_EPOCH_REPORT',
  'STALE_REPORT',
  'REPORT_DUPLICATE',
  'REPORT_OUT_OF_ORDER',
];

const REJECTION_MESSAGES = {
  INVALID_VERSION: 'report 版本号无效',
  OLD_EPOCH_REPORT: 'report 属于旧连接世代（epoch），重连后必须丢弃',
  STALE_REPORT: 'report 生成时间超过 TTL，属于过期负载',
  REPORT_DUPLICATE: 'report 版本重复，已应用过',
  REPORT_OUT_OF_ORDER: 'report 版本回退（乱序到达），不能覆盖更新的状态',
};

function publicReport(report = {}) {
  return {
    backendId: report.backendId,
    version: report.version,
    epoch: report.epoch ?? null,
    generatedAt: report.generatedAt ?? null,
    receivedAt: report.receivedAt ?? report.at ?? null,
    qps: report.qps ?? null,
    cpu: report.cpu ?? null,
    queue: report.queue ?? null,
  };
}

function createEndpoint(config = {}) {
  return {
    backendId: String(config.backendId),
    baseWeight: isFiniteNumber(config.baseWeight) && config.baseWeight > 0 ? config.baseWeight : 1,
    caps: {
      qpsCapacity: isFiniteNumber(config.qpsCapacity) && config.qpsCapacity > 0
        ? config.qpsCapacity
        : 1000,
      queueCapacity: isFiniteNumber(config.queueCapacity) && config.queueCapacity > 0
        ? config.queueCapacity
        : 100,
    },
    connection: {
      status: 'unknown',
      epoch: 0,
      connectedAt: null,
      reconnectAt: null,
      disconnectedAt: null,
    },
    cursors: new Map(),
    latestReport: null,
    naiveLatestReport: null,
    reportsReceived: 0,
    reportsAccepted: 0,
    reportsRejected: 0,
    missingMetricEvents: [],
    routeCount: 0,
    routeVolume: 0,
    lastRouteAt: null,
    routes: [],
    misroutedRoutes: [],
  };
}

function addIssue(issues, issue) {
  issues.push({ id: `ISSUE-${issues.length + 1}`, ...issue });
}

function bumpEpoch(endpoint, epoch, at, issues, cause) {
  const previousEpoch = endpoint.connection.epoch;
  endpoint.connection.epoch = epoch;
  endpoint.latestReport = null;
  addIssue(issues, {
    severity: 'info',
    domain: 'connection',
    code: 'CONNECTION_EPOCH_RESET',
    backendId: endpoint.backendId,
    at,
    message: `${cause} 将 ${endpoint.backendId} 的连接世代从 epoch ${previousEpoch} 切换到 ${epoch}，已清空当前 report 状态`,
    detail: { previousEpoch, epoch, cause },
  });
}

function ingestReport(endpoint, report, policy, issues) {
  endpoint.reportsReceived += 1;
  endpoint.naiveLatestReport = report;

  const receivedAt = isFiniteNumber(report.receivedAt)
    ? report.receivedAt
    : isFiniteNumber(report.at)
      ? report.at
      : null;
  const generatedAt = isFiniteNumber(report.generatedAt)
    ? report.generatedAt
    : isFiniteNumber(report.at)
      ? report.at
      : receivedAt;
  const clock = receivedAt ?? generatedAt;
  const reasons = [];
  let epoch = endpoint.connection.epoch;

  if (isFiniteNumber(report.epoch)) {
    epoch = report.epoch;
    if (report.epoch < endpoint.connection.epoch) {
      reasons.push('OLD_EPOCH_REPORT');
    } else if (report.epoch > endpoint.connection.epoch) {
      endpoint.connection.epoch = report.epoch;
      endpoint.latestReport = null;
    }
  }

  const version = report.version;
  let cursor = endpoint.cursors.get(epoch);
  if (!cursor) {
    cursor = { maxVersion: 0, seen: new Set() };
    endpoint.cursors.set(epoch, cursor);
  }

  if (!isFiniteNumber(version) || version < 0 || !Number.isInteger(version)) {
    reasons.push('INVALID_VERSION');
  } else if (cursor.seen.has(version)) {
    reasons.push('REPORT_DUPLICATE');
  } else if (version <= cursor.maxVersion) {
    reasons.push('REPORT_OUT_OF_ORDER');
  }

  if (isFiniteNumber(generatedAt) && isFiniteNumber(clock)
    && clock - generatedAt > policy.reportTtlMs) {
    reasons.push('STALE_REPORT');
  }

  const missing = METRIC_KEYS.filter((key) => !isFiniteNumber(report[key]));
  if (missing.length > 0) {
    endpoint.missingMetricEvents.push({ version, at: clock, missing });
    addIssue(issues, {
      severity: 'warning',
      domain: 'load',
      code: 'MISSING_METRICS',
      backendId: endpoint.backendId,
      at: clock,
      message: `report v${version ?? '?'} 缺少指标 ${missing.join('、')}；缺失值不能零填充为零负载`,
      detail: { version: version ?? null, missing, report: publicReport(report) },
    });
  }

  if (reasons.length > 0) {
    endpoint.reportsRejected += 1;
    const code = REJECTION_PRIORITY.find((candidate) => reasons.includes(candidate)) ?? reasons[0];
    addIssue(issues, {
      severity: 'error',
      domain: 'load',
      code,
      backendId: endpoint.backendId,
      at: clock,
      version: version ?? null,
      message: `${REJECTION_MESSAGES[code]}（${endpoint.backendId} report v${version ?? '?'}，命中 ${reasons.join('、')}）`,
      detail: {
        version: version ?? null,
        epoch: report.epoch ?? null,
        effectiveEpoch: epoch,
        generatedAt,
        receivedAt: clock,
        reasons,
        report: publicReport(report),
      },
    });
    return { accepted: false, code, reasons };
  }

  cursor.seen.add(version);
  cursor.maxVersion = Math.max(cursor.maxVersion, version);
  endpoint.latestReport = {
    ...publicReport(report),
    version,
    epoch,
    generatedAt,
    receivedAt: clock,
  };
  endpoint.reportsAccepted += 1;
  return { accepted: true, code: null, reasons: [] };
}

function applyEvent(endpoint, event, policy, issues) {
  const at = isFiniteNumber(event.at) ? event.at : null;
  const type = String(event.type ?? '').toLowerCase();

  switch (type) {
    case 'connect':
    case 'connected': {
      if (isFiniteNumber(event.epoch) && event.epoch > endpoint.connection.epoch) {
        bumpEpoch(endpoint, event.epoch, at, issues, 'connect 事件');
      }
      endpoint.connection.status = HEALTHY_CONNECTION;
      endpoint.connection.connectedAt = at;
      break;
    }
    case 'reconnect':
    case 'reconnected': {
      const nextEpoch = isFiniteNumber(event.epoch)
        ? event.epoch
        : endpoint.connection.epoch + 1;
      bumpEpoch(endpoint, nextEpoch, at, issues, 'reconnect 事件');
      endpoint.connection.status = 'reconnecting';
      endpoint.connection.reconnectAt = at;
      break;
    }
    case 'disconnect':
    case 'disconnected': {
      endpoint.connection.status = 'disconnected';
      endpoint.connection.disconnectedAt = at;
      break;
    }
    case 'route':
    case 'routing':
    case 'route_decision': {
      const count = isFiniteNumber(event.count) && event.count > 0 ? event.count : 1;
      const volume = isFiniteNumber(event.volume) && event.volume > 0 ? event.volume : count;
      endpoint.routeCount += count;
      endpoint.routeVolume += volume;
      endpoint.lastRouteAt = at;
      endpoint.routes.push({ at, count, volume, decision: event.decision ?? null });

      if (endpoint.connection.status !== HEALTHY_CONNECTION) {
        const record = {
          at,
          count,
          volume,
          reason: `connection_${endpoint.connection.status}`,
        };
        endpoint.misroutedRoutes.push(record);
        addIssue(issues, {
          severity: 'critical',
          domain: 'routing',
          code: 'ROUTE_TO_UNHEALTHY_ENDPOINT',
          backendId: endpoint.backendId,
          at,
          message: `routing 事件在 ${endpoint.connection.status} 状态下仍向 ${endpoint.backendId} 路由 ${count} 次，流量将进入黑洞`,
          detail: record,
        });
        break;
      }

      const latest = endpoint.latestReport;
      const fresh = latest
        && isFiniteNumber(latest.generatedAt)
        && isFiniteNumber(at)
        && at - latest.generatedAt <= policy.reportTtlMs;
      if (!fresh) {
        addIssue(issues, {
          severity: 'warning',
          domain: 'load',
          code: 'ROUTE_WITHOUT_FRESH_REPORT',
          backendId: endpoint.backendId,
          at,
          message: `向 ${endpoint.backendId} 路由 ${count} 次时没有新鲜 ORCA report（${latest ? '最新 report 已过期' : '尚无 report'}），只能回退权重`,
          detail: {
            count,
            hasReport: Boolean(latest),
            latestVersion: latest?.version ?? null,
            latestGeneratedAt: latest?.generatedAt ?? null,
          },
        });
      }
      break;
    }
    default:
      addIssue(issues, {
        severity: 'info',
        domain: 'connection',
        code: 'UNKNOWN_EVENT_TYPE',
        backendId: endpoint.backendId,
        at,
        message: `未识别的事件类型 ${event.type ?? '(missing)'}，已忽略`,
        detail: { event },
      });
  }
}

function snapshotEndpoint(endpoint, now, policy) {
  const latest = endpoint.latestReport;
  let ageMs = null;
  let fresh = false;
  if (latest && isFiniteNumber(latest.generatedAt)) {
    ageMs = now - latest.generatedAt;
    fresh = ageMs <= policy.reportTtlMs;
  }

  const pressureResult = latest
    ? metricPressure(latest, endpoint.caps, policy.metricWeights)
    : { pressure: null, components: [], missing: [] };

  let effectiveWeight = 0;
  let source;
  let reason;

  if (endpoint.connection.status !== HEALTHY_CONNECTION) {
    source = `connection_${endpoint.connection.status}`;
    reason = `连接状态为 ${endpoint.connection.status}，有效权重置 0`;
    effectiveWeight = 0;
  } else if (!latest) {
    source = 'fallback_no_report';
    reason = '尚无已接受的 report，回退到配置的 baseWeight（不按零负载处理）';
    effectiveWeight = endpoint.baseWeight;
  } else if (!fresh) {
    source = 'fallback_report_expired';
    reason = `最新 report 年龄 ${ageMs}ms 超过 TTL ${policy.reportTtlMs}ms，回退到 baseWeight`;
    effectiveWeight = endpoint.baseWeight;
  } else if (pressureResult.pressure == null) {
    source = 'fallback_missing_all_metrics';
    reason = 'report 缺少全部负载指标，回退到 baseWeight';
    effectiveWeight = endpoint.baseWeight;
  } else {
    source = 'load_report';
    reason = `基于有效负载压力 ${round6(pressureResult.pressure)} 计算权重`;
    effectiveWeight = loadWeight({
      baseWeight: endpoint.baseWeight,
      pressure: pressureResult.pressure,
      sensitivity: policy.sensitivity,
    });
  }

  const naive = naiveLoadAllocation(endpoint.naiveLatestReport ?? {}, {
    baseWeight: endpoint.baseWeight,
    epsilon: policy.naiveEpsilon,
    caps: endpoint.caps,
    metricWeights: policy.metricWeights,
  });

  return {
    backendId: endpoint.backendId,
    baseWeight: endpoint.baseWeight,
    caps: endpoint.caps,
    connection: { ...endpoint.connection },
    latestReport: latest ? publicReport(latest) : null,
    freshness: { ageMs, ttlMs: policy.reportTtlMs, fresh },
    pressure: pressureResult.pressure == null ? null : round6(pressureResult.pressure),
    components: pressureResult.components.map((component) => ({
      key: component.key,
      pressure: round6(component.pressure),
      weight: component.weight,
    })),
    missingMetrics: pressureResult.missing,
    effective: {
      weight: round6(effectiveWeight),
      source,
      reason,
    },
    naive: {
      weight: round6(naive.weight),
      pressure: round6(naive.pressure),
      source: endpoint.naiveLatestReport ? 'last_arrived_report_unchecked' : 'zero_filled_missing',
    },
    routeStats: {
      count: endpoint.routeCount,
      volume: endpoint.routeVolume,
      lastAt: endpoint.lastRouteAt,
    },
    routes: endpoint.routes,
    misroutedRoutes: endpoint.misroutedRoutes,
    reportStats: {
      received: endpoint.reportsReceived,
      accepted: endpoint.reportsAccepted,
      rejected: endpoint.reportsRejected,
    },
    missingMetricEvents: endpoint.missingMetricEvents,
  };
}

function buildRecoveryActions({ issues, blackHoles, policy }) {
  const actions = [];
  const seen = new Set();

  const add = (action) => {
    const key = `${action.code}:${action.backendId ?? '*'}`;
    if (seen.has(key)) return;
    seen.add(key);
    actions.push(action);
  };

  for (const hole of blackHoles) {
    if (hole.active) {
      add({
        priority: 'P1',
        code: 'BLACKHOLE_DRAIN',
        backendId: hole.backendId,
        title: `摘除黑洞端点 ${hole.backendId}`,
        action: `将 ${hole.backendId} 的有效权重置 0 并从 ORCA picker 移除；核查 ${hole.misroutedRouteCount} 条非 connected 窗口路由，触发重试/熔断并把流量切换到健康端点；连接恢复为 connected 且收到新鲜 report 后再纳入。`,
        evidence: {
          currentStatus: hole.currentStatus,
          naiveShare: hole.naiveShare,
          misroutedRoutes: hole.misroutedRoutes.length,
        },
      });
    } else if (hole.misroutedRouteCount > 0) {
      add({
        priority: 'P1',
        code: 'ROUTE_GATE_CONNECTION_STATE',
        backendId: hole.backendId,
        title: `封堵 ${hole.backendId} 重连窗口的误路由`,
        action: `在 routing/picker 增加连接状态门禁：仅 connected 端点可接收流量；重连窗口内的 ${hole.misroutedRouteCount} 条路由必须 failover 到健康端点并记录 misroute 指标。`,
        evidence: { misroutedRoutes: hole.misroutedRoutes },
      });
    }
  }

  for (const issue of issues) {
    switch (issue.code) {
      case 'OLD_EPOCH_REPORT':
        add({
          priority: 'P1',
          code: 'EPOCH_FENCING',
          backendId: issue.backendId,
          title: `重连世代隔离：${issue.backendId}`,
          action: '重连/新连接建立时递增 connection epoch，清空该 backend 的 report 游标与最新负载；ORCA report 携带 epoch/版本，代理丢弃 epoch 小于当前世代的旧 report（包括重放）。',
          evidence: issue.detail,
        });
        break;
      case 'STALE_REPORT':
        add({
          priority: 'P1',
          code: 'TTL_FRESHNESS',
          backendId: issue.backendId,
          title: `丢弃过期 report：${issue.backendId}`,
          action: `按 generatedAt 校验新鲜度（reportTtlMs=${policy.reportTtlMs}ms）；过期 report 不得参与权重，改用配置 baseWeight 回退，并要求 backend 立即推送新 report，避免继续按旧 QPS 分配。`,
          evidence: issue.detail,
        });
        break;
      case 'REPORT_OUT_OF_ORDER':
      case 'REPORT_DUPLICATE':
        add({
          priority: 'P2',
          code: 'VERSION_ORDERING',
          backendId: issue.backendId,
          title: `report 版本乱序/重复：${issue.backendId}`,
          action: '为每个 (backendId, epoch) 维护单调版本游标，拒绝 version <= maxVersion 的乱序/重复 report；应用层如需补传应走新版本号。',
          evidence: issue.detail,
        });
        break;
      case 'MISSING_METRICS':
        add({
          priority: 'P2',
          code: 'METRIC_VALIDATION',
          backendId: issue.backendId,
          title: `校验缺失指标：${issue.backendId}`,
          action: `对 qps/cpu/queue 做有限数校验；部分缺失时按可用指标重新归一化压力，全部缺失或无 report 时回退 baseWeight；严禁把 null/undefined 零填充为 0 负载。`,
          evidence: issue.detail,
        });
        break;
      case 'MISSING_REPORT_AT_NOW':
        add({
          priority: 'P1',
          code: 'REQUEST_FIRST_REPORT',
          backendId: issue.backendId,
          title: `为新后端请求首份 report：${issue.backendId}`,
          action: '新端点接入后立即主动请求一次 ORCA LoadReport；首份新鲜 report 到达前使用配置 baseWeight（静态 WRR），不得因“零负载”赋予放大权重而造成流量洪峰。',
          evidence: { at: issue.at },
        });
        break;
      case 'REPORT_EXPIRED_AT_NOW':
        add({
          priority: 'P2',
          code: 'REPORT_REFRESH',
          backendId: issue.backendId,
          title: `刷新过期 report：${issue.backendId}`,
          action: '检查 ORCA report 推送周期与链路延迟；快照时刻 report 已超 TTL，当前已按回退权重分配，应尽快恢复新鲜上报。',
          evidence: { ageMs: issue.detail.ageMs, ttlMs: policy.reportTtlMs },
        });
        break;
      case 'ROUTE_WITHOUT_FRESH_REPORT':
        add({
          priority: 'P2',
          code: 'UNKNOWN_LOAD_FALLBACK',
          backendId: issue.backendId,
          title: `无新鲜 report 时的路由策略：${issue.backendId}`,
          action: '路由决策缺少新鲜负载数据时走静态权重回退并打点告警，而不是沿用旧 report 或把缺失当作零负载。',
          evidence: issue.detail,
        });
        break;
      default:
        break;
    }
  }

  add({
    priority: 'P2',
    code: 'TEST_GUARDRAIL',
    backendId: null,
    title: '固化回归验证',
    action: '运行 `node --test` 覆盖 report 乱序、backend 重启/重连、缺失指标三类场景；CI 中使用 examples/scenario.json 执行 `node src/cli.js examples/scenario.json --check`。',
  });

  const priorityRank = { P1: 0, P2: 1 };
  return actions
    .sort((a, b) => priorityRank[a.priority] - priorityRank[b.priority])
    .map((action, index) => ({ id: `R${index + 1}`, ...action }));
}

export function analyzeScenario(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('输入必须是包含 reports/items/events 的 JSON 对象');
  }

  const now = isFiniteNumber(input.now) ? input.now : Date.now();
  const policy = mergePolicy(input.policy ?? {});
  const issues = [];
  const endpoints = new Map();

  for (const config of input.endpoints ?? []) {
    if (config && config.backendId != null) {
      endpoints.set(String(config.backendId), createEndpoint(config));
    }
  }

  const timeline = Array.isArray(input.items)
    ? input.items
    : [
      ...(Array.isArray(input.reports)
        ? input.reports.map((report) => ({ ...report, kind: 'report' }))
        : []),
      ...(Array.isArray(input.events)
        ? input.events.map((event) => ({ ...event, kind: 'event' }))
        : []),
    ];

  const ensureEndpoint = (id) => {
    const key = String(id);
    if (!endpoints.has(key)) {
      endpoints.set(key, createEndpoint({ backendId: key }));
    }
    return endpoints.get(key);
  };

  let reportsInStream = 0;
  let eventsInStream = 0;

  for (const item of timeline) {
    if (!item || typeof item !== 'object') continue;
    const kind = item.kind ?? (item.version !== undefined ? 'report' : 'event');
    if (item.backendId == null) continue;
    const endpoint = ensureEndpoint(item.backendId);
    if (kind === 'report') {
      reportsInStream += 1;
      ingestReport(endpoint, item, policy, issues);
    } else {
      eventsInStream += 1;
      applyEvent(endpoint, item, policy, issues);
    }
  }

  const endpointSnapshots = [...endpoints.values()].map((endpoint) => {
    const snapshot = snapshotEndpoint(endpoint, now, policy);
    if (endpoint.connection.status === HEALTHY_CONNECTION && !endpoint.latestReport) {
      addIssue(issues, {
        severity: 'warning',
        domain: 'load',
        code: 'MISSING_REPORT_AT_NOW',
        backendId: endpoint.backendId,
        at: now,
        message: `${endpoint.backendId} 已连接但截至 now=${now} 没有任何已接受的 ORCA report，权重已回退 baseWeight=${endpoint.baseWeight}`,
        detail: { now, baseWeight: endpoint.baseWeight },
      });
    } else if (endpoint.latestReport && !snapshot.freshness.fresh) {
      addIssue(issues, {
        severity: 'warning',
        domain: 'load',
        code: 'REPORT_EXPIRED_AT_NOW',
        backendId: endpoint.backendId,
        at: now,
        message: `${endpoint.backendId} 的最新 report 在快照时刻已过期（年龄 ${snapshot.freshness.ageMs}ms > TTL ${policy.reportTtlMs}ms）`,
        detail: { ageMs: snapshot.freshness.ageMs, ttlMs: policy.reportTtlMs },
      });
    }
    return snapshot;
  });

  const effectiveWeights = Object.fromEntries(
    endpointSnapshots.map((snapshot) => [snapshot.backendId, snapshot.effective.weight]),
  );
  const naiveWeights = Object.fromEntries(
    endpointSnapshots.map((snapshot) => [snapshot.backendId, snapshot.naive.weight]),
  );
  const effectiveShares = normalizeShares(effectiveWeights);
  const naiveShares = normalizeShares(naiveWeights);

  for (const snapshot of endpointSnapshots) {
    snapshot.effective.share = effectiveShares[snapshot.backendId];
    snapshot.naive.share = naiveShares[snapshot.backendId];
  }

  const blackHoles = endpointSnapshots
    .filter((snapshot) => snapshot.connection.status !== HEALTHY_CONNECTION
      || snapshot.misroutedRoutes.length > 0)
    .map((snapshot) => ({
      backendId: snapshot.backendId,
      active: snapshot.connection.status !== HEALTHY_CONNECTION,
      currentStatus: snapshot.connection.status,
      epoch: snapshot.connection.epoch,
      effectiveWeight: snapshot.effective.weight,
      effectiveShare: snapshot.effective.share,
      naiveWeight: snapshot.naive.weight,
      naiveShare: snapshot.naive.share,
      routeCount: snapshot.routeStats.count,
      lastRouteAt: snapshot.routeStats.lastAt,
      misroutedRouteCount: snapshot.misroutedRoutes.length,
      misroutedRoutes: snapshot.misroutedRoutes,
      reasons: [
        ...(snapshot.connection.status !== HEALTHY_CONNECTION
          ? [`当前连接状态为 ${snapshot.connection.status}，有效权重为 0`]
          : []),
        ...(snapshot.misroutedRoutes.length > 0
          ? [`${snapshot.misroutedRoutes.length} 条 routing 事件落在非 connected 连接窗口`]
          : []),
      ],
    }));

  const erroneousLoads = issues
    .filter((issue) => issue.domain === 'load')
    .map((issue) => ({
      id: issue.id,
      severity: issue.severity,
      code: issue.code,
      backendId: issue.backendId,
      at: issue.at ?? null,
      version: issue.version ?? null,
      message: issue.message,
      detail: issue.detail ?? null,
    }));

  const recoveryActions = buildRecoveryActions({ issues, blackHoles, policy });

  const totals = endpointSnapshots.reduce(
    (acc, snapshot) => {
      acc.received += snapshot.reportStats.received;
      acc.accepted += snapshot.reportStats.accepted;
      acc.rejected += snapshot.reportStats.rejected;
      return acc;
    },
    { received: 0, accepted: 0, rejected: 0 },
  );

  return {
    schema: 'orca-load-report-verification/v1',
    name: input.name ?? null,
    now,
    policy,
    summary: {
      endpointCount: endpointSnapshots.length,
      streamItemCount: timeline.length,
      reportCount: reportsInStream,
      eventCount: eventsInStream,
      reportsReceived: totals.received,
      reportsAccepted: totals.accepted,
      reportsRejected: totals.rejected,
      issueCount: issues.length,
      erroneousLoadCount: erroneousLoads.length,
      blackHoleCount: blackHoles.length,
      activeBlackHoleCount: blackHoles.filter((hole) => hole.active).length,
      recoveryActionCount: recoveryActions.length,
    },
    allocation: {
      effective: effectiveShares,
      naiveBuggy: naiveShares,
    },
    endpoints: endpointSnapshots,
    erroneousLoads,
    blackHoles,
    recoveryActions,
    issues,
  };
}
