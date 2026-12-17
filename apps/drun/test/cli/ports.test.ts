import { describe, expect, it } from 'vitest';
import { withDevPorts } from '@/cli/commands/run.command';
import { Executor } from '@/cli/executor';
import { newConfig, type Config } from '@/config/config';
import type { RuntimeClient } from '@/runtime/client';
import type { ContainerConfig, HostConfig } from '@/runtime/docker-client';

/** Runs the executor's container creation against a fake client and returns what it sent to Docker. */
async function createdWith(cfg: Config): Promise<{ config: ContainerConfig; host: HostConfig }> {
  const calls: Array<{ config: ContainerConfig; host: HostConfig }> = [];
  const client = {
    containerCreate: (config: ContainerConfig, host: HostConfig) => {
      calls.push({ config, host });
      return Promise.resolve({ id: 'c1', warnings: [] });
    },
  };
  const rtClient = { client } as unknown as RuntimeClient;
  const executor = new Executor(rtClient, cfg, true) as unknown as {
    createContainer(name: string): Promise<string>;
  };
  expect(await executor.createContainer('drun-test')).toBe('c1');
  expect(calls).toHaveLength(1);
  return calls[0] as { config: ContainerConfig; host: HostConfig };
}

function config(ports: string[], dev?: Config['dev']): Config {
  const cfg = newConfig();
  cfg.image = 'alpine';
  cfg.ports = ports;
  cfg.dev = dev;
  return cfg;
}

describe('executor port publishing', () => {
  it('binds ports without an address to 127.0.0.1 and keeps explicit ones', async () => {
    const { config: created, host } = await createdWith(
      config(['5000', '8080:80', '0.0.0.0:3000:3000', '192.168.1.5:5353:53/udp']),
    );
    expect(created.ExposedPorts).toEqual({ '5000/tcp': {}, '80/tcp': {}, '3000/tcp': {}, '53/udp': {} });
    expect(host.PortBindings).toEqual({
      '5000/tcp': [{ HostIp: '127.0.0.1', HostPort: '5000' }],
      '80/tcp': [{ HostIp: '127.0.0.1', HostPort: '8080' }],
      '3000/tcp': [{ HostIp: '0.0.0.0', HostPort: '3000' }],
      '53/udp': [{ HostIp: '192.168.1.5', HostPort: '5353' }],
    });
  });

  it('never sends a binding without HostIp', async () => {
    const { host } = await createdWith(config(['1234', '2000-2001:3000-3001', '9000:90/udp']));
    const bindings = Object.values(host.PortBindings ?? {}).flat() as Array<{ HostIp?: string }>;
    expect(bindings).toHaveLength(4);
    for (const binding of bindings) {
      expect(binding.HostIp).toBe('127.0.0.1');
    }
  });

  it('rejects an invalid port spec instead of skipping it', async () => {
    await expect(createdWith(config(['a:b:c:d']))).rejects.toThrow(
      'invalid port binding "a:b:c:d": invalid port format: a:b:c:d',
    );
  });

  it('publishes nothing without ports', async () => {
    const { config: created, host } = await createdWith(config([]));
    expect(created.ExposedPorts).toBeUndefined();
    expect(host.PortBindings).toBeUndefined();
  });
});

describe('dev mode LSP/DAP ports', () => {
  const dev: Config['dev'] = {
    lsp: { name: 'gopls', command: 'gopls serve -listen=:6389', port: 6389 },
    dap: { name: 'delve', command: 'dlv dap --listen=:38697', port: 38697 },
  };

  it('adds the debugger ports on 127.0.0.1', async () => {
    const cfg = config(['5000'], dev);
    expect(withDevPorts(cfg)).toEqual(['5000', '127.0.0.1:6389:6389', '127.0.0.1:38697:38697']);
    cfg.ports = withDevPorts(cfg);
    const { host } = await createdWith(cfg);
    expect(host.PortBindings?.['6389/tcp']).toEqual([{ HostIp: '127.0.0.1', HostPort: '6389' }]);
    expect(host.PortBindings?.['38697/tcp']).toEqual([{ HostIp: '127.0.0.1', HostPort: '38697' }]);
  });

  it('lets an explicit ports entry expose a debugger port', () => {
    expect(withDevPorts(config(['0.0.0.0:6389:6389'], dev))).toEqual(['0.0.0.0:6389:6389', '127.0.0.1:38697:38697']);
  });

  it('adds nothing without a dev config or ports', () => {
    expect(withDevPorts(config(['5000']))).toEqual(['5000']);
    expect(withDevPorts(config([], { lsp: { name: 'x', command: 'x', port: 0 } }))).toEqual([]);
  });

  it('does not change the config it is given', () => {
    const cfg = config(['5000'], dev);
    withDevPorts(cfg);
    expect(cfg.ports).toEqual(['5000']);
  });
});
