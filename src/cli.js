#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { analyzeScenario } from './engine.js';
import { formatHuman } from './format.js';

function printUsage() {
  console.error('用法: node src/cli.js <input.json> [--json] [--check]');
  console.error('  --json   输出结构化 JSON');
  console.error('  --check  存在活动黑洞端点时以退出码 1 结束（用于 CI）');
}

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const check = args.includes('--check');
const inputPath = args.find((arg) => !arg.startsWith('--'));

if (!inputPath) {
  printUsage();
  process.exit(2);
}

let input;
try {
  input = JSON.parse(await readFile(inputPath, 'utf8'));
} catch (error) {
  console.error(`读取或解析输入文件失败: ${error.message}`);
  process.exit(2);
}

let report;
try {
  report = analyzeScenario(input);
} catch (error) {
  console.error(`分析失败: ${error.message}`);
  process.exit(2);
}

console.log(asJson ? JSON.stringify(report, null, 2) : formatHuman(report));

if (check && report.summary.activeBlackHoleCount > 0) {
  process.exit(1);
}
