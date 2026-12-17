import { randomBytes } from 'node:crypto';
import type { AgentIndex } from '@/a2a/agent-index';
import { MemoryTaskStore, type TaskStore } from '@/a2a/taskstore';
import { TaskState, rfc3339, taskToJSON, type Message, type Part, type Task } from '@/a2a/types';
import type { Context } from '@/common/context';
import { goField } from '@/common/go-json';
import type { Logger } from '@/common/logger';
import { CodeInternalError, CodeInvalidParams, CodeMethodNotFound, JsonRpcError, jsonKind, type Request, type Response } from '@/jsonrpc/jsonrpc';
import { withContextId, type Router } from '@/router/router';

const tenantIdKey = Symbol('tenantId');

export function withTenantId(ctx: Context, tenantID: string): Context {
  return ctx.withValue(tenantIdKey, tenantID);
}

export function tenantIdFromContext(ctx: Context): string {
  return ctx.value<string>(tenantIdKey) ?? '';
}

/** A random 16-byte hex id. */
export function generateId(): string {
  return randomBytes(16).toString('hex');
}

/** Decodes a JSON value into the Go Message struct (unknown fields dropped, wrong types rejected). */
export function decodeMessage(value: unknown, field = 'message'): Message {
  if (value === undefined || value === null) return { role: '', parts: null };
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`json: cannot unmarshal ${jsonKind(value)} into Go struct field .${field} of type a2a.Message`);
  }
  const o = value as Record<string, unknown>;
  const str = (v: unknown, name: string): string => {
    if (v === undefined || v === null) return '';
    if (typeof v !== 'string') throw new Error(`json: cannot unmarshal ${jsonKind(v)} into Go struct field ${name} of type string`);
    return v;
  };
  let parts: Part[] | null = null;
  const rawParts = goField(o, 'parts');
  if (rawParts !== undefined && rawParts !== null) {
    if (!Array.isArray(rawParts)) throw new Error(`json: cannot unmarshal ${jsonKind(rawParts)} into Go struct field Message.message.parts of type []a2a.Part`);
    parts = rawParts.map((p) => {
      if (p === null) return { kind: '' };
      if (typeof p !== 'object' || Array.isArray(p)) throw new Error(`json: cannot unmarshal ${jsonKind(p)} into Go struct field Message.message.parts of type a2a.Part`);
      const po = p as Record<string, unknown>;
      const part: Part = { kind: str(goField(po, 'kind'), 'Part.kind') };
      const text = str(goField(po, 'text'), 'Part.text');
      if (text) part.text = text;
      const mime = str(goField(po, 'mimeType'), 'Part.mimeType');
      if (mime) part.mimeType = mime;
      const data = goField(po, 'data');
      if (data !== undefined && data !== null) part.data = data;
      return part;
    });
  }
  const msg: Message = { role: str(goField(o, 'role'), 'Message.role'), parts };
  const id = str(goField(o, 'messageId'), 'Message.messageId');
  if (id) msg.messageId = id;
  return msg;
}

function decodeParamsObject(params: unknown, goType: string): Record<string, unknown> {
  if (params === undefined) throw new Error('unexpected end of JSON input');
  if (params === null) return {};
  if (typeof params !== 'object' || Array.isArray(params)) {
    throw new Error(`json: cannot unmarshal ${jsonKind(params)} into Go value of type ${goType}`);
  }
  return params as Record<string, unknown>;
}

/** Handles A2A JSON-RPC: message/send, tasks/get, tasks/cancel (Go: a2a.Handler). */
export class A2AHandler {
  constructor(
    readonly store: TaskStore,
    private readonly router: Router,
    readonly index: AgentIndex,
    private readonly logger: Logger,
  ) {}

  async handle(ctx: Context, req: Request): Promise<Response> {
    try {
      const result = await this.dispatch(ctx, req.method, req.params);
      const resp: Response = { jsonrpc: '2.0', id: req.id };
      if (result !== undefined && result !== null) resp.result = result;
      return resp;
    } catch (err) {
      const error = err instanceof JsonRpcError ? err.toJSON() : { code: CodeInternalError, message: (err as Error).message };
      return { jsonrpc: '2.0', id: req.id, error };
    }
  }

  private dispatch(ctx: Context, method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case 'message/send':
        return this.handleMessageSend(ctx, params);
      case 'tasks/get':
        return this.handleTasksGet(ctx, params);
      case 'tasks/cancel':
        return this.handleTasksCancel(ctx, params);
      default:
        return Promise.reject(new JsonRpcError(CodeMethodNotFound, `unknown method: ${method}`));
    }
  }

  private async handleMessageSend(ctx: Context, params: unknown): Promise<unknown> {
    let message: Message;
    let metadata: Record<string, unknown> | undefined;
    let contextIdParam = '';
    try {
      const p = decodeParamsObject(params, 'a2a.SendMessageParams');
      message = decodeMessage(goField(p, 'message'));
      const rawMetadata = goField(p, 'metadata');
      const rawContextId = goField(p, 'contextId');
      if (rawMetadata !== undefined && rawMetadata !== null) {
        if (typeof rawMetadata !== 'object' || Array.isArray(rawMetadata)) {
          throw new Error(`json: cannot unmarshal ${jsonKind(rawMetadata)} into Go struct field SendMessageParams.metadata of type map[string]interface {}`);
        }
        metadata = rawMetadata as Record<string, unknown>;
      }
      if (rawContextId !== undefined && rawContextId !== null) {
        if (typeof rawContextId !== 'string') {
          throw new Error(`json: cannot unmarshal ${jsonKind(rawContextId)} into Go struct field SendMessageParams.contextId of type string`);
        }
        contextIdParam = rawContextId;
      }
    } catch (err) {
      throw new JsonRpcError(CodeInvalidParams, `invalid params: ${(err as Error).message}`);
    }
    if (!message.parts || message.parts.length === 0) {
      throw new JsonRpcError(CodeInvalidParams, 'message must have at least one part');
    }
    const skillID = typeof metadata?.skillId === 'string' ? metadata.skillId : '';
    let toolFQN = '';
    if (skillID !== '') {
      try {
        toolFQN = this.index.resolveSkill(skillID);
      } catch {
        toolFQN = '';
      }
    }
    if (toolFQN === '') {
      const inferred = await this.inferSkill(message);
      try {
        toolFQN = this.index.resolveSkill(inferred);
      } catch (err) {
        throw new JsonRpcError(CodeInvalidParams, `cannot resolve skill: ${(err as Error).message}`);
      }
    }

    const taskID = generateId();
    const contextID = contextIdParam !== '' ? contextIdParam : generateId();
    const task: Task = { id: taskID, contextId: contextID, status: { state: TaskState.Submitted, timestamp: '' }, history: [message] };
    if (metadata) task.metadata = metadata;
    try {
      this.store.create(task);
    } catch (err) {
      throw new JsonRpcError(CodeInternalError, `create task: ${(err as Error).message}`);
    }
    const tenantID = tenantIdFromContext(ctx);
    if (tenantID !== '' && this.store instanceof MemoryTaskStore) this.store.setContextTenant(contextID, tenantID);
    try {
      this.store.update(taskID, (t) => {
        t.status.state = TaskState.Working;
      });
    } catch (err) {
      throw new JsonRpcError(CodeInternalError, `update task: ${(err as Error).message}`);
    }

    const args = buildToolArgs(message);
    const callCtx = withContextId(ctx, contextID);
    this.logger.info('a2a dispatching tool call', { task_id: taskID, context_id: contextID, skill: skillID, tool: toolFQN });
    let result: unknown;
    let callErr: Error | undefined;
    try {
      result = await this.router.callTool(callCtx, toolFQN, args);
    } catch (err) {
      callErr = err as Error;
    }
    if (callErr) {
      this.store.update(taskID, (t) => {
        t.status.state = TaskState.Failed;
        t.status.message = { role: 'agent', parts: [{ kind: 'text', text: callErr!.message }] };
      });
    } else {
      this.store.update(taskID, (t) => {
        t.status.state = TaskState.Completed;
        t.artifacts = [{ id: generateId(), name: 'result', parts: [{ kind: 'text', text: result === undefined ? '' : JSON.stringify(result) }] }];
        t.status.message = { role: 'agent', parts: [{ kind: 'text', text: 'completed' }] };
      });
    }
    let finalTask: Task;
    try {
      finalTask = this.store.get(taskID);
    } catch (err) {
      throw new JsonRpcError(CodeInternalError, `get task: ${(err as Error).message}`);
    }
    return taskToJSON(finalTask);
  }

  private decodeTaskId(params: unknown, goType: string): string {
    let id = '';
    try {
      const p = decodeParamsObject(params, goType);
      const rawId = goField(p, 'id');
      if (rawId !== undefined && rawId !== null) {
        if (typeof rawId !== 'string') throw new Error(`json: cannot unmarshal ${jsonKind(rawId)} into Go struct field ${goType.split('.')[1]}.id of type string`);
        id = rawId;
      }
    } catch (err) {
      throw new JsonRpcError(CodeInvalidParams, `invalid params: ${(err as Error).message}`);
    }
    if (id === '') throw new JsonRpcError(CodeInvalidParams, 'task id is required');
    return id;
  }

  private async handleTasksGet(ctx: Context, params: unknown): Promise<unknown> {
    const id = this.decodeTaskId(params, 'a2a.TasksGetParams');
    let task: Task;
    try {
      task = this.store.get(id);
    } catch (err) {
      throw new JsonRpcError(CodeInternalError, `task not found: ${(err as Error).message}`);
    }
    this.verifyTaskOwnership(ctx, task);
    return taskToJSON(task);
  }

  private async handleTasksCancel(ctx: Context, params: unknown): Promise<unknown> {
    const id = this.decodeTaskId(params, 'a2a.TasksCancelParams');
    let task: Task;
    try {
      task = this.store.get(id);
    } catch (err) {
      throw new JsonRpcError(CodeInternalError, `task not found: ${(err as Error).message}`);
    }
    this.verifyTaskOwnership(ctx, task);
    try {
      this.store.update(id, (t) => {
        t.status.state = TaskState.Canceled;
      });
    } catch (err) {
      throw new JsonRpcError(CodeInternalError, `cancel task: ${(err as Error).message}`);
    }
    return taskToJSON(this.store.get(id));
  }

  private verifyTaskOwnership(ctx: Context, task: Task): void {
    const reqTenant = tenantIdFromContext(ctx);
    if (reqTenant === '') return;
    const reader = this.store as unknown as { getContextTenant?: (id: string) => string };
    if (typeof reader.getContextTenant === 'function') {
      const taskTenant = reader.getContextTenant(task.contextId);
      if (taskTenant !== '' && taskTenant !== reqTenant) throw new JsonRpcError(CodeInvalidParams, 'task not found');
    }
  }

  private async inferSkill(msg: Message): Promise<string> {
    let text = '';
    for (const part of msg.parts ?? []) {
      if (part.kind === 'text' && part.text) text += ' ' + part.text;
    }
    if (text === '') return this.index.anySkill();
    return this.index.classifyIntent(text);
  }
}

/** {"message": text parts joined by "\n", "timestamp": RFC3339} — keys sorted as in a Go map. */
export function buildToolArgs(msg: Message): Record<string, unknown> {
  let text = '';
  for (const part of msg.parts ?? []) {
    if (part.kind === 'text' && part.text) {
      if (text !== '') text += '\n';
      text += part.text;
    }
  }
  return { message: text, timestamp: rfc3339() };
}
