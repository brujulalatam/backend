import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { extract, type Header } from 'tar-stream';
import { describe, expect, it } from 'vitest';
import { createBuildContext } from '@/build/context';
import { isWindows, tempDir, tempFileInDir } from '@test/support/testutil';

interface TarEntry {
  header: Header;
  content: Buffer;
}

async function readTar(buffer: Buffer): Promise<TarEntry[]> {
  const entries: TarEntry[] = [];
  const ex = extract();
  ex.end(buffer);
  for await (const entry of ex) {
    const chunks: Buffer[] = [];
    for await (const chunk of entry) {
      chunks.push(chunk as Buffer);
    }
    entries.push({ header: entry.header, content: Buffer.concat(chunks) });
  }
  return entries;
}

/** Regular files map to their content; symlinks to their target (Go `extractTarFiles`). */
async function extractTarFiles(buffer: Buffer): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const { header, content } of await readTar(buffer)) {
    if (header.type === 'file') {
      files[header.name] = content.toString();
    } else if (header.type === 'symlink') {
      files[header.name] = header.linkname;
    }
  }
  return files;
}

describe('createBuildContext', () => {
  it('TestCreateBuildContextDockerfileOnly', async () => {
    const dockerfile = 'FROM golang:1.22\nWORKDIR /workspace\n';
    const files = await extractTarFiles(await createBuildContext(dockerfile, ''));
    expect(Object.keys(files)).toHaveLength(1);
    expect(files.Dockerfile).toBe(dockerfile);
  });

  it('TestCreateBuildContextWithFiles', async () => {
    const dir = tempDir();
    tempFileInDir(dir, 'main.go', 'package main\n\nfunc main() {}\n');
    tempFileInDir(dir, 'go.mod', 'module test\n\ngo 1.22\n');
    const subDir = join(dir, 'pkg');
    mkdirSync(subDir, { recursive: true });
    tempFileInDir(subDir, 'util.go', 'package pkg\n');

    const files = await extractTarFiles(await createBuildContext('FROM golang:1.22\n', dir));
    expect(files).toHaveProperty('Dockerfile');
    expect(files).toHaveProperty('main.go');
    expect(files).toHaveProperty('go.mod');
    expect(files).toHaveProperty(['pkg/util.go']);
  });

  it('TestCreateBuildContextRespectsDockerignore', async () => {
    const dir = tempDir();
    tempFileInDir(dir, '.dockerignore', 'node_modules\n*.log\n');
    tempFileInDir(dir, 'main.go', 'package main');
    tempFileInDir(dir, 'debug.log', 'log content');
    const nodeModules = join(dir, 'node_modules');
    mkdirSync(nodeModules, { recursive: true });
    tempFileInDir(nodeModules, 'package.json', '{}');

    const files = await extractTarFiles(await createBuildContext('FROM node:18\n', dir));
    expect(files).toHaveProperty('Dockerfile');
    expect(files).toHaveProperty('main.go');
    expect(files).toHaveProperty(['.dockerignore']);
    expect(files).not.toHaveProperty(['debug.log']);
    expect(files).not.toHaveProperty(['node_modules/package.json']);
  });

  it('TestCreateBuildContextExcludesDefaultDirs', async () => {
    const dir = tempDir();
    tempFileInDir(dir, 'main.go', 'package main');
    const gitDir = join(dir, '.git');
    mkdirSync(gitDir, { recursive: true });
    tempFileInDir(gitDir, 'config', 'git config');

    const files = await extractTarFiles(await createBuildContext('FROM golang:1.22\n', dir));
    expect(files).toHaveProperty('main.go');
    expect(files).not.toHaveProperty(['.git/config']);
  });

  it('TestCreateBuildContextEmptyProjectDir', async () => {
    const files = await extractTarFiles(await createBuildContext('FROM alpine:latest\n', tempDir()));
    expect(files).toHaveProperty('Dockerfile');
  });

  it.skipIf(isWindows)('TestCreateBuildContextPreservesPermissions', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'run.sh'), '#!/bin/sh\necho hello\n', { mode: 0o755 });

    const entries = await readTar(await createBuildContext('FROM alpine:latest\n', dir));
    const script = entries.find((entry) => entry.header.name === 'run.sh');
    expect(script, 'run.sh not found in tar').toBeDefined();
    expect(((script?.header.mode ?? 0) & 0o100) !== 0).toBe(true);
  });

  it('TestCreateBuildContextLargeFile', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'large.bin'), Buffer.alloc(1024 * 1024, 'x'));

    const files = await extractTarFiles(await createBuildContext('FROM alpine:latest\n', dir));
    expect(files['large.bin']).toHaveLength(1024 * 1024);
  });

  it.skipIf(isWindows)('TestCreateBuildContextSymlinks', async () => {
    const dir = tempDir();
    tempFileInDir(dir, 'original.txt', 'content');
    symlinkSync('original.txt', join(dir, 'link.txt'));

    const files = await extractTarFiles(await createBuildContext('FROM alpine:latest\n', dir));
    expect(files).toHaveProperty(['original.txt']);
    expect(files).toHaveProperty(['link.txt']);
    expect(files['link.txt']).toBe('original.txt');
  });

  it('TestCreateBuildContextNestedDirectories', async () => {
    const dir = tempDir();
    const deepPath = join(dir, 'a', 'b', 'c', 'd');
    mkdirSync(deepPath, { recursive: true });
    tempFileInDir(deepPath, 'deep.txt', 'deep content');

    const files = await extractTarFiles(await createBuildContext('FROM alpine:latest\n', dir));
    expect(files['a/b/c/d/deep.txt']).toBe('deep content');
  });

  it('TestCreateBuildContextWithDrunDir', async () => {
    const dir = tempDir();
    const drunDir = join(dir, '.drun');
    mkdirSync(drunDir, { recursive: true });
    tempFileInDir(drunDir, 'cache.json', '{}');
    tempFileInDir(dir, 'main.go', 'package main');

    const files = await extractTarFiles(await createBuildContext('FROM golang:1.22\n', dir));
    expect(files).toHaveProperty('main.go');
    expect(files).not.toHaveProperty(['.drun/cache.json']);
  });

  it('puts the generated Dockerfile first and skips the project Dockerfile', async () => {
    const dir = tempDir();
    tempFileInDir(dir, 'Dockerfile', 'FROM project\n');
    tempFileInDir(dir, 'a.txt', 'a');

    const entries = await readTar(await createBuildContext('FROM generated\n', dir));
    expect(entries[0]?.header.name).toBe('Dockerfile');
    expect(entries[0]?.content.toString()).toBe('FROM generated\n');
    expect(entries.filter((entry) => entry.header.name === 'Dockerfile')).toHaveLength(1);
  });
});
