import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

/** Process-wide Prometheus registry (Go: promauto on the default registerer). */
export const metricsRegistry = new Registry();
collectDefaultMetrics({ register: metricsRegistry });

export const ToolCallsTotal = new Counter({
  name: 'mcp_tool_calls_total',
  help: 'Total tool calls by tool name and status',
  labelNames: ['tool', 'status'] as const,
  registers: [metricsRegistry],
});

export const ToolCallDuration = new Histogram({
  name: 'mcp_tool_call_duration_seconds',
  help: 'Tool call duration in seconds',
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
  labelNames: ['tool'] as const,
  registers: [metricsRegistry],
});

export const PodSpawnsTotal = new Counter({
  name: 'mcp_pod_spawns_total',
  help: 'Total pod spawn events',
  labelNames: ['pod'] as const,
  registers: [metricsRegistry],
});

export const PodPoolSize = new Gauge({
  name: 'mcp_pod_pool_size',
  help: 'Current number of pods in pool',
  labelNames: ['pod'] as const,
  registers: [metricsRegistry],
});

export const PodPendingRequests = new Gauge({
  name: 'mcp_pod_pending_requests',
  help: 'Current pending request count per pool',
  labelNames: ['pod'] as const,
  registers: [metricsRegistry],
});

export const CircuitBreakerState = new Gauge({
  name: 'mcp_circuit_breaker_state',
  help: 'Circuit breaker state (0=closed, 1=half-open, 2=open)',
  labelNames: ['pod'] as const,
  registers: [metricsRegistry],
});

export const RetryTotal = new Counter({
  name: 'mcp_retry_total',
  help: 'Total retry attempts by tool and attempt number',
  labelNames: ['tool', 'attempt'] as const,
  registers: [metricsRegistry],
});
