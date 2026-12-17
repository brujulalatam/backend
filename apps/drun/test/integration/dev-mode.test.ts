import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  containerName,
  createHostFile,
  dockerReady,
  getContainerId,
  INTEGRATION_TIMEOUT,
  lspInitialize,
  project,
  runDrun,
  runDrunOutput,
  verifyContainerSeesFile,
  waitForPort,
} from '@test/support/integration';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Port of test/integration/dev_mode_test.go (needs DRUN_INTEGRATION=1, Docker and a built CLI). */
describe.skipIf(!dockerReady)('integration: dev mode, LSP and pathmap', { timeout: INTEGRATION_TIMEOUT }, () => {
  it('accepts --dev', () => {
    expect(runDrun(project('go'), '--dev', 'run', 'echo', 'hello')).toContain('hello');
  });

  it('reports the preset LSP services', () => {
    const dir = project('go');
    runDrun(dir, 'run', 'echo', 'init');
    const services = JSON.parse(runDrun(dir, 'lsp', 'status')) as { server: string; port: number }[];
    expect(services.length).toBeGreaterThan(0);
    const gopls = services.find((service) => service.server === 'gopls');
    expect(gopls, 'should have gopls configured').toBeDefined();
    expect(gopls?.port).toBe(6389);
  });

  it('maps a container path to the host', () => {
    expect(runDrun(project('go'), 'pathmap', '/workspace/main.go').trim()).toContain('main.go');
  });

  it('maps a host path to the container', () => {
    const dir = project('go');
    expect(runDrun(dir, 'pathmap', '--reverse', join(dir, 'main.go')).trim()).toBe('/workspace/main.go');
  });

  it('prints pathmap JSON', () => {
    const result = JSON.parse(runDrun(project('go'), 'pathmap', '--json', '/workspace/main.go')) as Record<
      string,
      string
    >;
    expect(result.container).toBe('/workspace/main.go');
    expect(result.host).toContain('main.go');
  });

  it('loads the dev config from the preset', () => {
    const out = runDrun(project('go'), 'lsp', 'status');
    expect(out).toContain('gopls');
    expect(out).toContain('6389');
  });

  it('stops an LSP server that is not running', () => {
    const dir = project('go');
    runDrun(dir, 'run', 'echo', 'init');
    const result = JSON.parse(runDrun(dir, 'lsp', 'stop')) as Record<string, unknown>;
    expect(result.status).toBe('stopped');
  });

  it.skipIf(process.env.DRUN_INTEGRATION_SHORT === '1')('talks LSP to gopls over TCP', async () => {
    const dir = project('go');
    runDrun(dir, '--dev', 'run', 'echo', 'init');
    runDrun(dir, 'run', 'go', 'install', 'golang.org/x/tools/gopls@v0.15.0');
    runDrun(dir, 'run', 'sh', '-c', 'nohup /go/bin/gopls serve -listen=:6389 > /tmp/gopls.log 2>&1 &');
    await sleep(2000);

    if (!(await waitForPort(6389, 15_000))) {
      const log = runDrunOutput(dir, 'run', 'cat', '/tmp/gopls.log').output;
      expect.fail(`gopls did not start listening on port 6389. Log: ${log}`);
    }
    await sleep(500);

    let serverName = '';
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        serverName = await lspInitialize(6389, 5000);
        lastError = undefined;
        break;
      } catch (err) {
        lastError = err;
        await sleep(1000);
      }
    }
    expect(lastError, 'should be able to communicate with gopls').toBeUndefined();
    expect(serverName).toBe('gopls');
  });

  it('exposes the LSP and DAP ports with --dev', () => {
    const dir = project('go');
    runDrun(dir, '--dev', 'run', 'echo', 'init');
    const id = getContainerId(containerName(dir));
    expect(id, 'container should exist').not.toBe('');
    const inspect = spawnSync('docker', ['inspect', id, '--format', '{{json .HostConfig.PortBindings}}'], {
      encoding: 'utf8',
    });
    expect(inspect.status, 'should be able to inspect container').toBe(0);
    const bindings = JSON.parse(inspect.stdout) as Record<string, Array<{ HostIp: string; HostPort: string }>>;
    // The debugger ports are published on loopback only (Go published them on 0.0.0.0).
    expect(bindings['6389/tcp']).toEqual([{ HostIp: '127.0.0.1', HostPort: '6389' }]);
    expect(bindings['38697/tcp']).toEqual([{ HostIp: '127.0.0.1', HostPort: '38697' }]);
  });

  it('publishes config ports on 127.0.0.1 unless an address is given', () => {
    const dir = project('go');
    createHostFile(
      dir,
      '.drun.yaml',
      'ports:\n  - "18080:8080"\n  - "0.0.0.0:18081:8081"\n  - "18082"\n  - "18053:53/udp"\n',
    );
    runDrun(dir, 'run', 'echo', 'init');
    const id = getContainerId(containerName(dir));
    expect(id, 'container should exist').not.toBe('');
    const inspect = spawnSync('docker', ['inspect', id, '--format', '{{json .HostConfig.PortBindings}}'], {
      encoding: 'utf8',
    });
    expect(JSON.parse(inspect.stdout)).toEqual({
      '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: '18080' }],
      '8081/tcp': [{ HostIp: '0.0.0.0', HostPort: '18081' }],
      '18082/tcp': [{ HostIp: '127.0.0.1', HostPort: '18082' }],
      '53/udp': [{ HostIp: '127.0.0.1', HostPort: '18053' }],
    });
  });

  it('maps files created in the container', () => {
    const dir = project('go');
    runDrun(dir, 'run', 'echo', 'init');
    runDrun(
      dir,
      'run',
      'sh',
      '-c',
      "mkdir -p /workspace/src/handlers && echo 'package handlers' > /workspace/src/handlers/api.go",
    );
    const hostPath = runDrun(dir, 'pathmap', '/workspace/src/handlers/api.go').trim();
    expect(existsSync(hostPath), `file should exist on host at mapped path: ${hostPath}`).toBe(true);
    expect(readFileSync(hostPath, 'utf8')).toContain('package handlers');
  });

  it('maps paths in both directions', () => {
    const dir = project('go');
    runDrun(dir, 'run', 'echo', 'init');

    const hostFilePath = createHostFile(dir, 'pkg/utils/helper.go', 'package utils\n');
    expect(verifyContainerSeesFile(dir, '/workspace/pkg/utils/helper.go')).toBe(true);
    expect(runDrun(dir, 'pathmap', '--reverse', hostFilePath).trim()).toBe('/workspace/pkg/utils/helper.go');

    runDrun(
      dir,
      'run',
      'sh',
      '-c',
      "mkdir -p /workspace/internal/api && echo 'package api' > /workspace/internal/api/server.go",
    );
    const hostPath = runDrun(dir, 'pathmap', '/workspace/internal/api/server.go').trim();
    expect(readFileSync(hostPath, 'utf8')).toContain('package api');
  });

  it.each([
    ['/workspace/cmd/server/main.go', 'cmd/server/main.go'],
    ['/workspace/internal/pkg/db/postgres/connection.go', 'internal/pkg/db/postgres/connection.go'],
    ['/workspace/api/v1/handlers/user.go', 'api/v1/handlers/user.go'],
  ])('maps nested directories: %s', (containerPath, relativePath) => {
    const dir = project('go');
    runDrun(dir, 'run', 'echo', 'init');
    createHostFile(dir, relativePath, 'package test\n');

    const hostPath = runDrun(dir, 'pathmap', containerPath).trim();
    expect(hostPath).toBe(join(dir, relativePath));
    expect(existsSync(hostPath)).toBe(true);
    expect(runDrun(dir, 'pathmap', '--reverse', hostPath).trim()).toBe(containerPath);
  });
});
