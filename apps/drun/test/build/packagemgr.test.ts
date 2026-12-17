import { describe, expect, it } from 'vitest';
import { detectPackageManager, generateInstallCommand, PackageManager, packageManagerString } from '@/build/packagemgr';

describe('detectPackageManager', () => {
  it.each([
    'debian:latest',
    'debian:bullseye',
    'ubuntu:22.04',
    'ubuntu:latest',
    'golang:1.22',
    'golang:latest',
    'python:3.12',
    'python:3.12-slim',
    'node:20',
    'node:20-slim',
    'rust:1.75',
    'rust:latest',
  ])('TestDetectPackageManagerApt %s', (image) => {
    expect(detectPackageManager(image)).toBe(PackageManager.Apt);
  });

  it.each(['alpine:latest', 'alpine:3.19', 'golang:1.22-alpine', 'python:3.12-alpine', 'node:20-alpine'])(
    'TestDetectPackageManagerApk %s',
    (image) => {
      expect(detectPackageManager(image)).toBe(PackageManager.Apk);
    },
  );

  it.each(['centos:7', 'centos:latest', 'amazonlinux:2', 'amazonlinux:2023'])(
    'TestDetectPackageManagerYum %s',
    (image) => {
      expect(detectPackageManager(image)).toBe(PackageManager.Yum);
    },
  );

  it.each(['fedora:39', 'fedora:latest', 'rockylinux:9', 'rockylinux:latest', 'almalinux:9', 'almalinux:latest'])(
    'TestDetectPackageManagerDnf %s',
    (image) => {
      expect(detectPackageManager(image)).toBe(PackageManager.Dnf);
    },
  );

  it.each(['scratch', 'busybox', 'custom-image:latest', 'myregistry.com/myimage:v1'])(
    'TestDetectPackageManagerUnknown %s',
    (image) => {
      expect(detectPackageManager(image)).toBe(PackageManager.Unknown);
    },
  );

  it.each([
    ['docker.io/library/ubuntu:22.04', PackageManager.Apt],
    ['gcr.io/distroless/base-debian11', PackageManager.Apt],
    ['quay.io/fedora/fedora:latest', PackageManager.Dnf],
    ['registry.access.redhat.com/ubi8', PackageManager.Dnf],
  ] as const)('TestDetectPackageManagerWithRegistry %s', (image, expected) => {
    expect(detectPackageManager(image)).toBe(expected);
  });
});

describe('generateInstallCommand', () => {
  it('TestGenerateInstallCommandApt', () => {
    expect(generateInstallCommand(PackageManager.Apt, ['git', 'curl', 'make'])).toBe(
      'apt-get update && apt-get install -y --no-install-recommends git curl make && rm -rf /var/lib/apt/lists/*',
    );
  });

  it('TestGenerateInstallCommandApk', () => {
    expect(generateInstallCommand(PackageManager.Apk, ['git', 'curl', 'make'])).toBe(
      'apk add --no-cache git curl make',
    );
  });

  it('TestGenerateInstallCommandYum', () => {
    expect(generateInstallCommand(PackageManager.Yum, ['git', 'curl', 'make'])).toBe(
      'yum install -y git curl make && yum clean all',
    );
  });

  it('TestGenerateInstallCommandDnf', () => {
    expect(generateInstallCommand(PackageManager.Dnf, ['git', 'curl', 'make'])).toBe(
      'dnf install -y git curl make && dnf clean all',
    );
  });

  it('TestGenerateInstallCommandUnknown', () => {
    expect(generateInstallCommand(PackageManager.Unknown, ['git', 'curl'])).toBe('');
  });

  it('TestGenerateInstallCommandEmpty', () => {
    expect(generateInstallCommand(PackageManager.Apt, [])).toBe('');
  });

  it('TestGenerateInstallCommandSingle', () => {
    expect(generateInstallCommand(PackageManager.Apt, ['git'])).toBe(
      'apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*',
    );
  });
});

describe('packageManagerString', () => {
  it.each([
    [PackageManager.Apt, 'apt'],
    [PackageManager.Apk, 'apk'],
    [PackageManager.Yum, 'yum'],
    [PackageManager.Dnf, 'dnf'],
    [PackageManager.Unknown, 'unknown'],
  ] as const)('TestPackageManagerString %s', (pm, expected) => {
    expect(packageManagerString(pm)).toBe(expected);
  });
});
