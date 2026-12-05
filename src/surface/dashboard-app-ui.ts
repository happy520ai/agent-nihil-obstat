import type { DashboardSnapshot } from './dashboard-data.ts';
import { renderDashboard } from './dashboard-ui.ts';

const HISTORY_PERFORMANCE = {
  probeHotP95Ms: { bitchain: 0.751, sqlite: 4.995, localProjected: 26.481, distributedQuorum: 56.083, distributedCommitted: 64.47 },
  slowNodeP95Ms: { baseline: 216.28, optimized: 16.03, samplesPerArm: 8, measuredAt: '2026-11-26' },
  leaderFailoverRtoMs: 2050.058,
  replicaCatchupMs: 659.707,
  normalThroughputPerSecond: 700.196,
  faultThroughputPerSecond: 0.986,
  source: ['docs/evidence/distributed-probe-benchmark.md', 'docs/evidence/probe-lifecycle-benchmark.md', 'docs/evidence/ha-recovery-benchmark.md'],
  limitation: '历史本机基准，不是当前实时采样，不代表生产 SLA；不同夹具/负载不可直接比较。',
} as const;

function escapeScriptJson(value: unknown): string {
  return JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('&', '\\u0026').replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
}

/** Render the shared dashboard using a host resource bridge instead of same-origin HTTP/SSE. */
export function renderDashboardApp(snapshot: DashboardSnapshot, clientScript: string): string {
  const escapedPerformance = escapeScriptJson(HISTORY_PERFORMANCE);
  const combinedScript = `window.__ANO_HISTORY_PERFORMANCE__=${escapedPerformance};\n${clientScript}`;
  const body = renderDashboard(snapshot, { mode: 'mcp-app', clientScript: combinedScript });
  if (combinedScript.includes('src="/dashboard-client.js"') || combinedScript.includes('new EventSource(') || combinedScript.includes('fetch(')) {
    throw new Error('MCP App dashboard must not depend on HTTP or SSE');
  }
  return body;
}
