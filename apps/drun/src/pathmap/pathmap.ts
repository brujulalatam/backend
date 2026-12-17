import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import posix from 'node:path/posix';

/** `pathmap.ErrPathNotMapped`. */
export class PathNotMappedError extends Error {
  constructor() {
    super('path is not within any mount');
    this.name = 'PathNotMappedError';
  }
}

/** A host directory (`source`) mounted at a container path (`target`). */
export interface Mount {
  source: string;
  target: string;
}

export type MapperOption = (mapper: Mapper) => void;

/**
 * Translates paths between the host and the container. Host paths use the platform's path
 * rules (so Windows drive paths work); container paths are always POSIX.
 */
export class Mapper {
  private readonly mounts: Mount[];
  /** @internal set by `withWorkdir`. */
  workdirValue = '';
  /** @internal set by `withHostRoot`. */
  hostRoot = '';

  constructor(mounts: readonly Mount[] | null | undefined, ...opts: MapperOption[]) {
    this.mounts = (mounts ?? []).map((mount) => ({
      source: expandPath(mount.source),
      target: cleanPosix(mount.target),
    }));
    // Most specific (longest) source first.
    this.mounts.sort((a, b) => b.source.length - a.source.length);
    for (const opt of opts) {
      opt(this);
    }
  }

  workdir(): string {
    return this.workdirValue;
  }

  /** Maps a host path into the container; throws `PathNotMappedError` when no mount covers it. */
  toContainer(hostPathInput: string): string {
    let hostPath = hostPathInput;
    if (!isAbsolute(hostPath)) {
      hostPath = this.hostRoot !== '' ? join(this.hostRoot, hostPath) : resolve(hostPath);
    }
    hostPath = expandPath(hostPath);

    for (const mount of this.mounts) {
      if (samePath(hostPath, mount.source)) {
        return mount.target;
      }
      if (hasPathPrefix(hostPath, mount.source + sep)) {
        const rel = relative(mount.source, hostPath).split(sep).join('/');
        return posix.join(mount.target, rel);
      }
    }
    throw new PathNotMappedError();
  }

  /** Maps a container path back to the host; throws `PathNotMappedError` when no mount covers it. */
  toHost(containerPathInput: string): string {
    const containerPath = cleanPosix(containerPathInput);
    for (const mount of this.mounts) {
      if (containerPath === mount.target) {
        return mount.source;
      }
      if (containerPath.startsWith(`${mount.target}/`)) {
        const rel = posix.relative(mount.target, containerPath);
        return join(mount.source, ...rel.split('/'));
      }
    }
    throw new PathNotMappedError();
  }

  isInMount(hostPath: string): boolean {
    try {
      this.toContainer(hostPath);
      return true;
    } catch {
      return false;
    }
  }

  /** The container path relative to the workdir (unchanged when no workdir is set). */
  relativeToWorkdir(containerPath: string): string {
    if (this.workdirValue === '') {
      return containerPath;
    }
    return posixRel(this.workdirValue, containerPath);
  }
}

export function withWorkdir(workdir: string): MapperOption {
  return (mapper) => {
    mapper.workdirValue = workdir;
  };
}

export function withHostRoot(root: string): MapperOption {
  return (mapper) => {
    mapper.hostRoot = expandPath(root);
  };
}

/** `filepath.Clean` for container paths (`.` for an empty path, no trailing slash). */
function cleanPosix(path: string): string {
  if (path === '') {
    return '.';
  }
  const normalized = posix.normalize(path);
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

/** Go's `filepath.Rel` on POSIX paths (errors when only one side is absolute). */
function posixRel(base: string, target: string): string {
  const cleanBase = cleanPosix(base);
  const cleanTarget = cleanPosix(target);
  if (posix.isAbsolute(cleanBase) !== posix.isAbsolute(cleanTarget)) {
    throw new Error(`Rel: can't make ${target} relative to ${base}`);
  }
  const rel = posix.relative(posix.resolve('/', cleanBase), posix.resolve('/', cleanTarget));
  return rel === '' ? '.' : rel;
}

const caseInsensitive = process.platform === 'win32';

function samePath(a: string, b: string): boolean {
  return caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function hasPathPrefix(path: string, prefix: string): boolean {
  return caseInsensitive ? path.toLowerCase().startsWith(prefix.toLowerCase()) : path.startsWith(prefix);
}

/** Expands `~`, `.` and `./` and makes the path absolute (Go's `expandPath`). */
export function expandPath(input: string): string {
  let path = input;
  if (path.startsWith('~')) {
    path = join(homedir(), path.slice(1));
  } else if (path === '.') {
    path = process.cwd();
  } else if (path.startsWith('./')) {
    path = join(process.cwd(), path.slice(2));
  }
  return resolve(path);
}
