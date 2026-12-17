import {
  InstanceStatus,
  type BackendType,
  type ExecResult,
  type InstanceInfo,
  type RuntimeBackend,
} from '@/runtime/backend';

/** Port of the Go tests' `mockBackend`. */
export class MockBackend implements RuntimeBackend {
  closed = false;

  constructor(
    private readonly backendName: string,
    private readonly backendType: BackendType,
    private readonly isAvailable: boolean,
  ) {}

  name(): string {
    return this.backendName;
  }

  type(): BackendType {
    return this.backendType;
  }

  available(): Promise<boolean> {
    return Promise.resolve(this.isAvailable);
  }

  create(): Promise<string> {
    return Promise.resolve('mock-instance-id');
  }

  start(): Promise<void> {
    return Promise.resolve();
  }

  stop(): Promise<void> {
    return Promise.resolve();
  }

  remove(): Promise<void> {
    return Promise.resolve();
  }

  inspect(id: string): Promise<InstanceInfo> {
    return Promise.resolve({ id, name: 'mock-instance', status: InstanceStatus.Running });
  }

  exec(): Promise<ExecResult> {
    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
  }

  execInteractive(): Promise<void> {
    return Promise.resolve();
  }

  pullImage(): Promise<void> {
    return Promise.resolve();
  }

  hasImage(): Promise<boolean> {
    return Promise.resolve(true);
  }

  close(): Promise<void> {
    this.closed = true;
    return Promise.resolve();
  }
}

export function newMockBackend(name: string, type: BackendType, available: boolean): MockBackend {
  return new MockBackend(name, type, available);
}
