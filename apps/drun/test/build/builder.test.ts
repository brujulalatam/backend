import { describe, expect, it } from 'vitest';
import { BufferWriter } from '@/common/writer';
import { Config } from '@/config/config';
import { SetupConfig, SetupStep } from '@/config/setup';
import { BuildOptions, Builder, parseBuildOutput, type BuildResult, type DryRunResult } from '@/build/builder';
import { Cache, CacheEntry } from '@/build/cache';
import { tempDir } from '@test/support/testutil';

function newTestBuilder(): { builder: Builder; cache: Cache } {
  const cache = new Cache(tempDir());
  return { builder: new Builder(null, cache), cache };
}

describe('Builder', () => {
  it('TestBuilderNew', () => {
    const { builder } = newTestBuilder();
    expect(builder).toBeDefined();
  });

  it('TestBuilderGenerateDockerfile', () => {
    const { builder } = newTestBuilder();
    const dockerfile = builder.generateDockerfile(new Config({ image: 'golang:1.22', workdir: '/workspace' }));
    expect(dockerfile).toContain('FROM golang:1.22');
    expect(dockerfile).toContain('WORKDIR /workspace');
  });

  it('TestBuilderGenerateBuildKey', () => {
    const { builder } = newTestBuilder();
    const cfg = new Config({ image: 'golang:1.22', workdir: '/workspace' });

    const key1 = builder.generateBuildKey(cfg);
    expect(key1).not.toBe('');
    expect(key1).toHaveLength(24);
    expect(key1.startsWith('drun-')).toBe(true);

    expect(builder.generateBuildKey(cfg)).toBe(key1);

    cfg.image = 'golang:1.23';
    expect(builder.generateBuildKey(cfg)).not.toBe(key1);
  });

  it('TestBuilderDryRun', () => {
    const { builder } = newTestBuilder();
    const cfg = new Config({
      image: 'golang:1.22',
      workdir: '/workspace',
      setup: new SetupConfig({ packages: ['git'] }),
    });

    const result = builder.dryRun(cfg);
    expect(result.dockerfile).toContain('FROM golang:1.22');
    expect(result.dockerfile).toContain('apt-get');
    expect(result.buildKey).not.toBe('');
    expect(result.cached).toBe(false);
  });

  it('TestBuilderDryRunCached', () => {
    const { builder, cache } = newTestBuilder();
    const cfg = new Config({ image: 'golang:1.22', workdir: '/workspace' });

    const result1 = builder.dryRun(cfg);
    expect(result1.cached).toBe(false);

    cache.put(new CacheEntry({ key: result1.buildKey, imageId: 'sha256:abc123' }));

    const result2 = builder.dryRun(cfg);
    expect(result2.cached).toBe(true);
    expect(result2.imageId).toBe('sha256:abc123');
  });

  it('TestBuildOptionsStruct', () => {
    const opts = new BuildOptions({ noCache: true, forceBuild: true });
    expect(opts.noCache).toBe(true);
    expect(opts.forceBuild).toBe(true);
  });

  it('TestBuildOptionsWithOutput', () => {
    const buf = new BufferWriter();
    const opts = new BuildOptions({ output: buf });
    expect(opts.output).toBe(buf);
  });

  it('builds options fluently (NewBuildOptions().WithOutput().WithTags())', () => {
    const buf = new BufferWriter();
    const opts = new BuildOptions().withOutput(buf).withTags('drun-test:a', 'drun-test:b').withNoCache();
    expect(opts.output).toBe(buf);
    expect(opts.tags).toEqual(['drun-test:a', 'drun-test:b']);
    expect(opts.noCache).toBe(true);
    expect(opts.forceBuild).toBe(false);
  });

  it('TestBuildResultStruct', () => {
    const result: BuildResult = { imageId: 'sha256:abc123def456', buildKey: 'key123', cached: false };
    expect(result.imageId).toBe('sha256:abc123def456');
    expect(result.buildKey).toBe('key123');
    expect(result.cached).toBe(false);
    result.cached = true;
    expect(result.cached).toBe(true);
  });

  it('TestDryRunResultStruct', () => {
    const result: DryRunResult = { dockerfile: 'FROM golang:1.22', buildKey: 'key123', cached: false };
    expect(result.dockerfile).toContain('FROM golang:1.22');
    expect(result.buildKey).toBe('key123');
    expect(result.cached).toBe(false);
    result.cached = true;
    result.imageId = 'sha256:cached123';
    expect(result.cached).toBe(true);
    expect(result.imageId).toBe('sha256:cached123');
  });

  it('TestBuilderGenerateDockerfileWithSteps', () => {
    const { builder } = newTestBuilder();
    const cfg = new Config({
      image: 'golang:1.22',
      workdir: '/workspace',
      setup: new SetupConfig({
        steps: [
          new SetupStep({ name: 'tools', run: 'go install tool@latest' }),
          new SetupStep({ name: 'gen', run: 'go generate ./...', dependsOn: ['tools'] }),
        ],
      }),
    });

    const dockerfile = builder.generateDockerfile(cfg);
    expect(dockerfile.indexOf('tool@latest')).toBeLessThan(dockerfile.indexOf('go generate'));
  });

  it('TestBuilderIsCached', () => {
    const { builder, cache } = newTestBuilder();
    const cfg = new Config({ image: 'golang:1.22', workdir: '/workspace' });

    let result = builder.isCached(cfg);
    expect(result.cached).toBe(false);
    expect(result.imageId).toBe('');

    cache.put(new CacheEntry({ key: builder.generateBuildKey(cfg), imageId: 'sha256:test123' }));

    result = builder.isCached(cfg);
    expect(result.cached).toBe(true);
    expect(result.imageId).toBe('sha256:test123');
  });

  it('returns the cached image from build without a Docker client', async () => {
    const { builder, cache } = newTestBuilder();
    const cfg = new Config({ image: 'golang:1.22', workdir: '/workspace' });
    cache.put(new CacheEntry({ key: builder.generateBuildKey(cfg), imageId: 'sha256:cached' }));

    const result = await builder.build(cfg, new BuildOptions());
    expect(result.cached).toBe(true);
    expect(result.imageId).toBe('sha256:cached');
  });

  it('fails a build without a Docker client', async () => {
    const { builder } = newTestBuilder();
    const cfg = new Config({ image: 'golang:1.22', workdir: '/workspace' });
    await expect(builder.build(cfg, new BuildOptions())).rejects.toThrow('no Docker client available');
  });
});

describe('parseBuildOutput', () => {
  it('TestParseBuildOutputSuccess', async () => {
    const input = `{"stream":"Step 1/3 : FROM golang:1.22\\n"}
{"stream":" ---\\u003e abc123\\n"}
{"stream":"Step 2/3 : WORKDIR /workspace\\n"}
{"stream":" ---\\u003e def456\\n"}
{"stream":"Successfully built abc123def456\\n"}
{"aux":{"ID":"sha256:abc123def456789"}}
`;
    const output = new BufferWriter();
    const imageId = await parseBuildOutput(input, output);
    expect(imageId).toBe('sha256:abc123def456789');
    expect(output.toString()).toContain('Step 1/3');
    expect(output.toString()).toContain('Successfully built');
  });

  it('TestParseBuildOutputError', async () => {
    const input = `{"stream":"Step 1/2 : FROM nonexistent:image\\n"}
{"errorDetail":{"message":"pull access denied for nonexistent"},"error":"pull access denied for nonexistent"}
`;
    await expect(parseBuildOutput(input, new BufferWriter())).rejects.toThrow('pull access denied');
  });

  it('TestParseBuildOutputStreamsToWriter', async () => {
    const input = `{"stream":"Building layer 1\\n"}
{"stream":"Building layer 2\\n"}
{"stream":"Building layer 3\\n"}
{"aux":{"ID":"sha256:final123"}}
`;
    const output = new BufferWriter();
    await parseBuildOutput(input, output);
    expect(output.toString()).toContain('Building layer 1');
    expect(output.toString()).toContain('Building layer 2');
    expect(output.toString()).toContain('Building layer 3');
  });

  it('TestParseBuildOutputNilWriter', async () => {
    const input = `{"stream":"Some output\\n"}
{"aux":{"ID":"sha256:test123"}}
`;
    expect(await parseBuildOutput(input, null)).toBe('sha256:test123');
  });

  it('TestParseBuildOutputMalformedJSON', async () => {
    const input = `{"stream":"Valid line\\n"}
not valid json
{"aux":{"ID":"sha256:test123"}}
`;
    const output = new BufferWriter();
    expect(await parseBuildOutput(input, output)).toBe('sha256:test123');
    expect(output.toString()).toContain('Valid line');
  });

  it('TestParseBuildOutputNoImageID', async () => {
    const input = `{"stream":"Step 1/1 : FROM alpine\\n"}
{"stream":"Successfully built but missing aux\\n"}
`;
    await expect(parseBuildOutput(input, new BufferWriter())).rejects.toThrow('no image ID found');
  });

  it('TestParseBuildOutputWithStatus', async () => {
    const input = `{"status":"Pulling from library/golang"}
{"status":"Digest: sha256:abc123"}
{"status":"Status: Downloaded newer image"}
{"stream":"Step 1/1 : FROM golang:1.22\\n"}
{"aux":{"ID":"sha256:built123"}}
`;
    const output = new BufferWriter();
    expect(await parseBuildOutput(input, output)).toBe('sha256:built123');
    expect(output.toString()).toContain('Pulling from library/golang');
  });
});
