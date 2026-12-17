import { describe, expect, it } from 'vitest';
import { Config } from '@/config/config';
import { SetupConfig, SetupStep } from '@/config/setup';
import { DockerfileBuilder, generateDockerfile } from '@/build/dockerfile';

const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

describe('DockerfileBuilder', () => {
  it('TestDockerfileBuilderBasic', () => {
    expect(new DockerfileBuilder().from('golang:1.22').toString()).toContain('FROM golang:1.22');
  });

  it('TestDockerfileBuilderWithWorkdir', () => {
    const result = new DockerfileBuilder().from('golang:1.22').workdir('/workspace').toString();
    expect(result).toContain('FROM golang:1.22');
    expect(result).toContain('WORKDIR /workspace');
  });

  it('TestDockerfileBuilderWithRun', () => {
    const result = new DockerfileBuilder()
      .from('ubuntu:22.04')
      .run('apt-get update')
      .run('apt-get install -y git')
      .toString();
    expect(result).toContain('RUN apt-get update');
    expect(result).toContain('RUN apt-get install -y git');
  });

  it('TestDockerfileBuilderWithEnv', () => {
    const result = new DockerfileBuilder()
      .from('golang:1.22')
      .env('GOPATH', '/go')
      .env('PATH', '/go/bin:$PATH')
      .toString();
    expect(result).toContain('ENV GOPATH="/go"');
    expect(result).toContain('ENV PATH="/go/bin:$PATH"');
  });

  it('TestDockerfileBuilderWithLabel', () => {
    const result = new DockerfileBuilder()
      .from('golang:1.22')
      .label('drun.version', '1.0.0')
      .label('drun.project', 'myproject')
      .toString();
    expect(result).toContain('LABEL drun.version="1.0.0"');
    expect(result).toContain('LABEL drun.project="myproject"');
  });

  it('TestDockerfileBuilderWithCopy', () => {
    const result = new DockerfileBuilder()
      .from('golang:1.22')
      .copy('.', '/app')
      .copy('go.mod', '/app/go.mod')
      .toString();
    expect(result).toContain('COPY . /app');
    expect(result).toContain('COPY go.mod /app/go.mod');
  });

  it('TestDockerfileBuilderWithUser', () => {
    expect(new DockerfileBuilder().from('golang:1.22').user('1000:1000').toString()).toContain('USER 1000:1000');
  });

  it('TestDockerfileBuilderWithEntrypoint', () => {
    expect(new DockerfileBuilder().from('golang:1.22').entrypoint('/tini', '--').toString()).toContain(
      'ENTRYPOINT ["/tini", "--"]',
    );
  });

  it('TestDockerfileBuilderWithCmd', () => {
    expect(new DockerfileBuilder().from('golang:1.22').cmd('/bin/bash').toString()).toContain('CMD ["/bin/bash"]');
  });

  it('TestDockerfileBuilderChaining', () => {
    const result = new DockerfileBuilder()
      .from('golang:1.22')
      .workdir('/workspace')
      .env('CGO_ENABLED', '0')
      .run('go mod download')
      .copy('.', '.')
      .cmd('go', 'run', '.')
      .toString();
    const lines = result.split('\n');
    expect(lines.length).toBeGreaterThanOrEqual(5);
    expect(lines[0]?.startsWith('FROM')).toBe(true);
  });

  it('TestDockerfileBuilderComment', () => {
    expect(
      new DockerfileBuilder().from('golang:1.22').comment('Install dependencies').run('apt-get update').toString(),
    ).toContain('# Install dependencies');
  });

  it('TestDockerfileBuilderBlankLine', () => {
    expect(new DockerfileBuilder().from('golang:1.22').blankLine().workdir('/app').toString()).toContain('\n\n');
  });

  it('TestDockerfileBuilderRunCombined', () => {
    const result = new DockerfileBuilder()
      .from('ubuntu:22.04')
      .runCombined(['apt-get update', 'apt-get install -y git', 'rm -rf /var/lib/apt/lists/*'])
      .toString();
    expect(result).toContain('apt-get update &&');
    expect(result).toContain('apt-get install -y git');
    expect(result).toContain('rm -rf /var/lib/apt/lists/*');
    expect(count(result, 'RUN ')).toBe(1);
  });

  it('TestDockerfileBuilderWithShell', () => {
    expect(new DockerfileBuilder().from('ubuntu:22.04').shell('/bin/bash', '-c').toString()).toContain(
      'SHELL ["/bin/bash", "-c"]',
    );
  });

  it('TestDockerfileBuilderWithArg', () => {
    const result = new DockerfileBuilder().from('golang:1.22').arg('VERSION', '1.0.0').arg('BUILD_DATE', '').toString();
    expect(result).toContain('ARG VERSION="1.0.0"');
    expect(result).toContain('ARG BUILD_DATE');
  });

  it('quotes exec-form arguments like Go %q', () => {
    expect(new DockerfileBuilder().cmd('say "hi"', 'a\\b', 'tab\there').toString()).toBe(
      'CMD ["say \\"hi\\"", "a\\\\b", "tab\\there"]',
    );
  });
});

describe('generateDockerfile', () => {
  it('TestGenerateDockerfileBasic', () => {
    const dockerfile = generateDockerfile(new Config({ image: 'golang:1.22', workdir: '/workspace' }));
    expect(dockerfile).toContain('FROM golang:1.22');
    expect(dockerfile).toContain('WORKDIR /workspace');
  });

  it('TestGenerateDockerfileWithPackages', () => {
    const dockerfile = generateDockerfile(
      new Config({
        image: 'ubuntu:22.04',
        workdir: '/workspace',
        setup: new SetupConfig({ packages: ['git', 'curl', 'make'] }),
      }),
    );
    expect(dockerfile).toContain('FROM ubuntu:22.04');
    expect(dockerfile).toContain('apt-get update');
    expect(dockerfile).toContain('apt-get install');
    expect(dockerfile).toContain('git curl make');
  });

  it('TestGenerateDockerfileWithRun', () => {
    const dockerfile = generateDockerfile(
      new Config({
        image: 'golang:1.22',
        workdir: '/workspace',
        setup: new SetupConfig({
          run: [
            'go install github.com/golangci/golangci-lint/cmd/golangci-lint@latest',
            'go install github.com/cosmtrek/air@latest',
          ],
        }),
      }),
    );
    expect(dockerfile).toContain('golangci-lint');
    expect(dockerfile).toContain('air');
  });

  it('TestGenerateDockerfileWithTini', () => {
    const dockerfile = generateDockerfile(
      new Config({ image: 'golang:1.22', workdir: '/workspace', process: { init: true } }),
    );
    expect(dockerfile).toContain('tini');
    expect(dockerfile).toContain('ENTRYPOINT ["/tini", "--"]');
  });

  it('TestGenerateDockerfileWithTiniAlpine', () => {
    const dockerfile = generateDockerfile(
      new Config({ image: 'alpine:3.19', workdir: '/workspace', process: { init: true } }),
    );
    expect(dockerfile).toContain('tini-static');
    expect(dockerfile).toContain('ENTRYPOINT ["/sbin/tini", "--"]');
  });

  it('TestGenerateDockerfileFromInline', () => {
    const inline = `FROM golang:1.22
RUN apt-get update && apt-get install -y protobuf-compiler
WORKDIR /workspace`;
    expect(generateDockerfile(new Config({ dockerfileInline: inline }))).toBe(inline);
  });

  it('TestGenerateDockerfileWithEnv', () => {
    const dockerfile = generateDockerfile(
      new Config({ image: 'golang:1.22', workdir: '/workspace', env: ['CGO_ENABLED=0', 'GOPATH=/go'] }),
    );
    expect(dockerfile).toContain('ENV CGO_ENABLED="0"');
    expect(dockerfile).toContain('ENV GOPATH="/go"');
  });

  it('TestGenerateDockerfileUnknownPackageManager', () => {
    expect(() =>
      generateDockerfile(new Config({ image: 'scratch', workdir: '/', setup: new SetupConfig({ packages: ['git'] }) })),
    ).toThrow('cannot install packages');
  });

  it('TestGenerateDockerfileWithLabels', () => {
    const dockerfile = generateDockerfile(new Config({ image: 'golang:1.22', workdir: '/workspace' }));
    expect(dockerfile).toContain('LABEL');
    expect(dockerfile).toContain('drun.managed');
  });

  it('TestGenerateDockerfileWithSteps', () => {
    const dockerfile = generateDockerfile(
      new Config({
        image: 'golang:1.22',
        workdir: '/workspace',
        setup: new SetupConfig({
          steps: [
            new SetupStep({ name: 'tools', run: 'go install github.com/sqlc-dev/sqlc/cmd/sqlc@latest' }),
            new SetupStep({ name: 'codegen', run: 'go generate ./...', dependsOn: ['tools'] }),
          ],
        }),
      }),
    );
    expect(dockerfile.indexOf('sqlc@latest')).toBeLessThan(dockerfile.indexOf('go generate'));
  });

  it('renders the full Go layout', () => {
    const dockerfile = generateDockerfile(
      new Config({
        image: 'alpine:3.19',
        workdir: '/workspace',
        env: ['A=1'],
        process: { init: true },
        setup: new SetupConfig({ packages: ['git'] }),
      }),
    );
    expect(dockerfile).toBe(
      [
        'FROM alpine:3.19',
        '',
        '# Generated by drun',
        'LABEL drun.managed="true"',
        '',
        '# Install system packages',
        'RUN apk add --no-cache git tini-static',
        '',
        '# Environment variables',
        'ENV A="1"',
        '',
        'WORKDIR /workspace',
        '',
        'ENTRYPOINT ["/sbin/tini", "--"]',
      ].join('\n'),
    );
  });

  it('fails to install tini on an unknown image', () => {
    expect(() => generateDockerfile(new Config({ image: 'scratch', process: { init: true } }))).toThrow(
      'cannot install tini: unknown package manager for image scratch',
    );
  });
});
