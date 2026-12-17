import { PassThrough, Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { BufferWriter } from '@/common/writer';
import { BackendType, InstanceStatus, type RuntimeBackend } from '@/runtime/backend';
import {
  DockerBackend,
  newDockerBackend,
  newDockerBackendFromClient,
  parseMemory,
  parsePortString,
  stdCopy,
  type DockerApi,
} from '@/runtime/docker/backend';
import { integrationEnabled } from '@test/support/testutil';

describe('DockerBackend', () => {
  it('implements RuntimeBackend', () => {
    const backend: RuntimeBackend = new DockerBackend();
    expect(backend).toBeDefined();
  });

  it('is named docker', () => {
    expect(new DockerBackend().name()).toBe('docker');
  });

  it('has the docker type', () => {
    expect(new DockerBackend().type()).toBe(BackendType.Docker);
  });

  it('is unavailable without a client', async () => {
    expect(await new DockerBackend().available()).toBe(false);
  });

  it.skipIf(!integrationEnabled)('connects with the default host', async () => {
    const b = await newDockerBackend('');
    try {
      expect(await b.available()).toBe(true);
    } finally {
      await b.close();
    }
  });

  it('creates a backend for a custom host that is unavailable', async () => {
    const b = await newDockerBackend('unix:///nonexistent.sock');
    try {
      expect(await b.available()).toBe(false);
    } finally {
      await b.close();
    }
  });

  it('closes without a client', async () => {
    await expect(new DockerBackend().close()).resolves.toBeUndefined();
  });

  it.each([
    ['8080', '', '8080', '8080', 'tcp'],
    ['8080:80', '', '8080', '80', 'tcp'],
    ['127.0.0.1:8080:80', '127.0.0.1', '8080', '80', 'tcp'],
    ['8080/udp', '', '8080', '8080', 'udp'],
    ['8080:80/udp', '', '8080', '80', 'udp'],
  ])('parsePortString(%s)', (input, hostIp, hostPort, containerPort, protocol) => {
    expect(parsePortString(input)).toEqual({ hostIp, hostPort, containerPort, protocol });
  });

  it.each([
    ['', 0, false],
    ['1024', 1024, false],
    ['1k', 1024, false],
    ['1m', 1024 * 1024, false],
    ['1g', 1024 * 1024 * 1024, false],
    ['512M', 512 * 1024 * 1024, false],
    ['2G', 2 * 1024 * 1024 * 1024, false],
    ['invalid', 0, true],
  ])('parseMemory(%j)', (input, want, fails) => {
    if (fails) {
      expect(() => parseMemory(input)).toThrow();
    } else {
      expect(parseMemory(input)).toBe(want);
    }
  });

  it.each([
    ['simple copy', 'hello world'],
    ['empty input', ''],
    ['multiline', 'line1\nline2\nline3'],
    ['large input', 'x'.repeat(100000)],
  ])('stdCopy: %s', async (_name, input) => {
    const stdout = new BufferWriter();
    const stderr = new BufferWriter();
    await stdCopy(stdout, stderr, Readable.from(input === '' ? [] : [Buffer.from(input)]));
    expect(stdout.toString()).toBe(input);
  });

  it('stdCopy reports the bytes written at EOF', async () => {
    const stdout = new BufferWriter();
    const written = await stdCopy(stdout, new BufferWriter(), Readable.from([Buffer.from('test data')]));
    expect(written).toBe(9);
  });

  it('newDockerBackendFromClient accepts a null client', async () => {
    const b = newDockerBackendFromClient(null);
    expect(b).toBeDefined();
    expect(b.getClient()).toBeNull();
    expect(await b.available()).toBe(false);
  });

  it('getClient returns null for a zero backend', () => {
    expect(new DockerBackend().getClient()).toBeNull();
  });

  it.each([
    ['', '', '', '', 'tcp'],
    ['/udp', '', '', '', 'udp'],
    ['0.0.0.0:3000:80/tcp', '0.0.0.0', '3000', '80', 'tcp'],
    ['a:b:c:d', '', '', '', 'tcp'],
    ['443/tcp', '', '443', '443', 'tcp'],
  ])('parsePortString edge case %j', (input, hostIp, hostPort, containerPort, protocol) => {
    expect(parsePortString(input)).toEqual({ hostIp, hostPort, containerPort, protocol });
  });

  it.each([
    ['  512m  ', 512 * 1024 * 1024, false],
    ['0', 0, false],
    ['0k', 0, false],
    ['0m', 0, false],
    ['0g', 0, false],
    ['-1', -1, false],
    ['abc', 0, true],
    ['1.5g', 0, true],
  ])('parseMemory edge case %j', (input, want, fails) => {
    if (fails) {
      expect(() => parseMemory(input)).toThrow(/invalid memory value/);
    } else {
      expect(parseMemory(input)).toBe(want);
    }
  });

  describe('with a nil client', () => {
    const b = new DockerBackend();
    it('Name', () => expect(b.name()).toBe('docker'));
    it('Type', () => expect(b.type()).toBe(BackendType.Docker));
    it('Available', async () => expect(await b.available()).toBe(false));
    it('Close', async () => expect(b.close()).resolves.toBeUndefined());
    it('GetClient', () => expect(b.getClient()).toBeNull());
  });
});

/** Not in Go: request mapping checked against a fake client. */
describe('DockerBackend with a fake client', () => {
  function frame(stream: number, text: string): Buffer {
    const payload = Buffer.from(text);
    const header = Buffer.alloc(8);
    header[0] = stream;
    header.writeUInt32BE(payload.length, 4);
    return Buffer.concat([header, payload]);
  }

  function fakeClient(overrides: Partial<Record<keyof DockerApi, unknown>>): DockerApi {
    return overrides as unknown as DockerApi;
  }

  it('maps an InstanceSpec to the create request', async () => {
    let captured: unknown[] = [];
    const b = new DockerBackend(
      fakeClient({
        containerCreate: (...args: unknown[]) => {
          captured = args;
          return Promise.resolve({ id: 'abc' });
        },
      }),
    );
    const id = await b.create({
      name: 'web',
      image: 'alpine',
      command: ['sleep', '1'],
      env: { A: '1' },
      mounts: [{ source: '/src', target: '/dst', readOnly: true }],
      ports: [{ containerPort: '80', hostPort: '8080' }],
      resources: { memoryMb: 64, cpuCores: 0.5, maxPids: 50 },
      network: { mode: 'host' },
      labels: { app: 'x' },
    });
    expect(id).toBe('abc');
    const [config, hostConfig, networking, name] = captured;
    expect(config).toMatchObject({
      Image: 'alpine',
      Cmd: ['sleep', '1'],
      Env: ['A=1'],
      Labels: { app: 'x', 'drun.managed': 'true' },
      ExposedPorts: { '80/tcp': {} },
    });
    expect(hostConfig).toMatchObject({
      Binds: ['/src:/dst:ro'],
      PortBindings: { '80/tcp': [{ HostIp: '127.0.0.1', HostPort: '8080' }] },
      Memory: 64 * 1024 * 1024,
      NanoCpus: 500000000,
      PidsLimit: 50,
      NetworkMode: 'host',
    });
    expect(networking).toEqual({});
    expect(name).toBe('web');
  });

  it('wraps create errors', async () => {
    const b = new DockerBackend(fakeClient({ containerCreate: () => Promise.reject(new Error('boom')) }));
    await expect(b.create({ image: 'x' })).rejects.toThrow('failed to create container: boom');
  });

  it('maps inspect results', async () => {
    const b = new DockerBackend(
      fakeClient({
        containerInspect: () =>
          Promise.resolve({
            Id: 'abc',
            Name: '/web',
            State: { Status: 'exited', StartedAt: '2026-01-01T00:00:00Z' },
            NetworkSettings: {
              Ports: { '80/tcp': [{ HostIp: '0.0.0.0', HostPort: '8080' }], '443/tcp': null },
              Networks: { bridge: { IPAddress: '172.17.0.2' } },
            },
            Config: { Labels: { app: 'x' } },
          }),
      }),
    );
    expect(await b.inspect('abc')).toEqual({
      id: 'abc',
      name: 'web',
      status: InstanceStatus.Stopped,
      ipAddress: '172.17.0.2',
      ports: { '80/tcp': '8080' },
      startedAt: '2026-01-01T00:00:00Z',
      labels: { app: 'x' },
    });
  });

  it('demultiplexes exec output and reads the exit code', async () => {
    const b = new DockerBackend(
      fakeClient({
        execCreate: () => Promise.resolve({ id: 'exec1' }),
        execAttach: () => {
          const conn = new PassThrough();
          conn.end(Buffer.concat([frame(1, 'out\n'), frame(2, 'err\n')]));
          return Promise.resolve(conn);
        },
        execInspect: () => Promise.resolve({ ExitCode: 3, Running: false }),
      }),
    );
    const extra = new BufferWriter();
    const result = await b.exec('c1', ['sh'], { stdout: extra });
    expect(result).toEqual({ exitCode: 3, stdout: 'out\n', stderr: 'err\n' });
    expect(extra.toString()).toBe('out\n');
  });

  it('lists containers with filters', async () => {
    let options: unknown;
    const b = new DockerBackend(
      fakeClient({
        containerList: (opts: unknown) => {
          options = opts;
          return Promise.resolve([{ Id: '1', Names: ['/one'], State: 'running', Labels: { a: 'b' } }]);
        },
      }),
    );
    expect(await b.listContainers({ label: 'drun.managed=true' })).toEqual([
      { id: '1', name: 'one', status: InstanceStatus.Running, labels: { a: 'b' } },
    ]);
    expect(options).toEqual({ all: true, filters: { label: ['drun.managed=true'] } });
  });

  it('checks images with a reference filter', async () => {
    let options: unknown;
    const b = new DockerBackend(
      fakeClient({
        imageList: (opts: unknown) => {
          options = opts;
          return Promise.resolve([{}]);
        },
      }),
    );
    expect(await b.hasImage('alpine:latest')).toBe(true);
    expect(options).toEqual({ filters: { reference: ['alpine:latest'] } });
  });
});

describe.skipIf(!integrationEnabled)('DockerBackend integration', () => {
  async function ensureAlpine(b: DockerBackend): Promise<void> {
    if (!(await b.hasImage('alpine:latest'))) {
      await b.pullImage('alpine:latest');
    }
  }

  it('checks for an image', async () => {
    const b = await newDockerBackend('');
    try {
      const has = await b.hasImage('alpine:latest');
      expect(typeof has).toBe('boolean');
    } finally {
      await b.close();
    }
  });

  it('runs the container lifecycle', { timeout: 120_000 }, async () => {
    const b = await newDockerBackend('');
    try {
      await ensureAlpine(b);
      const id = await b.create({
        name: 'drun-test-container',
        image: 'alpine:latest',
        command: ['sleep', '30'],
        labels: { 'drun.test': 'true' },
      });
      try {
        await b.start(id);
        let info = await b.inspect(id);
        expect(info.status).toBe(InstanceStatus.Running);
        expect(info.name).toBe('drun-test-container');

        const result = await b.exec(id, ['echo', 'hello']);
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toBe('hello\n');

        await b.stop(id, 5);
        info = await b.inspect(id);
        expect(info.status).not.toBe(InstanceStatus.Running);
      } finally {
        await b.stop(id, 1).catch(() => undefined);
        await b.remove(id).catch(() => undefined);
      }
    } finally {
      await b.close();
    }
  });

  it('lists containers', async () => {
    const b = await newDockerBackend('');
    try {
      expect(Array.isArray(await b.listContainers(null))).toBe(true);
    } finally {
      await b.close();
    }
  });

  it('applies resource limits', { timeout: 120_000 }, async () => {
    const b = await newDockerBackend('');
    try {
      await ensureAlpine(b);
      const id = await b.create({
        name: 'drun-test-resources',
        image: 'alpine:latest',
        command: ['sleep', '10'],
        resources: { memoryMb: 64, cpuCores: 0.5, maxPids: 50 },
      });
      try {
        await b.start(id);
        expect((await b.inspect(id)).status).toBe(InstanceStatus.Running);
      } finally {
        await b.stop(id, 1).catch(() => undefined);
        await b.remove(id).catch(() => undefined);
      }
    } finally {
      await b.close();
    }
  });
});
