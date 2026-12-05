# grpc-load-reporting-state-validator

基于 Node.js 24.16.0 的 ORCA 风格 gRPC 负载上报验证器。它消费离线 JSON 输入（backend ID、report 版本、QPS、CPU、队列、连接状态、routing 事件），用状态机复现并修正三类典型故障：

- **旧 report 被继续使用**：backend 重连后重放旧世代 report，代理没有 epoch/版本/TTL 围栏，仍按旧 QPS 分配流量。
- **乱序/重复 report**：`version` 回退或重复到达时覆盖较新状态。
- **缺失数据被当成零负载**：新 backend 没有 report（或字段为 `null`），朴素实现零填充 → 压力 0 → 权重被放大 → 流量洪峰；断连端点仍被路由则形成**黑洞**。

工具输出每个端点的**有效权重与份额**、**错误负载清单**、**黑洞端点**和**恢复动作**，并同时给出“朴素错误实现”的权重/份额作为对照。

> **边界声明：本项目不建立任何真实 gRPC 连接，不连接 ORCA 服务、不发起网络请求。** 它是一个确定性的离线状态机/策略验证工具：输入是日志式 JSON，权重公式是可测试的验证策略（不是 grpc-go/grpc-java 内置 `weighted_round_robin` 的逐行实现）。零第三方依赖，仅使用 Node.js 内置模块与 `node:test`。

## 环境

- Node.js `v24.16.0`（已在该版本验证；`package.json` 声明 `engines.node >=24.16.0`，`.nvmrc` 固定 `24.16.0`）
- 无需 `npm install`（无依赖）

```bash
node --version   # v24.16.0
```

## 快速开始

```bash
# 运行全部测试（任务要求的验证命令）
node --test
# 或
npm test

# 用内置故事场景运行分析（人类可读中文报告）
node src/cli.js examples/scenario.json
npm run analyze

# 输出结构化 JSON（可重定向/接 CI）
node src/cli.js examples/scenario.json --json
npm run analyze:json

# CI 门禁：存在活动黑洞端点时退出码为 1
node src/cli.js examples/scenario.json --check
```

示例场景的结构化结果已生成在 `artifacts/orca-scenario-report.json`。

## 输入格式

CLI 接受一个 JSON 文件。推荐使用按到达顺序排列的 `items` 时间线；也支持 `reports` + `events` 两个数组（reports 先于 events 处理）。

```jsonc
{
  "name": "场景名",
  "now": 1733408412000,          // 快照评估时刻（毫秒 epoch），用于 TTL 判定
  "policy": {
    "reportTtlMs": 5000,         // generatedAt 距接收/快照时刻超过该值即过期
    "sensitivity": 2,            // 权重公式 w = base / (1 + sensitivity * pressure)
    "naiveEpsilon": 0.05,        // 朴素反负载公式的分母下限，暴露零负载放大
    "metricWeights": { "qps": 0.35, "cpu": 0.45, "queue": 0.2 }
  },
  "endpoints": [                 // 可选；未声明但出现在 items 中的 backend 会自动创建
    { "backendId": "be-a", "baseWeight": 1, "qpsCapacity": 1000, "queueCapacity": 100 }
  ],
  "items": [
    { "kind": "event", "type": "connect",    "backendId": "be-a", "at": 1733408400000, "epoch": 1 },
    { "kind": "event", "type": "reconnect",  "backendId": "be-a", "at": 1733408409000, "epoch": 2 },
    { "kind": "event", "type": "disconnect", "backendId": "be-dead", "at": 1733408411000 },
    { "kind": "event", "type": "route", "backendId": "be-new", "at": 1733408411200, "count": 200 },
    {
      "kind": "report", "backendId": "be-a", "version": 5, "epoch": 1,
      "generatedAt": 1733408404500, "receivedAt": 1733408409600,
      "qps": 980, "cpu": 0.93, "queue": 95
    }
  ]
}
```

字段说明：

- report：`backendId`、`version`（非负整数，同 epoch 单调）、`epoch`（连接世代，可选，缺省取当前连接 epoch）、`generatedAt`/`receivedAt`、`qps`/`cpu`/`queue`（数字或 `null`/缺省）。
- event 连接状态：`connect`/`connected`（→ `connected`）、`reconnect`/`reconnected`（递增 epoch、清空 report 游标，状态 `reconnecting`）、`disconnect`/`disconnected`（→ `disconnected`）。
- routing 事件：`route`/`routing`，含 `count`（次数）或 `volume`（流量量）；引擎会按事件时刻的连接状态与 report 新鲜度判定是否误路由。
- 时间戳均为毫秒；`items` 数组顺序即到达顺序，乱序测试通过在同一 epoch 内先给高版本再给低版本构造。

## 校验与权重规则

1. **世代围栏（epoch fencing）**：`reconnect`/带更大 epoch 的 `connect` 切换连接世代并清空该端点最新 report；`report.epoch < 当前 epoch` 一律拒绝（`OLD_EPOCH_REPORT`），旧重放即使版本号相同也不会生效。
2. **版本游标（version ordering）**：每个 `(backendId, epoch)` 维护 `maxVersion` 与已见版本集合；重复版本 → `REPORT_DUPLICATE`，更低版本 → `REPORT_OUT_OF_ORDER`，非法版本 → `INVALID_VERSION`；被拒绝的 report 不推进游标。
3. **TTL 新鲜度**：`receivedAt - generatedAt > reportTtlMs` → `STALE_REPORT`；快照时刻 `now - generatedAt > TTL` → 该 report 不再用于权重（`REPORT_EXPIRED_AT_NOW`）。
4. **缺失指标不等于零负载**：`qps/cpu/queue` 按容量归一化（`cpu` 本身在 0–1；`qps/qpsCapacity`、`queue/queueCapacity` 截断到 0–1），按 `metricWeights` 加权。缺失字段从加权中剔除并**重新归一化权重**；全部缺失或无 report 时压力为 `null`，走回退。
5. **有效权重**：
   - 连接状态非 `connected` → `effective.weight = 0`（连接门禁，防止黑洞）；
   - 已连接但无新鲜可用 report → 回退 `baseWeight`（`fallback_no_report` / `fallback_report_expired` / `fallback_missing_all_metrics`）；
   - 有有效压力 `p` → `weight = baseWeight / (1 + sensitivity * p)`，低负载权重更高但**有上界**（零负载 = `baseWeight`，不会趋向无穷）。
6. **朴素对照模型**：模拟有缺陷的代理——不校验 epoch/版本/TTL、最后到达的 report 直接生效、缺失指标零填充、忽略连接状态，并用 `base / (epsilon + pressure)` 反负载公式。零负载端点权重被放大到 `base/epsilon = 20`，用于量化误分配。
7. **份额**：有效/朴素权重分别归一化为流量份额；routing 事件按时间线回放，非 `connected` 窗口的 `route` 记为 `misroutedRoutes`。

## 输出

- 人类报告（默认）包含四个部分：端点有效权重（含朴素对照、report 摘要、权重依据、误路由）、`错误负载 (N)`、`黑洞端点 (N)`、`恢复动作 (N)`。
- `--json` 输出完整对象：`summary`、`allocation.effective` / `allocation.naiveBuggy`、`endpoints[]`、`erroneousLoads[]`、`blackHoles[]`、`recoveryActions[]`、`issues[]`。
- `blackHoles[]`：当前非 connected 且（朴素权重恒正或存在路由事件）的端点为 `active: true`；曾在重连窗口被路由但现已恢复的端点为 `active: false` 并附 `misroutedRoutes` 证据。
- `recoveryActions[]`：按 P1/P2 排序、带稳定 `R<n>` ID，覆盖 epoch 隔离、TTL、版本游标、指标校验、首份 report 请求、黑洞摘除、连接状态门禁、回归测试。
- 退出码：分析成功 `0`；`--check` 且存在活动黑洞 `1`；输入文件不可读/JSON 非法/参数缺失 `2`。

## 测试覆盖（`node --test`，27 个用例）

| 要求场景 | 测试文件 | 覆盖点 |
| --- | --- | --- |
| report 乱序 | `test/report-order.test.js` | v5→v3→v5→v6：低版本拒绝、重复拒绝、游标按 epoch 隔离、非法版本 |
| backend 重启 | `test/restart.test.js` | reconnect 递增 epoch、旧世代重放拒绝、旧 report TTL 过期、恢复后新 report 生效、无 report 时 baseWeight 回退、断连黑洞 |
| 缺失指标 | `test/missing-metrics.test.js` | 无 report、全 `null`、部分缺失重归一化、快照过期回退、`undefined` 不抛错 |
| 权重数学 | `test/weights.test.js` | 归一化、加权、有界单调、朴素零填充放大、份额归一化 |
| 端到端/CLI | `test/scenario.test.js` | 内置场景全部病理码、黑洞、动作、份额约束、`--json`/默认输出/`--check`/缺文件退出码 |

## 项目结构

```
package.json            # ESM、npm scripts、engines
.nvmrc                  # 24.16.0
src/
  weights.js            # 归一化/压力/有效权重/朴素权重/份额
  engine.js             # 时间线状态机：report 校验、事件处理、快照、黑洞与恢复动作
  format.js             # 中文人类可读报告
  cli.js                # 命令行入口（--json / --check）
  index.js              # 库导出
examples/
  scenario.json         # 完整故事线输入（be-a 重连旧 report、be-new 无报告、be-dead 断连、be-partial 缺指标）
test/
  weights.test.js
  report-order.test.js
  restart.test.js
  missing-metrics.test.js
  scenario.test.js
artifacts/
  orca-scenario-report.json  # 示例场景的 --json 输出（验证产物）
README.md
```

## 与真实 gRPC/ORCA 的关系

ORCA（Open Request Cost Aggregation）报告通常携带 `cpu_utilization`、`mem_utilization` 与自定义 `utilization` map；gRPC 的负载感知加权轮询会消费这些报告更新子通道权重。本工具把 QPS/CPU/队列抽象为可归一化的负载压力，并显式建模“报告世代/版本/新鲜度/缺失值/连接状态”这些在真实代理中同样存在的失效维度，用于在不连接真实 gRPC 的情况下验证裁决逻辑与运维动作。若要对接真实 ORCA 流，可将 `src/engine.js` 的输入适配层替换为 gRPC 客户端的 `OrcaLoadReport` 回调，核心校验/权重/动作规则可直接复用。
