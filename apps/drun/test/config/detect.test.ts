import { describe, expect, it } from 'vitest';
import { Detector, Language } from '@/config/detect';
import { tempDir, tempFileInDir } from '@test/support/testutil';

function detectWith(files: Record<string, string>): Language {
  const dir = tempDir();
  for (const [name, content] of Object.entries(files)) {
    tempFileInDir(dir, name, content);
  }
  return new Detector(dir).detect();
}

describe('Detector', () => {
  it.each([
    ['go.mod', 'module test\n\ngo 1.22\n', Language.Go],
    ['go.sum', 'github.com/something v1.0.0\n', Language.Go],
    ['package.json', '{"name": "test"}', Language.Node],
    ['yarn.lock', '# yarn lockfile', Language.Node],
    ['pnpm-lock.yaml', 'lockfileVersion: 6.0', Language.Node],
    ['requirements.txt', 'flask==2.0.0\n', Language.Python],
    ['pyproject.toml', '[project]\nname = "test"', Language.Python],
    ['setup.py', 'from setuptools import setup', Language.Python],
    ['Cargo.toml', '[package]\nname = "test"', Language.Rust],
    ['main.odin', 'package main', Language.Odin],
    ['src/main.odin', 'package main', Language.Odin],
  ])('detects %s', (file, content, expected) => {
    expect(detectWith({ [file]: content })).toBe(expected);
  });

  it('detects multiple languages with Go first', () => {
    const dir = tempDir();
    tempFileInDir(dir, 'go.mod', 'module test');
    tempFileInDir(dir, 'package.json', '{"name": "test"}');
    const detector = new Detector(dir);
    expect(detector.detect()).toBe(Language.Go);
    const langs = detector.detectAll();
    expect(langs).toContain(Language.Go);
    expect(langs).toContain(Language.Node);
  });

  it('detects nothing in an empty directory', () => {
    expect(new Detector(tempDir()).detect()).toBe('');
  });

  it('gives Go the highest priority', () => {
    expect(detectWith({ 'go.mod': 'module test', 'Cargo.toml': '[package]', 'package.json': '{}' })).toBe(Language.Go);
  });

  it('uses the Go language strings', () => {
    expect(Language.Go).toBe('go');
    expect(Language.Node).toBe('node');
    expect(Language.Python).toBe('python');
    expect(Language.Rust).toBe('rust');
    expect(Language.Odin).toBe('odin');
  });
});
