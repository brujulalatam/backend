import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Context } from '@/common/context';
import { discardLogger, type Logger } from '@/common/logger';
import { Builder } from '@/deploy/builder';
import { DeployStatus, DeployStore, stepResultToJSON, type DeployRecord, type StepResult } from '@/deploy/store';
import { Tester } from '@/deploy/tester';
import { parseManifest, validateManifest, type Manifest, type PodSpec } from '@/registry/manifest';
import { Registry } from '@/registry/registry';

export { DeployStatus } from '@/deploy/store';
export type { StepResult, TestResult } from '@/deploy/store';

/** What to deploy (Go: deploy.Input). */
export interface DeployInput {
  /** Directory with manifest.yaml and the code. */
  sourceDir?: string;
  /** Raw manifest YAML; when given (even empty) it wins over <sourceDir>/manifest.yaml. */
  manifestData?: Buffer | string;
}

/** The outcome of a deploy attempt (Go: deploy.Result). JSON follows the Go tags and field order. */
export class DeployResult {
  agent = '';
  version = 0;
  status: DeployStatus = DeployStatus.Failed;
  steps: StepResult[] | null = null;
  failedStep = '';
  error = '';
  durationMs = 0;
  url = '';
  agentCard = '';

  constructor(readonly id: string) {}

  toJSON(): Record<string, unknown> {
    const out: Record<string, unknown> = {
      id: this.id,
      agent: this.agent,
      version: this.version,
      status: this.status,
      steps: this.steps === null ? null : this.steps.map(stepResultToJSON),
    };
    if (this.failedStep) out.failed_step = this.failedStep;
    if (this.error) out.error = this.error;
    out.total_duration_ms = this.durationMs;
    if (this.url) out.url = this.url;
    if (this.agentCard) out.agent_card = this.agentCard;
    return out;
  }
}

/** Env vars copied into deployed pods' spec.env when set and not already defined. */
export const FORWARDED_ENV_VARS = ['OPENROUTER_API_KEY', 'TAVILY_API_KEY', 'MCP_META_URL', 'EMBEDDING_URL', 'LLM_BASE_URL', 'LLM_MODEL'];

export interface DeployerOptions {
  builder?: Builder;
  tester?: Tester;
}

function errnoText(err: unknown): string {
  const e = err as NodeJS.ErrnoException;
  switch (e?.code) {
    case 'ENOENT':
      return 'no such file or directory';
    case 'EACCES':
    case 'EPERM':
      return 'permission denied';
    case 'ENOTDIR':
      return 'not a directory';
    case 'EISDIR':
      return 'is a directory';
    case 'EEXIST':
      return 'file exists';
    default:
      return e?.message ?? String(err);
  }
}

/** Recursively copies src into dst; errors read like Go's *PathError ("open <path>: ..."). */
export function copyDir(src: string, dst: string): void {
  try {
    mkdirSync(dst, { recursive: true, mode: 0o755 });
  } catch (err) {
    throw new Error(`mkdir ${dst}: ${errnoText(err)}`, { cause: err });
  }
  let entries;
  try {
    entries = readdirSync(src, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } catch (err) {
    throw new Error(`open ${src}: ${errnoText(err)}`, { cause: err });
  }
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDir(srcPath, dstPath);
      continue;
    }
    let data: Buffer;
    try {
      data = readFileSync(srcPath);
    } catch (err) {
      throw new Error(`${(err as NodeJS.ErrnoException).code === 'EISDIR' ? 'read' : 'open'} ${srcPath}: ${errnoText(err)}`, { cause: err });
    }
    try {
      writeFileSync(dstPath, data, { mode: 0o644 });
    } catch (err) {
      throw new Error(`open ${dstPath}: ${errnoText(err)}`, { cause: err });
    }
  }
}

export function generateDeployId(): string {
  return 'deploy-' + randomBytes(8).toString('hex');
}

/** validate → prepare → build → test → register (Go: deploy.Deployer). */
export class Deployer {
  private readonly builder: Builder;
  private readonly tester: Tester;

  constructor(
    private readonly store: DeployStore,
    private readonly registry: Registry,
    private readonly logger: Logger = discardLogger(),
    options: DeployerOptions = {},
  ) {
    this.builder = options.builder ?? new Builder(logger);
    this.tester = options.tester ?? new Tester(logger);
  }

  async deploy(ctx: Context, input: DeployInput): Promise<DeployResult> {
    const start = Date.now();
    const result = new DeployResult(generateDeployId());
    const addStep = (step: StepResult) => {
      result.steps = [...(result.steps ?? []), step];
    };
    const fail = (stepName: string, error: string) => {
      result.failedStep = stepName;
      result.error = error;
      result.durationMs = Date.now() - start;
    };

    const [manifest, validateStep] = this.stepValidate(input);
    addStep(validateStep);
    if (!manifest) {
      fail('validate', validateStep.error ?? '');
      return result;
    }

    result.agent = manifest.metadata.name;
    result.version = this.store.nextVersion(manifest.metadata.name);

    const deployDir = this.store.agentDir(manifest.metadata.name, result.version);
    try {
      copyDir(input.sourceDir ?? '', deployDir);
    } catch (err) {
      const message = (err as Error).message;
      addStep({ step: 'prepare', status: 'fail', durationMs: 0, error: message });
      fail('prepare', message);
      return result;
    }

    let step = await this.stepBuild(deployDir, manifest.spec, manifest.metadata.name, result.version);
    addStep(step);
    if (step.status === 'fail') {
      fail('build', step.error ?? '');
      this.persistResult(result, manifest, start);
      return result;
    }

    step = await this.stepTest(ctx, deployDir, manifest.spec);
    addStep(step);
    if (step.status === 'fail') {
      fail('test', step.error ?? '');
      this.persistResult(result, manifest, start);
      return result;
    }

    // The deployed pod runs from the built image through the container runtime.
    if (manifest.spec.language && manifest.spec.language !== 'custom') {
      manifest.spec.runtimeBackend = 'docker';
      manifest.spec.image = `mcp-meta/${manifest.metadata.name}:v${result.version}`;
      manifest.spec.workdir = '/app';
    }

    if (!manifest.spec.env) manifest.spec.env = {};
    for (const key of FORWARDED_ENV_VARS) {
      const val = process.env[key];
      if (val && !(key in manifest.spec.env)) manifest.spec.env[key] = val;
    }

    step = this.stepRegister(manifest);
    addStep(step);
    if (step.status === 'fail') {
      fail('register', step.error ?? '');
      this.persistResult(result, manifest, start);
      return result;
    }

    result.status = DeployStatus.Success;
    result.durationMs = Date.now() - start;
    this.persistResult(result, manifest, start);
    this.logger.info('deploy complete', { agent: result.agent, version: result.version, duration_ms: result.durationMs });
    return result;
  }

  /** Removes the agent from the registry (a missing pod is only logged) and deletes its records. */
  undeploy(agentName: string): void {
    try {
      this.registry.unregisterPod(agentName);
    } catch (err) {
      this.logger.warn('unregister pod', { agent: agentName, error: (err as Error).message });
    }
    this.store.delete(agentName);
  }

  private stepValidate(input: DeployInput): [Manifest | undefined, StepResult] {
    const start = Date.now();
    const failStep = (error: string): [undefined, StepResult] => [undefined, { step: 'validate', status: 'fail', durationMs: Date.now() - start, error }];
    let data: Buffer | string;
    if (input.manifestData !== undefined) {
      data = input.manifestData;
    } else {
      const manifestPath = path.join(input.sourceDir ?? '', 'manifest.yaml');
      try {
        data = readFileSync(manifestPath);
      } catch (err) {
        return failStep(`read manifest: open ${manifestPath}: ${errnoText(err)}`);
      }
    }
    let manifest: Manifest;
    try {
      manifest = parseManifest(data);
    } catch (err) {
      return failStep(`parse manifest: ${(err as Error).message}`);
    }
    const errs = validateManifest(manifest);
    if (errs.length > 0) return failStep(`validation: ${errs[0]}`);
    return [manifest, { step: 'validate', status: 'pass', durationMs: Date.now() - start }];
  }

  private async stepBuild(sourceDir: string, spec: PodSpec, name: string, version: number): Promise<StepResult> {
    const start = Date.now();
    if (!spec.language || spec.language === 'custom') {
      return { step: 'build', status: 'pass', durationMs: Date.now() - start, details: 'skipped (no language or custom)' };
    }
    try {
      const build = await this.builder.build(sourceDir, spec, `mcp-meta/${name}:v${version}`);
      return { step: 'build', status: 'pass', durationMs: Date.now() - start, details: build.imageTag };
    } catch (err) {
      return { step: 'build', status: 'fail', durationMs: Date.now() - start, error: (err as Error).message };
    }
  }

  private async stepTest(ctx: Context, sourceDir: string, spec: PodSpec): Promise<StepResult> {
    const start = Date.now();
    const { result, error } = await this.tester.test(ctx, sourceDir, spec);
    const step: StepResult = { step: 'test', status: error ? 'fail' : 'pass', durationMs: Date.now() - start };
    if (error) step.error = error.message;
    step.details = result;
    return step;
  }

  private stepRegister(manifest: Manifest): StepResult {
    const start = Date.now();
    try {
      this.registry.registerManifest(manifest);
    } catch (err) {
      return { step: 'register', status: 'fail', durationMs: Date.now() - start, error: (err as Error).message };
    }
    return { step: 'register', status: 'pass', durationMs: Date.now() - start };
  }

  private persistResult(result: DeployResult, _manifest: Manifest, startTime: number): void {
    let manifestYaml: string;
    try {
      manifestYaml = readFileSync(path.join(this.store.agentDir(result.agent, result.version), 'manifest.yaml'), 'utf8');
    } catch {
      manifestYaml = '';
    }
    const record: DeployRecord = {
      id: result.id,
      agent: result.agent,
      version: result.version,
      status: result.status,
      steps: result.steps,
      failedStep: result.failedStep,
      error: result.error,
      manifestYaml,
      imageTag: '',
      createdAt: new Date(startTime),
      durationMs: result.durationMs,
    };
    try {
      this.store.create(record);
    } catch (err) {
      this.logger.error('persist deploy record', { error: (err as Error).message });
    }
  }
}
