import { Injectable } from '@nestjs/common';
import { wrapError } from '@/common/errors';
import { BackendType, type RuntimeBackend } from '@/runtime/backend';
import { newClient, type ClientOptions, type RuntimeClient } from '@/runtime/client';
import { Detector, type DetectOptions, type Runtime } from '@/runtime/detect';
import { newDockerBackend } from '@/runtime/docker/backend';
import { newFirecrackerBackend } from '@/runtime/firecracker/backend';
import { Registry } from '@/runtime/registry';
import { SandboxBackend } from '@/runtime/sandbox/backend';
import { newVZBackend } from '@/runtime/vz/backend';

/** Backend constructors used by `RuntimeService`; replaceable in tests. */
export interface BackendFactories {
  docker(signal?: AbortSignal): Promise<RuntimeBackend>;
  sandbox(): RuntimeBackend;
  /** Throws when VZ is not supported on this platform. */
  vz(): RuntimeBackend;
  /** Throws when Firecracker is not supported on this platform. */
  firecracker(): RuntimeBackend;
}

export const defaultBackendFactories: BackendFactories = {
  docker: (signal) => newDockerBackend('', signal),
  sandbox: () => new SandboxBackend(''),
  vz: () => newVZBackend(),
  firecracker: () => newFirecrackerBackend(''),
};

/**
 * Runtime access for the CLI (Go `internal/runtime` + the backend selection of `cli/root.go`):
 * runtime detection, Docker clients and the backend registry.
 */
@Injectable()
export class RuntimeService {
  /** Platform used for backend selection (overridable in tests). */
  platform: NodeJS.Platform = process.platform;
  /** Backend constructors (overridable in tests). */
  factories: BackendFactories = defaultBackendFactories;

  newDetector(options?: DetectOptions): Detector {
    return new Detector(options);
  }

  /** Detects a Docker endpoint; throws `RuntimeNotFoundError` when there is none. */
  detect(options?: DetectOptions, signal?: AbortSignal): Promise<Runtime> {
    return this.newDetector(options).detect(signal);
  }

  /** Like `detect`, but resolves `undefined` instead of throwing (Go's `initializeContext`). */
  async tryDetect(options?: DetectOptions, signal?: AbortSignal): Promise<Runtime | undefined> {
    try {
      return await this.detect(options, signal);
    } catch {
      return undefined;
    }
  }

  /** `runtime.NewClient`: detects (unless `options.runtime` is set), connects and pings. */
  newClient(options: ClientOptions = {}, signal?: AbortSignal): Promise<RuntimeClient> {
    return newClient(options, signal);
  }

  /** Go `AppContext.NewClient`: a client for the detected runtime, or "no container runtime available". */
  newClientForRuntime(runtime: Runtime | undefined, signal?: AbortSignal): Promise<RuntimeClient> {
    if (!runtime) {
      return Promise.reject(new Error('no container runtime available'));
    }
    return newClient({ runtime }, signal);
  }

  newRegistry(): Registry {
    return new Registry();
  }

  /**
   * Go `AppContext.NewBackend`: the backend named by `--runtime` (`runtimeFlag`), or the best
   * available one (Linux: Firecracker > Docker > Sandbox, macOS: VZ > Docker > Sandbox, other:
   * Docker > Sandbox).
   */
  async newBackend(runtimeFlag: BackendType | string = '', signal?: AbortSignal): Promise<RuntimeBackend> {
    const registry = this.newRegistry();

    let dockerBackend: RuntimeBackend | undefined;
    try {
      dockerBackend = await this.factories.docker(signal);
    } catch {
      dockerBackend = undefined;
    }
    if (dockerBackend && (await dockerBackend.available())) {
      registry.register(BackendType.Docker, dockerBackend);
    }

    registry.register(BackendType.Sandbox, this.factories.sandbox());

    await this.registerPlatformBackend(registry);

    if (runtimeFlag !== '') {
      const backendType = runtimeFlag as BackendType;
      let backend: RuntimeBackend;
      try {
        backend = await registry.getOrError(backendType);
      } catch (err) {
        await registry.close().catch(() => undefined);
        throw wrapError(`runtime ${JSON.stringify(runtimeFlag)} not available`, err);
      }
      if (dockerBackend && backendType !== BackendType.Docker) {
        await dockerBackend.close().catch(() => undefined);
      }
      return backend;
    }

    try {
      return await registry.autoSelect(signal, this.platform);
    } catch (err) {
      await registry.close().catch(() => undefined);
      throw wrapError('no runtime backend available', err);
    }
  }

  /** Go `AppContext.ListAvailableBackends`: Docker (if it answers), Sandbox, then VZ/Firecracker. */
  async listAvailableBackends(signal?: AbortSignal): Promise<BackendType[]> {
    const available: BackendType[] = [];

    try {
      const dockerBackend = await this.factories.docker(signal);
      if (await dockerBackend.available()) {
        available.push(BackendType.Docker);
      }
      await dockerBackend.close().catch(() => undefined);
    } catch {
      // Docker is not usable.
    }

    available.push(BackendType.Sandbox);

    const platformBackend = this.createPlatformBackend();
    if (platformBackend && (await platformBackend.available())) {
      available.push(platformBackend.type());
    }
    return available;
  }

  private createPlatformBackend(): RuntimeBackend | undefined {
    try {
      switch (this.platform) {
        case 'darwin':
          return this.factories.vz();
        case 'linux':
          return this.factories.firecracker();
        default:
          return undefined;
      }
    } catch {
      return undefined;
    }
  }

  private async registerPlatformBackend(registry: Registry): Promise<void> {
    const backend = this.createPlatformBackend();
    if (backend && (await backend.available())) {
      registry.register(backend.type(), backend);
    }
  }
}
