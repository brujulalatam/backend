/** A2A protocol types (Go: internal/a2a/types.go). Field order follows the Go structs so JSON matches. */
export interface AgentCard {
  name: string;
  description: string;
  url: string;
  version: string;
  protocolVersion?: string;
  provider?: Provider;
  documentationUrl?: string;
  capabilities?: Capabilities;
  authentication?: Authentication;
  defaultInputModes: string[] | null;
  defaultOutputModes: string[] | null;
  skills: Skill[] | null;
}

export interface Provider {
  organization: string;
  url?: string;
}

export interface Capabilities {
  streaming?: boolean;
  pushNotifications?: boolean;
  stateTransitionHistory?: boolean;
}

export interface Authentication {
  schemes: AuthSchemeInfo[] | null;
}

export interface AuthSchemeInfo {
  scheme: string;
  bearerFormat?: string;
  description?: string;
}

export interface Skill {
  id: string;
  name: string;
  description: string;
  tags?: string[];
  examples?: string[];
  inputModes?: string[];
  outputModes?: string[];
}

export enum TaskState {
  Submitted = 'submitted',
  Working = 'working',
  InputRequired = 'input-required',
  Completed = 'completed',
  Failed = 'failed',
  Canceled = 'canceled',
}

export function isTerminal(s: TaskState): boolean {
  return s === TaskState.Completed || s === TaskState.Failed || s === TaskState.Canceled;
}

export interface Part {
  kind: string;
  text?: string;
  mimeType?: string;
  data?: unknown;
}

export interface Message {
  role: string;
  parts: Part[] | null;
  messageId?: string;
}

export interface TaskStatus {
  state: TaskState;
  message?: Message;
  timestamp: string;
}

export interface Artifact {
  id: string;
  name?: string;
  parts: Part[] | null;
}

export interface Task {
  id: string;
  contextId: string;
  status: TaskStatus;
  artifacts?: Artifact[];
  history?: Message[];
  metadata?: Record<string, unknown>;
}

/** Go's time.Now().UTC().Format(time.RFC3339): second precision, "Z" suffix. */
export function rfc3339(date: Date = new Date()): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** Serializes a part in Go field order with omitempty semantics. */
export function partToJSON(p: Part): Record<string, unknown> {
  const out: Record<string, unknown> = { kind: p.kind };
  if (p.text) out.text = p.text;
  if (p.mimeType) out.mimeType = p.mimeType;
  if (p.data !== undefined && p.data !== null) out.data = p.data;
  return out;
}

export function messageToJSON(m: Message): Record<string, unknown> {
  const out: Record<string, unknown> = { role: m.role, parts: m.parts ? m.parts.map(partToJSON) : null };
  if (m.messageId) out.messageId = m.messageId;
  return out;
}

/** Serializes a task exactly like encoding/json on the Go struct. */
export function taskToJSON(t: Task): Record<string, unknown> {
  const status: Record<string, unknown> = { state: t.status.state };
  if (t.status.message) status.message = messageToJSON(t.status.message);
  status.timestamp = t.status.timestamp;
  const out: Record<string, unknown> = { id: t.id, contextId: t.contextId, status };
  if (t.artifacts && t.artifacts.length > 0) {
    out.artifacts = t.artifacts.map((a) => {
      const art: Record<string, unknown> = { id: a.id };
      if (a.name) art.name = a.name;
      art.parts = a.parts ? a.parts.map(partToJSON) : null;
      return art;
    });
  }
  if (t.history && t.history.length > 0) out.history = t.history.map(messageToJSON);
  if (t.metadata && Object.keys(t.metadata).length > 0) out.metadata = t.metadata;
  return out;
}

/** Deep copy (the Go store hands out copies). */
export function cloneTask(t: Task): Task {
  return structuredClone(t);
}
