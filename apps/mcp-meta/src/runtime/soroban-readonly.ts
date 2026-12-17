import type { Context } from '@/common/context';
import type { Logger } from '@/common/logger';
import { InstanceState, unixNano, type Instance, type InstanceSpec, type InstanceStatus, type InterPodHandler, type Runtime } from '@/runtime/runtime';

/** Read-only Soroban contract calls through simulateTransaction (Go: SorobanReadonlyRuntime). */
export class SorobanReadonlyRuntime implements Runtime {
  private readonly instances = new Map<string, SorobanInstance>();

  constructor(private readonly logger: Logger) {}

  name(): string {
    return 'soroban';
  }

  async spawn(_ctx: Context, spec: InstanceSpec): Promise<Instance> {
    if (!spec.podSpec) throw new Error('PodSpec is required');
    const rpcURL = spec.env?.STELLAR_RPC_URL || process.env.STELLAR_RPC_URL || '';
    if (rpcURL === '') throw new Error('STELLAR_RPC_URL not set');
    const contractID = spec.env?.TOOL_REGISTRY_CONTRACT_ID || process.env.TOOL_REGISTRY_CONTRACT_ID || '';
    if (contractID === '') throw new Error('TOOL_REGISTRY_CONTRACT_ID not set');
    const inst = new SorobanInstance(
      `soroban-${spec.name}-${unixNano()}`,
      spec.name,
      rpcURL,
      contractID,
      this.logger.with({ instance: spec.name, contract: contractID }),
    );
    this.instances.set(inst.id(), inst);
    this.logger.info('soroban instance spawned', { name: spec.name, contract: contractID });
    return inst;
  }

  async close(): Promise<void> {
    for (const inst of this.instances.values()) inst.markStopped();
  }
}

interface SorobanArg {
  type: 'symbol' | 'address' | 'string';
  value: string;
}

export class SorobanInstance implements Instance {
  private state = InstanceState.Running;
  private readonly startedAt = new Date();
  private callCount = 0;
  private lastError = '';

  constructor(
    private readonly instanceId: string,
    private readonly instanceName: string,
    private readonly rpcURL: string,
    private readonly contractID: string,
    private readonly logger: Logger,
  ) {}

  id(): string {
    return this.instanceId;
  }

  name(): string {
    return this.instanceName;
  }

  setInterPodHandler(_handler: InterPodHandler): void {
    // Soroban instances never call other pods.
  }

  markStopped(): void {
    this.state = InstanceState.Stopped;
  }

  status(): InstanceStatus {
    return {
      id: this.instanceId,
      name: this.instanceName,
      state: this.state,
      pid: 0,
      address: '',
      startedAt: this.startedAt,
      callCount: this.callCount,
      lastError: this.lastError,
    };
  }

  async stop(_ctx: Context): Promise<void> {
    this.state = InstanceState.Stopped;
  }

  async call(ctx: Context, method: string, params?: unknown): Promise<unknown> {
    this.callCount++;
    const args = params !== null && typeof params === 'object' && !Array.isArray(params) ? (params as Record<string, unknown>) : undefined;
    this.logger.debug('soroban call', { method, args: params === undefined ? '' : JSON.stringify(params) });
    try {
      switch (method) {
        case 'list_active':
        case 'list_active_full':
          return await this.invokeContract(ctx, method, []);
        case 'get_tool': {
          const handle = typeof args?.handle === 'string' ? args.handle : '';
          if (handle === '') throw new Error("get_tool requires 'handle' argument");
          return await this.invokeContract(ctx, method, [{ type: 'symbol', value: handle }]);
        }
        case 'get_rep': {
          const agent = typeof args?.agent === 'string' ? args.agent : '';
          if (agent === '') throw new Error("get_rep requires 'agent' argument");
          return await this.invokeContract(ctx, method, [{ type: 'address', value: agent }]);
        }
        default:
          throw new UnknownMethodError(`unknown soroban method: ${method}`);
      }
    } catch (err) {
      // Argument and unknown-method errors are returned before lastError is recorded, as in Go.
      if (!(err instanceof UnknownMethodError) && !/requires '/.test((err as Error).message)) {
        this.lastError = (err as Error).message;
      }
      throw err;
    }
  }

  private async invokeContract(ctx: Context, fnName: string, args: SorobanArg[]): Promise<unknown> {
    const scArgs = args.map((a) => ({ type: a.type, value: a.value }));
    const rpcReq = {
      jsonrpc: '2.0',
      id: Number(unixNano()),
      method: 'simulateTransaction',
      params: { transaction: buildMinimalInvokeTx(this.contractID, fnName, scArgs) },
    };
    let respBody: string;
    try {
      const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(30_000)]);
      const resp = await fetch(this.rpcURL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(rpcReq),
        signal,
      });
      respBody = await resp.text();
    } catch (err) {
      throw new Error(`soroban rpc call: ${(err as Error).message}`, { cause: err });
    }
    let rpcResp: { result?: { results?: { xdr?: string }[]; error?: string }; error?: { message?: string } | null };
    try {
      rpcResp = JSON.parse(respBody);
    } catch (err) {
      throw new Error(`parse response: ${(err as Error).message} (body: ${respBody})`, { cause: err });
    }
    if (rpcResp.error) throw new Error(`rpc error: ${rpcResp.error.message ?? ''}`);
    if (rpcResp.result?.error) throw new Error(`simulate error: ${rpcResp.result.error}`);
    // The raw simulate response is returned as-is; callers decode the XDR.
    return JSON.parse(respBody);
  }
}

class UnknownMethodError extends Error {}

/**
 * Placeholder kept from the Go server: a full implementation would build the XDR envelope with the Stellar SDK.
 * Until mcp-meta becomes the primary call path, it returns an empty string.
 */
export function buildMinimalInvokeTx(_contractID: string, _fnName: string, _args: unknown[]): string {
  return '';
}
