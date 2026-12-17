import { lstatSync, readdirSync, readFileSync, readlinkSync, type Stats } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import { pack, type Pack } from 'tar-stream';
import { wrapError } from '@/common/errors';
import { matchesPattern, parseDockerignore } from '@/build/dockerignore';

/** Directories and files never sent to the daemon, matched by base name. */
export const DEFAULT_EXCLUSIONS = ['.git', '.drun', '.docker', '.svn', '.hg'];

/**
 * Builds the Docker build context: a tar with the generated `Dockerfile` first, then the project
 * files (without a project `Dockerfile`, the default exclusions and `.dockerignore` matches).
 * Symlinks are stored as symlinks and file modes are preserved.
 */
export async function createBuildContext(dockerfile: string, projectDir: string): Promise<Buffer> {
  const tar = pack();
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    tar.on('data', (chunk: unknown) => {
      chunks.push(chunk as Buffer);
    });
    tar.on('end', () => resolve(Buffer.concat(chunks)));
    tar.on('error', reject);
  });

  try {
    await addDockerfile(tar, dockerfile);

    if (projectDir !== '') {
      let patterns: string[];
      try {
        patterns = parseDockerignore(projectDir);
      } catch (err) {
        throw wrapError('failed to parse .dockerignore', err);
      }

      try {
        await addDirectoryToTar(tar, projectDir, patterns);
      } catch (err) {
        throw wrapError('failed to add project directory', err);
      }
    }
  } catch (err) {
    tar.destroy();
    throw err;
  }

  try {
    tar.finalize();
    return await done;
  } catch (err) {
    throw wrapError('failed to close tar', err);
  }
}

function writeEntry(tar: Pack, header: Parameters<Pack['entry']>[0], content?: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    tar.entry(header, content ?? Buffer.alloc(0), (err?: Error | null) => (err ? reject(err) : resolve()));
  });
}

async function addDockerfile(tar: Pack, content: string): Promise<void> {
  const data = Buffer.from(content);
  try {
    await writeEntry(
      tar,
      { name: 'Dockerfile', mode: 0o644, size: data.length, mtime: new Date(), type: 'file' },
      data,
    );
  } catch (err) {
    throw wrapError('failed to write Dockerfile', err);
  }
}

/** `filepath.Walk` (lexical order, symlinks not followed) adding entries to the tar. */
async function addDirectoryToTar(tar: Pack, dir: string, patterns: readonly string[]): Promise<void> {
  const walk = async (current: string): Promise<void> => {
    const names = readdirSync(current).sort();
    for (const name of names) {
      const path = join(current, name);
      const info = lstatSync(path);
      const relPath = relative(dir, path).split(sep).join('/');

      if (relPath === 'Dockerfile') {
        continue;
      }
      if (isDefaultExclusion(relPath)) {
        continue;
      }
      if (matchesPattern(relPath, patterns)) {
        continue;
      }
      if (info.isSymbolicLink()) {
        await addSymlinkToTar(tar, path, relPath, info);
        continue;
      }
      if (info.isDirectory()) {
        await walk(path);
        continue;
      }
      await addFileToTar(tar, path, relPath, info);
    }
  };
  await walk(dir);
}

/** True when the path's base name (or any `:`-separated list element, as in Go) is a default exclusion. */
export function isDefaultExclusion(path: string): boolean {
  const baseName = basename(path);
  if (DEFAULT_EXCLUSIONS.includes(baseName)) {
    return true;
  }
  // Go splits with filepath.SplitList, which separates path lists, not path elements.
  const parts = path === '' ? [path] : path.split(':');
  return parts.some((part) => DEFAULT_EXCLUSIONS.includes(part));
}

async function addFileToTar(tar: Pack, path: string, relPath: string, info: Stats): Promise<void> {
  let data: Buffer;
  try {
    data = readFileSync(path);
  } catch (err) {
    throw wrapError(`failed to open file ${relPath}`, err);
  }
  try {
    await writeEntry(
      tar,
      {
        name: relPath,
        mode: info.mode & 0o7777,
        uid: info.uid,
        gid: info.gid,
        size: data.length,
        mtime: info.mtime,
        type: 'file',
      },
      data,
    );
  } catch (err) {
    throw wrapError(`failed to write header for ${relPath}`, err);
  }
}

async function addSymlinkToTar(tar: Pack, path: string, relPath: string, info: Stats): Promise<void> {
  let target: string;
  try {
    target = readlinkSync(path);
  } catch (err) {
    throw wrapError(`failed to read symlink ${relPath}`, err);
  }
  try {
    await writeEntry(tar, {
      name: relPath,
      mode: info.mode & 0o7777,
      uid: info.uid,
      gid: info.gid,
      size: 0,
      mtime: info.mtime,
      type: 'symlink',
      linkname: target,
    });
  } catch (err) {
    throw wrapError(`failed to write symlink header for ${relPath}`, err);
  }
}
