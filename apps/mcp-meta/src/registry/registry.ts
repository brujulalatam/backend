import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { parseManifest, validateManifest, type Manifest, type PodSpec, type ToolDef } from '@/registry/manifest';

/** The literal token in spec.command / spec.workdir replaced with the pods directory. */
export const PODS_DIR_TOKEN = '${PODS_DIR}';

export interface ToolInfo {
  name: string;
  description?: string;
  inputSchema: unknown;
}

interface ToolEntry {
  podName: string;
  podSpec: PodSpec;
  toolDef: ToolDef;
  fqn: string;
}

export interface RegistryOptions {
  /** Replaces `${PODS_DIR}` in spec.command and spec.workdir. */
  podsDir?: string;
}

export class ToolNotFoundError extends Error {}

/** Tool registry loaded from YAML manifests (Go: internal/registry). */
export class Registry {
  private readonly manifests = new Map<string, Manifest>();
  private readonly tools = new Map<string, ToolEntry>();
  private readonly shortName = new Map<string, string[]>();

  constructor(private readonly options: RegistryOptions = {}) {}

  /** Loads a manifest file or every .yaml/.yml file under a directory (recursively). */
  loadManifests(p: string): void {
    let info;
    try {
      info = statSync(p);
    } catch (err) {
      throw new Error(`stat path ${p}: ${goFsError(err)}`, { cause: err });
    }
    if (info.isDirectory()) {
      this.loadDirectory(p);
    } else {
      this.loadFile(p);
    }
  }

  private loadDirectory(dir: string): void {
    // filepath.Walk visits entries in lexical order.
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        this.loadDirectory(full);
        continue;
      }
      const ext = path.extname(full).toLowerCase();
      if (ext === '.yaml' || ext === '.yml') {
        try {
          this.loadFile(full);
        } catch (err) {
          throw new Error(`load ${full}: ${(err as Error).message}`, { cause: err });
        }
      }
    }
  }

  private loadFile(file: string): void {
    let data: string;
    try {
      data = readFileSync(file, 'utf8');
    } catch (err) {
      throw new Error(`read file: ${goFsError(err)}`, { cause: err });
    }
    const manifest = parseManifest(data);
    const errs = validateManifest(manifest);
    if (errs.length > 0) throw new Error(errs[0]);

    this.expandPodsDir(manifest.spec);
    if (manifest.spec.workdir !== '' && !path.isAbsolute(manifest.spec.workdir)) {
      manifest.spec.workdir = path.resolve(path.dirname(file), manifest.spec.workdir);
    }

    const podName = manifest.metadata.name;
    if (this.manifests.has(podName)) throw new Error(`duplicate pod name: ${podName}`);
    this.add(manifest);
  }

  private expandPodsDir(spec: PodSpec): void {
    const dir = this.options.podsDir;
    if (!dir) return;
    spec.command = spec.command.map((arg) => arg.split(PODS_DIR_TOKEN).join(dir));
    spec.workdir = spec.workdir.split(PODS_DIR_TOKEN).join(dir);
  }

  private add(manifest: Manifest): void {
    const podName = manifest.metadata.name;
    this.manifests.set(podName, manifest);
    for (const tool of manifest.spec.tools) {
      const fqn = `${podName}.${tool.name}`;
      this.tools.set(fqn, { podName, podSpec: manifest.spec, toolDef: tool, fqn });
      const list = this.shortName.get(tool.name) ?? [];
      list.push(fqn);
      this.shortName.set(tool.name, list);
    }
  }

  /** Adds or replaces a pod at runtime (used by deploy). */
  registerManifest(manifest: Manifest): void {
    const podName = manifest.metadata.name;
    this.removePod(podName);
    this.expandPodsDir(manifest.spec);
    this.add(manifest);
  }

  unregisterPod(podName: string): void {
    if (!this.manifests.has(podName)) throw new Error(`pod not found: ${podName}`);
    this.removePod(podName);
  }

  private removePod(podName: string): void {
    const manifest = this.manifests.get(podName);
    if (!manifest) return;
    for (const tool of manifest.spec.tools) {
      const fqn = `${podName}.${tool.name}`;
      this.tools.delete(fqn);
      const filtered = (this.shortName.get(tool.name) ?? []).filter((f) => f !== fqn);
      if (filtered.length === 0) this.shortName.delete(tool.name);
      else this.shortName.set(tool.name, filtered);
    }
    this.manifests.delete(podName);
  }

  /** Every tool, named pod.tool. Sorted by name (Go iterates a map in random order). */
  allTools(): ToolInfo[] {
    const out: ToolInfo[] = [];
    for (const [fqn, entry] of [...this.tools.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      const info: ToolInfo = { name: fqn, inputSchema: entry.toolDef.inputSchema };
      if (entry.toolDef.description) info.description = entry.toolDef.description;
      if (info.inputSchema === undefined) info.inputSchema = { type: 'object' };
      out.push({ name: info.name, ...(info.description ? { description: info.description } : {}), inputSchema: info.inputSchema });
    }
    return out;
  }

  /** Resolves a fully qualified (pod.tool) or unambiguous short tool name. */
  resolveTool(toolName: string): { spec: PodSpec; tool: ToolDef } {
    const entry = this.tools.get(toolName);
    if (entry) return { spec: entry.podSpec, tool: entry.toolDef };
    const fqns = this.shortName.get(toolName);
    if (!fqns || fqns.length === 0) throw new ToolNotFoundError(`tool not found: ${toolName}`);
    if (fqns.length > 1) throw new ToolNotFoundError(`ambiguous tool name ${JSON.stringify(toolName)}: matches [${fqns.join(' ')}]`);
    const e = this.tools.get(fqns[0])!;
    return { spec: e.podSpec, tool: e.toolDef };
  }

  getPodSpec(podName: string): PodSpec | undefined {
    return this.manifests.get(podName)?.spec;
  }

  getManifest(podName: string): Manifest | undefined {
    return this.manifests.get(podName);
  }

  podsToPreWarm(): PodSpec[] {
    return [...this.manifests.values()].filter((m) => m.spec.preWarm).map((m) => ({ ...m.spec }));
  }

  /** AgentPods that declare an agent card, in pod-name order. */
  allAgentPods(): PodSpec[] {
    return [...this.manifests.values()]
      .filter((m) => m.kind === 'AgentPod' && m.spec.agentCard)
      .map((m) => m.spec)
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  validate(): string[] {
    const errs: string[] = [];
    for (const m of this.manifests.values()) errs.push(...validateManifest(m));
    return errs;
  }
}

/** Formats a Node fs error like Go's *PathError text ("no such file or directory"). */
export function goFsError(err: unknown): string {
  const e = err as NodeJS.ErrnoException;
  switch (e?.code) {
    case 'ENOENT':
      return `${e.syscall === 'open' ? 'open' : e.syscall === 'stat' ? 'stat' : e.syscall ?? 'stat'} ${e.path ?? ''}: no such file or directory`;
    case 'EACCES':
      return `${e.syscall ?? 'open'} ${e.path ?? ''}: permission denied`;
    default:
      return e?.message ?? String(err);
  }
}
