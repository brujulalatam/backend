import { Injectable } from '@nestjs/common';
import {
  Baseline,
  DiffDisplay,
  Differ,
  DiffResult,
  diffEnvVars,
  diffFiles,
  diffPackages,
  diffTools,
  type EnvChange,
  type FileChange,
  type FileInfo,
  type PackageChange,
  type PackageInfo,
  type ToolChange,
  type ToolInfo,
} from '@/diff/differ';
import type { DockerClient } from '@/runtime/docker-client';

/** Nest facade of the `diff` package. */
@Injectable()
export class DiffService {
  newDiffer(client: DockerClient | null): Differ {
    return new Differ(client);
  }

  newDiffResult(): DiffResult {
    return new DiffResult();
  }

  newBaseline(): Baseline {
    return new Baseline();
  }

  newDiffDisplay(): DiffDisplay {
    return new DiffDisplay();
  }

  diffPackages(baseline: readonly PackageInfo[], current: readonly PackageInfo[]): PackageChange[] {
    return diffPackages(baseline, current);
  }

  diffEnvVars(baseline: Readonly<Record<string, string>>, current: Readonly<Record<string, string>>): EnvChange[] {
    return diffEnvVars(baseline, current);
  }

  diffFiles(baseline: readonly FileInfo[], current: readonly FileInfo[]): FileChange[] {
    return diffFiles(baseline, current);
  }

  diffTools(baseline: readonly ToolInfo[], current: readonly ToolInfo[]): ToolChange[] {
    return diffTools(baseline, current);
  }
}
