import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isError } from '@/common/errors';
import { Detector, RuntimeNotFoundError, RuntimeType, type DetectOptions } from '@/runtime/detect';
import { isWindows, setEnv, tempDir, unsetEnv } from '@test/support/testutil';

/** A pipe name no daemon listens on, so Windows runs do not find the real Docker Desktop. */
const NO_PIPE = '//./pipe/drun-test-no-docker';

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

/** `net.Listen("unix", path)`. */
async function listen(path: string): Promise<void> {
  if (!path.startsWith('\\\\')) {
    mkdirSync(dirname(path), { recursive: true });
  }
  const server = createServer();
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, resolve);
  });
}

function detector(opts: DetectOptions = {}): Detector {
  return new Detector({ dockerDesktopPipe: NO_PIPE, ...opts });
}

async function expectNotFound(promise: Promise<unknown>): Promise<void> {
  const err = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(isError(err, RuntimeNotFoundError)).toBe(true);
}

describe('Detector', () => {
  it('detects DOCKER_HOST', async () => {
    setEnv('DOCKER_HOST', 'unix:///custom/docker.sock');
    const rt = await new Detector().detect();
    expect(rt.type).toBe(RuntimeType.Custom);
    expect(rt.host).toBe('unix:///custom/docker.sock');
  });

  it('detects a TCP DOCKER_HOST', async () => {
    setEnv('DOCKER_HOST', 'tcp://192.168.1.100:2375');
    const rt = await new Detector().detect();
    expect(rt.type).toBe(RuntimeType.Custom);
    expect(rt.host).toBe('tcp://192.168.1.100:2375');
  });

  it.skipIf(isWindows)('detects OrbStack', async () => {
    unsetEnv('DOCKER_HOST');
    const socketPath = join(tempDir(), '.orbstack', 'run', 'docker.sock');
    await listen(socketPath);
    const rt = await detector({ orbStackSocket: socketPath }).detect();
    expect(rt.type).toBe(RuntimeType.OrbStack);
    expect(rt.socketPath).toBe(socketPath);
    expect(rt.host).toBe(`unix://${socketPath}`);
  });

  it.skipIf(isWindows)('detects Colima', async () => {
    unsetEnv('DOCKER_HOST');
    const socketPath = join(tempDir(), '.colima', 'default', 'docker.sock');
    await listen(socketPath);
    const rt = await detector({
      orbStackSocket: '/nonexistent/orbstack.sock',
      colimaSocket: socketPath,
      dockerDesktopSocket: '/nonexistent/docker.sock',
    }).detect();
    expect(rt.type).toBe(RuntimeType.Colima);
    expect(rt.socketPath).toBe(socketPath);
  });

  it.skipIf(isWindows)('detects Docker Desktop', async () => {
    unsetEnv('DOCKER_HOST');
    const socketPath = join(tempDir(), 'docker.sock');
    await listen(socketPath);
    const rt = await detector({
      orbStackSocket: '/nonexistent/orbstack.sock',
      colimaSocket: '/nonexistent/colima.sock',
      dockerDesktopSocket: socketPath,
    }).detect();
    expect(rt.type).toBe(RuntimeType.DockerDesktop);
    expect(rt.socketPath).toBe(socketPath);
  });

  it.skipIf(isWindows)('gives DOCKER_HOST priority over sockets', async () => {
    setEnv('DOCKER_HOST', 'tcp://localhost:2375');
    const dir = tempDir();
    const orbSocket = join(dir, 'orbstack.sock');
    const colimaSocket = join(dir, 'colima.sock');
    await listen(orbSocket);
    await listen(colimaSocket);
    const rt = await detector({ orbStackSocket: orbSocket, colimaSocket }).detect();
    expect(rt.type).toBe(RuntimeType.Custom);
  });

  it.skipIf(isWindows)('prefers OrbStack over Colima', async () => {
    unsetEnv('DOCKER_HOST');
    const dir = tempDir();
    const orbSocket = join(dir, 'orbstack.sock');
    const colimaSocket = join(dir, 'colima.sock');
    await listen(orbSocket);
    await listen(colimaSocket);
    const rt = await detector({ orbStackSocket: orbSocket, colimaSocket }).detect();
    expect(rt.type).toBe(RuntimeType.OrbStack);
  });

  it('fails when nothing is found', async () => {
    unsetEnv('DOCKER_HOST');
    await expectNotFound(
      detector({
        orbStackSocket: '/nonexistent/orbstack.sock',
        colimaSocket: '/nonexistent/colima.sock',
        dockerDesktopSocket: '/nonexistent/docker.sock',
      }).detect(),
    );
  });

  it.skipIf(isWindows)('detects all runtimes', async () => {
    unsetEnv('DOCKER_HOST');
    const dir = tempDir();
    const orbSocket = join(dir, 'orbstack.sock');
    const colimaSocket = join(dir, 'colima.sock');
    await listen(orbSocket);
    await listen(colimaSocket);
    const runtimes = await detector({
      orbStackSocket: orbSocket,
      colimaSocket,
      dockerDesktopSocket: '/nonexistent/docker.sock',
    }).detectAll();
    expect(runtimes).toHaveLength(2);
    const types = runtimes.map((r) => r.type);
    expect(types).toContain(RuntimeType.OrbStack);
    expect(types).toContain(RuntimeType.Colima);
  });

  it.skipIf(isWindows)('ignores DOCKER_HOST with skipEnv', async () => {
    setEnv('DOCKER_HOST', 'tcp://localhost:2375');
    const orbSocket = join(tempDir(), 'orbstack.sock');
    await listen(orbSocket);
    const rt = await detector({ skipEnv: true, orbStackSocket: orbSocket }).detect();
    expect(rt.type).toBe(RuntimeType.OrbStack);
  });

  it('rejects a regular file in place of a socket', async () => {
    unsetEnv('DOCKER_HOST');
    const socketPath = join(tempDir(), 'not-a-socket');
    writeFileSync(socketPath, '');
    await expectNotFound(
      detector({
        orbStackSocket: socketPath,
        colimaSocket: '/nonexistent/colima.sock',
        dockerDesktopSocket: '/nonexistent/docker.sock',
      }).detect(),
    );
  });

  it.each([
    [RuntimeType.OrbStack, 'orbstack'],
    [RuntimeType.Colima, 'colima'],
    [RuntimeType.DockerDesktop, 'docker-desktop'],
    [RuntimeType.Custom, 'custom'],
    [RuntimeType.Unknown, 'unknown'],
  ])('RuntimeType %s', (value, expected) => {
    expect(value).toBe(expected);
  });

  // Not in Go: the Windows named pipe is an addition of the TypeScript detector.
  it.skipIf(!isWindows)('detects the Docker Desktop named pipe on Windows', async () => {
    unsetEnv('DOCKER_HOST');
    const pipe = `//./pipe/drun-test-${process.pid}-${Date.now()}`;
    await listen(pipe.replace(/\//g, '\\'));
    const rt = await new Detector({
      orbStackSocket: '/nonexistent/orbstack.sock',
      colimaSocket: '/nonexistent/colima.sock',
      dockerDesktopSocket: '/nonexistent/docker.sock',
      dockerDesktopPipe: pipe,
      platform: 'win32',
    }).detect();
    expect(rt.type).toBe(RuntimeType.DockerDesktop);
    expect(rt.socketPath).toBe(pipe);
    expect(rt.host).toBe(`npipe://${pipe}`);
  });

  it('skips the named pipe on other platforms', async () => {
    unsetEnv('DOCKER_HOST');
    await expectNotFound(
      new Detector({
        orbStackSocket: '/nonexistent/orbstack.sock',
        colimaSocket: '/nonexistent/colima.sock',
        dockerDesktopSocket: '/nonexistent/docker.sock',
        platform: 'linux',
      }).detect(),
    );
  });
});
