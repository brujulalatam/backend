import { Injectable } from '@nestjs/common';
import type { DockerClient } from '@/runtime/docker-client';
import { DepsManager, loadDepsState, validateDepsConfig, type DepsConfig, type DepsState } from '@/container/deps';
import { ExecHandler, type ExecClient } from '@/container/exec';
import { HealthChecker, type HealthClient } from '@/container/health';
import {
  Lifecycle,
  parseCpus,
  parseMemory,
  parsePortBinding,
  type LifecycleClient,
  type ParsedPortBinding,
} from '@/container/lifecycle';
import { NetworkManager, parseNetworkMode, type NetworkClient, type NetworkMode } from '@/container/network';
import { Pool } from '@/container/pool';
import { ProcessManager, type ProcessClient } from '@/container/process';
import { SignalForwarder, signalNameToNumber, signalNumberToName, type SignalClient } from '@/container/signals';

/** Nest facade of the `container` package: lifecycle, exec, deps sync, health, networks, pool, signals. */
@Injectable()
export class ContainerService {
  newLifecycle(client: LifecycleClient | null | undefined): Lifecycle {
    return new Lifecycle(client);
  }

  newExecHandler(client: ExecClient | null | undefined): ExecHandler {
    return new ExecHandler(client);
  }

  newDepsManager(client: ExecClient | null | undefined): DepsManager {
    return new DepsManager(client);
  }

  validateDepsConfig(cfg: DepsConfig | null | undefined): void {
    validateDepsConfig(cfg);
  }

  loadDepsState(path: string): DepsState {
    return loadDepsState(path);
  }

  newHealthChecker(client: HealthClient | null | undefined): HealthChecker {
    return new HealthChecker(client);
  }

  newNetworkManager(client: NetworkClient | null | undefined): NetworkManager {
    return new NetworkManager(client);
  }

  parseNetworkMode(mode: string): NetworkMode {
    return parseNetworkMode(mode);
  }

  newPool(client?: DockerClient | null): Pool {
    return new Pool(client);
  }

  newProcessManager(client: ProcessClient | null | undefined): ProcessManager {
    return new ProcessManager(client);
  }

  newSignalForwarder(client: SignalClient | null | undefined): SignalForwarder {
    return new SignalForwarder(client);
  }

  signalNameToNumber(name: string): number {
    return signalNameToNumber(name);
  }

  signalNumberToName(sig: number): string {
    return signalNumberToName(sig);
  }

  parsePortBinding(port: string): ParsedPortBinding {
    return parsePortBinding(port);
  }

  parseMemory(value: string): number {
    return parseMemory(value);
  }

  parseCpus(value: string): number {
    return parseCpus(value);
  }
}
