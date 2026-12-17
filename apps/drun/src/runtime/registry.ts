import { errorMessage } from '@/common/errors';
import { BackendType, type RuntimeBackend } from '@/runtime/backend';

/** Platform-specific auto-selection priority. */
export function platformPriority(platform: NodeJS.Platform = process.platform): BackendType[] {
  switch (platform) {
    case 'linux':
      return [BackendType.Firecracker, BackendType.Docker, BackendType.Sandbox];
    case 'darwin':
      return [BackendType.VZ, BackendType.Docker, BackendType.Sandbox];
    default:
      return [BackendType.Docker, BackendType.Sandbox];
  }
}

/** Holds the available runtime backends and selects one. */
export class Registry {
  private readonly backends = new Map<BackendType, RuntimeBackend>();
  private preferred: BackendType | '' = '';

  register(type: BackendType, backend: RuntimeBackend): void {
    this.backends.set(type, backend);
  }

  unregister(type: BackendType): void {
    this.backends.delete(type);
  }

  get(type: BackendType): RuntimeBackend | undefined {
    return this.backends.get(type);
  }

  async getOrError(type: BackendType): Promise<RuntimeBackend> {
    const backend = this.backends.get(type);
    if (!backend) {
      throw new Error(`backend "${type}" not registered`);
    }
    if (!(await backend.available())) {
      throw new Error(`backend "${type}" is not available on this system`);
    }
    return backend;
  }

  setPreferred(type: BackendType): void {
    this.preferred = type;
  }

  /**
   * The preferred backend when set and available, then the platform priority
   * (Linux: Firecracker > Docker > Sandbox, macOS: VZ > Docker > Sandbox, other: Docker >
   * Sandbox), then any available backend.
   */
  async autoSelect(_signal?: AbortSignal, platform: NodeJS.Platform = process.platform): Promise<RuntimeBackend> {
    if (this.preferred !== '') {
      const backend = this.backends.get(this.preferred);
      if (backend && (await backend.available())) {
        return backend;
      }
    }

    for (const type of platformPriority(platform)) {
      const backend = this.backends.get(type);
      if (backend && (await backend.available())) {
        return backend;
      }
    }

    for (const backend of this.backends.values()) {
      if (await backend.available()) {
        return backend;
      }
    }

    throw new Error('no available runtime backend found');
  }

  list(): BackendType[] {
    return [...this.backends.keys()];
  }

  async listAvailable(): Promise<BackendType[]> {
    const types: BackendType[] = [];
    for (const [type, backend] of this.backends) {
      if (await backend.available()) {
        types.push(type);
      }
    }
    return types;
  }

  async close(): Promise<void> {
    const errors: string[] = [];
    for (const backend of this.backends.values()) {
      try {
        await backend.close();
      } catch (err) {
        errors.push(errorMessage(err));
      }
    }
    if (errors.length > 0) {
      throw new Error(`errors closing backends: [${errors.join(' ')}]`);
    }
  }
}
