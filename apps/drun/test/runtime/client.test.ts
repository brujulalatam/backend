import { describe, expect, it } from 'vitest';
import { isError } from '@/common/errors';
import { withTimeout } from '@/common/context';
import { newClient } from '@/runtime/client';
import { Detector, RuntimeNotFoundError, RuntimeType } from '@/runtime/detect';
import { integrationEnabled } from '@test/support/testutil';

describe.skipIf(!integrationEnabled)('newClient (Docker)', () => {
  it('connects to a given runtime', async () => {
    const rt = await new Detector().detect();
    const client = await newClient({ runtime: rt });
    try {
      expect(client.client).toBeDefined();
      expect(client.runtime.type).toBe(rt.type);
    } finally {
      await client.close();
    }
  });

  it('auto-detects the runtime', async () => {
    const client = await newClient();
    try {
      expect(client.client).toBeDefined();
      expect(client.runtime).toBeDefined();
    } finally {
      await client.close();
    }
  });

  it('pings', async () => {
    const client = await newClient();
    const { signal, cancel } = withTimeout(5000);
    try {
      await expect(client.ping(signal)).resolves.toBe('OK');
    } finally {
      cancel();
      await client.close();
    }
  });

  it('reports the API version', async () => {
    const client = await newClient();
    try {
      // Go checked the negotiated ClientVersion(); dockerode talks to the daemon's current API.
      const version = (await client.api.version()) as { ApiVersion?: string };
      expect(version.ApiVersion).toBeTruthy();
    } finally {
      await client.close();
    }
  });

  it('closes', async () => {
    const client = await newClient();
    await expect(client.close()).resolves.toBeUndefined();
  });
});

describe('newClient', () => {
  it('fails with an unreachable runtime', async () => {
    await expect(
      newClient({
        runtime: {
          type: RuntimeType.Custom,
          socketPath: '/nonexistent/socket.sock',
          host: 'unix:///nonexistent/socket.sock',
        },
      }),
    ).rejects.toThrow(/failed to connect to docker/);
  });

  it('fails with RuntimeNotFoundError when nothing is detected', async () => {
    const err = await newClient({
      detectOptions: {
        skipEnv: true,
        orbStackSocket: '/nonexistent/orbstack.sock',
        colimaSocket: '/nonexistent/colima.sock',
        dockerDesktopSocket: '/nonexistent/docker.sock',
        dockerDesktopPipe: '//./pipe/drun-test-no-docker',
      },
    }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(isError(err, RuntimeNotFoundError)).toBe(true);
  });
});
