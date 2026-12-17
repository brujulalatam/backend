import { TaskState, isTerminal, rfc3339, type Task } from '@/a2a/types';

export class TransitionError extends Error {
  constructor(
    readonly taskId: string,
    readonly from: TaskState,
    readonly to: TaskState,
  ) {
    super(`task store: invalid transition ${from}→${to} for task ${taskId}`);
    this.name = 'TransitionError';
  }
}

const validTransitions: Partial<Record<TaskState, TaskState[]>> = {
  [TaskState.Submitted]: [TaskState.Working, TaskState.Failed, TaskState.Canceled],
  [TaskState.Working]: [TaskState.Completed, TaskState.Failed, TaskState.Canceled, TaskState.InputRequired],
  [TaskState.InputRequired]: [TaskState.Working, TaskState.Failed, TaskState.Canceled],
};

export function isValidTransition(from: TaskState, to: TaskState): boolean {
  return validTransitions[from]?.includes(to) ?? false;
}

export interface TaskStoreConfig {
  /** TTL for terminal tasks in ms (default 1 h). */
  ttl: number;
  /** Eviction interval in ms (default 5 min). */
  cleanupInterval: number;
}

export function defaultTaskStoreConfig(): TaskStoreConfig {
  return { ttl: 60 * 60_000, cleanupInterval: 5 * 60_000 };
}

export interface CostEntry {
  tool: string;
  pod: string;
  cost_stroops: number;
  timestamp: Date;
}

export interface CostLedger {
  context_id: string;
  entries: CostEntry[];
  total_stroops: number;
}

export function costByAgent(ledger: CostLedger): Record<string, number> {
  const m: Record<string, number> = {};
  for (const e of ledger.entries) m[e.pod] = (m[e.pod] ?? 0) + e.cost_stroops;
  return m;
}

export interface TaskStore {
  create(task: Task): void;
  get(taskId: string): Task;
  update(taskId: string, fn: (task: Task) => void): void;
  listByContext(contextId: string): Task[] | null;
  listRecent(limit: number): Task[];
  delete(taskId: string): void;
}

/** Go: a2a.CostReader. */
export interface CostReader {
  getCost(contextID: string): CostLedger | undefined;
}

/** Go: a2a.TenantReader. */
export interface TenantReader {
  getContextTenant(contextID: string): string;
}

interface TaskEntry {
  task: Task;
  completedAt?: number;
}

/** In-memory task store with TTL eviction of terminal tasks, cost ledgers and context→tenant ownership. */
export class MemoryTaskStore implements TaskStore {
  private readonly tasks = new Map<string, TaskEntry>();
  private readonly costs = new Map<string, CostLedger>();
  private readonly tenants = new Map<string, string>();
  private readonly config: TaskStoreConfig;
  private readonly timer: NodeJS.Timeout;

  constructor(cfg: Partial<TaskStoreConfig> = defaultTaskStoreConfig()) {
    const defaults = defaultTaskStoreConfig();
    this.config = {
      ttl: cfg.ttl && cfg.ttl > 0 ? cfg.ttl : defaults.ttl,
      cleanupInterval: cfg.cleanupInterval && cfg.cleanupInterval > 0 ? cfg.cleanupInterval : defaults.cleanupInterval,
    };
    this.timer = setInterval(() => this.evict(), this.config.cleanupInterval);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  create(task: Task): void {
    if (task.id === '') throw new Error('task store: task id is required');
    if (this.tasks.has(task.id)) throw new Error(`task store: task ${task.id} already exists`);
    task.status.timestamp = rfc3339();
    this.tasks.set(task.id, { task });
  }

  get(taskId: string): Task {
    const entry = this.tasks.get(taskId);
    if (!entry) throw new Error(`task store: task ${taskId} not found`);
    return entry.task;
  }

  /** Applies fn and validates the state transition; an invalid one is rolled back. */
  update(taskId: string, fn: (task: Task) => void): void {
    const entry = this.tasks.get(taskId);
    if (!entry) throw new Error(`task store: task ${taskId} not found`);
    const oldState = entry.task.status.state;
    fn(entry.task);
    const newState = entry.task.status.state;
    if (newState !== oldState && !isValidTransition(oldState, newState)) {
      entry.task.status.state = oldState;
      throw new TransitionError(taskId, oldState, newState);
    }
    entry.task.status.timestamp = rfc3339();
    if (isTerminal(newState) && entry.completedAt === undefined) entry.completedAt = Date.now();
  }

  /** null when nothing matches (a nil slice in Go). */
  listByContext(contextId: string): Task[] | null {
    const result = [...this.tasks.values()].filter((e) => e.task.contextId === contextId).map((e) => e.task);
    return result.length > 0 ? result : null;
  }

  listRecent(limit: number): Task[] {
    const tasks = [...this.tasks.values()].map((e) => e.task);
    tasks.sort((a, b) => (a.status.timestamp > b.status.timestamp ? -1 : a.status.timestamp < b.status.timestamp ? 1 : 0));
    return limit > 0 && tasks.length > limit ? tasks.slice(0, limit) : tasks;
  }

  delete(taskId: string): void {
    if (!this.tasks.has(taskId)) throw new Error(`task store: task ${taskId} not found`);
    this.tasks.delete(taskId);
  }

  recordCost(contextID: string, toolFQN: string, podName: string, costStroops: number): void {
    if (contextID === '') return;
    let ledger = this.costs.get(contextID);
    if (!ledger) {
      ledger = { context_id: contextID, entries: [], total_stroops: 0 };
      this.costs.set(contextID, ledger);
    }
    ledger.entries.push({ tool: toolFQN, pod: podName, cost_stroops: costStroops, timestamp: new Date() });
    ledger.total_stroops += costStroops;
  }

  getCost(contextID: string): CostLedger | undefined {
    return this.costs.get(contextID);
  }

  setContextTenant(contextID: string, tenantID: string): void {
    if (contextID === '' || tenantID === '') return;
    this.tenants.set(contextID, tenantID);
  }

  getContextTenant(contextID: string): string {
    return this.tenants.get(contextID) ?? '';
  }

  /** Removes terminal tasks older than the TTL. Public for tests. */
  evict(now = Date.now()): void {
    for (const [id, entry] of this.tasks) {
      if (entry.completedAt !== undefined && now - entry.completedAt > this.config.ttl) this.tasks.delete(id);
    }
  }
}
