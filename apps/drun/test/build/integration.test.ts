import { afterAll, describe, expect, it } from 'vitest';
import { BufferWriter } from '@/common/writer';
import { Config } from '@/config/config';
import { SetupConfig } from '@/config/setup';
import { Builder, newBuildOptions } from '@/build/builder';
import { Cache } from '@/build/cache';
import { newClient, type RuntimeClient } from '@/runtime/client';
import { integrationEnabled, tempDir } from '@test/support/testutil';

/** Port of the Go `//go:build integration` tests; they need a Docker daemon (`DRUN_INTEGRATION=1`). */
describe.skipIf(!integrationEnabled)('build integration', () => {
  const createdTags: string[] = [];
  let client: RuntimeClient | undefined;

  const getClient = async (): Promise<RuntimeClient> => {
    client ??= await newClient();
    return client;
  };

  afterAll(async () => {
    if (!client) {
      return;
    }
    for (const tag of createdTags) {
      try {
        await client.imageRemove(tag, { force: true });
      } catch {
        // Best-effort cleanup of the test images.
      }
    }
    await client.close();
  });

  it('TestBuildImageIntegration', { timeout: 300_000 }, async () => {
    const docker = await getClient();
    const builder = new Builder(docker.client, new Cache(tempDir()));
    const cfg = new Config({ image: 'alpine:latest', workdir: '/app' });

    const output = new BufferWriter();
    createdTags.push('drun-test:integration');
    const result = await builder.build(cfg, newBuildOptions().withOutput(output).withTags('drun-test:integration'));

    expect(result.imageId, `Build output:\n${output.toString()}`).not.toBe('');
    expect(result.imageId).toContain('sha256:');
  });

  it('TestBuildImageWithPackagesIntegration', { timeout: 300_000 }, async () => {
    const docker = await getClient();
    const builder = new Builder(docker.client, new Cache(tempDir()));
    const cfg = new Config({
      image: 'alpine:latest',
      workdir: '/app',
      setup: new SetupConfig({ packages: ['curl', 'jq'] }),
    });

    const output = new BufferWriter();
    createdTags.push('drun-test:packages');
    const result = await builder.build(cfg, newBuildOptions().withOutput(output).withTags('drun-test:packages'));

    expect(result.imageId).not.toBe('');
    expect(output.toString()).toContain('apk');
  });
});
