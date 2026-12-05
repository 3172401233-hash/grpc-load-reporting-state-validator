function percent(share) {
  return `${(share * 100).toFixed(1)}%`;
}

function line(title) {
  return `\n${title}\n${'='.repeat(Math.max(8, title.length + 4))}`;
}

export function formatHuman(report) {
  const out = [];
  out.push('ORCA Load Report 验证报告（离线状态机模拟，不建立真实 gRPC 连接）');
  if (report.name) out.push(`场景: ${report.name}`);
  out.push(`时间基准 now=${report.now}  TTL=${report.policy.reportTtlMs}ms  权重敏感度=${report.policy.sensitivity}`);
  out.push(
    `端点 ${report.summary.endpointCount} 个 | report 收/受/拒 ${report.summary.reportsReceived}/${report.summary.reportsAccepted}/${report.summary.reportsRejected}`
    + ` | 错误负载 ${report.summary.erroneousLoadCount} | 黑洞 ${report.summary.blackHoleCount}（活动 ${report.summary.activeBlackHoleCount}）`
    + ` | 恢复动作 ${report.summary.recoveryActionCount}`,
  );

  out.push(line('端点有效权重'));
  for (const endpoint of report.endpoints) {
    const latest = endpoint.latestReport
      ? `v${endpoint.latestReport.version}@e${endpoint.latestReport.epoch} qps=${endpoint.latestReport.qps ?? '-'} cpu=${endpoint.latestReport.cpu ?? '-'} queue=${endpoint.latestReport.queue ?? '-'}`
      : '无已接受 report';
    out.push(
      `- ${endpoint.backendId}: 连接=${endpoint.connection.status}(epoch ${endpoint.connection.epoch})`
      + ` 有效权重=${endpoint.effective.weight} 份额=${percent(endpoint.effective.share)} [${endpoint.effective.source}]`
      + ` | 朴素错误权重=${endpoint.naive.weight} 份额=${percent(endpoint.naive.share)}`
      + `\n    report: ${latest}`
      + `\n    权重依据: ${endpoint.effective.reason}`,
    );
    if (endpoint.missingMetrics.length > 0) {
      out.push(`    缺失指标: ${endpoint.missingMetrics.join(', ')}`);
    }
    if (endpoint.misroutedRoutes.length > 0) {
      out.push(`    误路由记录: ${endpoint.misroutedRoutes.length} 条（${endpoint.misroutedRoutes.map((r) => `${r.count}次@${r.at}:${r.reason}`).join('; ')}）`);
    }
  }

  out.push(line(`错误负载 (${report.erroneousLoads.length})`));
  if (report.erroneousLoads.length === 0) {
    out.push('- 未发现错误负载');
  }
  for (const item of report.erroneousLoads) {
    out.push(`- [${item.severity}] ${item.code} ${item.backendId ?? ''}${item.version != null ? ` v${item.version}` : ''} @${item.at ?? '-'}`);
    out.push(`    ${item.message}`);
  }

  out.push(line(`黑洞端点 (${report.blackHoles.length})`));
  if (report.blackHoles.length === 0) {
    out.push('- 未发现黑洞端点');
  }
  for (const hole of report.blackHoles) {
    out.push(
      `- ${hole.backendId}: ${hole.active ? '【活动黑洞】' : '【历史窗口，已恢复连接】'} 当前状态=${hole.currentStatus} epoch=${hole.epoch}`
      + ` 有效权重=${hole.effectiveWeight} 朴素份额=${percent(hole.naiveShare)}`
      + ` 路由事件=${hole.routeCount} 误路由=${hole.misroutedRouteCount}`,
    );
    for (const reason of hole.reasons) out.push(`    - ${reason}`);
    for (const route of hole.misroutedRoutes) {
      out.push(`    - 误路由 ${route.count} 次 @${route.at} (${route.reason})`);
    }
  }

  out.push(line(`恢复动作 (${report.recoveryActions.length})`));
  for (const action of report.recoveryActions) {
    out.push(`- ${action.id} [${action.priority}] ${action.title}`);
    out.push(`    ${action.action}`);
  }

  out.push('\n说明: 本工具只消费 JSON 输入并模拟 ORCA report 校验与权重计算，不发起任何 gRPC/网络连接。');
  return `${out.join('\n')}\n`;
}
