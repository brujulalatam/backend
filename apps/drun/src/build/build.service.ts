import { Injectable } from '@nestjs/common';
import type { Config } from '@/config/config';
import { Builder, newBuildOptions, type BuildClient, type BuildOptions } from '@/build/builder';
import { Cache } from '@/build/cache';
import { createBuildContext } from '@/build/context';
import { DockerfileBuilder, generateDockerfile } from '@/build/dockerfile';
import { matchesPattern, parseDockerignore } from '@/build/dockerignore';
import { Graph, newStep, type Step } from '@/build/graph';
import {
  detectPackageManager,
  generateInstallCommand,
  packageManagerString,
  type PackageManager,
} from '@/build/packagemgr';

/** Nest facade of the `build` package: image builds, build cache, Dockerfile generation. */
@Injectable()
export class BuildService {
  /** Opens (or creates) the build cache stored under `<dir>/cache/index.json`. */
  newCache(dir: string): Cache {
    return new Cache(dir);
  }

  newBuilder(client: BuildClient | null | undefined, cache: Cache | null | undefined): Builder {
    return new Builder(client, cache);
  }

  newBuildOptions(): BuildOptions {
    return newBuildOptions();
  }

  generateDockerfile(cfg: Config): string {
    return generateDockerfile(cfg);
  }

  newDockerfileBuilder(): DockerfileBuilder {
    return new DockerfileBuilder();
  }

  createBuildContext(dockerfile: string, projectDir: string): Promise<Buffer> {
    return createBuildContext(dockerfile, projectDir);
  }

  parseDockerignore(projectDir: string): string[] {
    return parseDockerignore(projectDir);
  }

  matchesPattern(path: string, patterns: readonly string[]): boolean {
    return matchesPattern(path, patterns);
  }

  detectPackageManager(image: string): PackageManager {
    return detectPackageManager(image);
  }

  packageManagerString(pm: PackageManager): string {
    return packageManagerString(pm);
  }

  generateInstallCommand(pm: PackageManager, packages: readonly string[]): string {
    return generateInstallCommand(pm, packages);
  }

  newGraph(): Graph {
    return new Graph();
  }

  newStep(name: string, run: string): Step {
    return newStep(name, run);
  }
}
