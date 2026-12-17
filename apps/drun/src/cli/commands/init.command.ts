import { existsSync, writeFileSync } from 'node:fs';
import { Command } from 'nest-commander';
import { AppContext } from '@/cli/app-context';
import { DrunCommand } from '@/cli/framework/drun-command';
import { boolFlag, type FlagValues } from '@/cli/framework/flags';
import type { CommandSpec } from '@/cli/framework/types';
import { wrapError } from '@/common/errors';
import { Detector, Language } from '@/config/detect';

/** The `.drun.yaml` written by `drun init` for each detected language. */
export function generateConfig(lang: Language): string {
  switch (lang) {
    case Language.Go:
      return `image: "golang:1.22"
workdir: "/workspace"

setup:
  deps:
    command: "go mod download"
    triggers:
      - "go.mod"
      - "go.sum"

mounts:
  - source: "."
    target: "/workspace"

scripts:
  build:
    command: "go build ./..."
    description: "Build all packages"

  test:
    command: "go test -race ./..."
    description: "Run tests with race detector"

  lint:
    command: "go vet ./..."
    description: "Run linter"
`;
    case Language.Node:
      return `image: "node:20"
workdir: "/workspace"

setup:
  deps:
    command: "npm install"
    triggers:
      - "package.json"
      - "package-lock.json"

mounts:
  - source: "."
    target: "/workspace"

scripts:
  dev:
    command: "npm run dev"
    description: "Start development server"

  build:
    command: "npm run build"
    description: "Build for production"

  test:
    command: "npm test"
    description: "Run tests"
`;
    case Language.Python:
      return `image: "python:3.12-slim"
workdir: "/workspace"

setup:
  deps:
    command: "pip install -r requirements.txt"
    triggers:
      - "requirements.txt"
      - "pyproject.toml"

mounts:
  - source: "."
    target: "/workspace"

scripts:
  run:
    command: "python main.py"
    description: "Run the application"

  test:
    command: "python -m pytest"
    description: "Run tests"
`;
    case Language.Rust:
      return `image: "rust:latest"
workdir: "/workspace"

setup:
  deps:
    command: "cargo fetch"
    triggers:
      - "Cargo.toml"
      - "Cargo.lock"

mounts:
  - source: "."
    target: "/workspace"

scripts:
  build:
    command: "cargo build"
    description: "Build the project"

  test:
    command: "cargo test"
    description: "Run tests"

  run:
    command: "cargo run"
    description: "Build and run"
`;
    case Language.Odin:
      return `image: "ubuntu:22.04"
workdir: "/workspace"

setup:
  packages:
    - curl
    - clang
    - llvm

mounts:
  - source: "."
    target: "/workspace"

scripts:
  build:
    command: "odin build ."
    description: "Build the project"

  run:
    command: "odin run ."
    description: "Build and run"
`;
    default:
      return `image: "ubuntu:22.04"
workdir: "/workspace"

setup:
  packages: []

mounts:
  - source: "."
    target: "/workspace"

scripts:
  shell:
    command: "/bin/bash"
    description: "Open a shell"
`;
  }
}

@Command({ name: 'init' })
export class InitCommand extends DrunCommand {
  protected readonly spec: CommandSpec = {
    use: 'init',
    short: 'Initialize a .drun.yaml configuration',
    long: `Initialize a new .drun.yaml configuration file in the current directory.
Automatically detects the project language and applies an appropriate preset.`,
    example: `  drun init
  drun init --force`,
    flags: [boolFlag('force', 'f', 'Overwrite existing config')],
  };

  constructor(app: AppContext) {
    super(app);
  }

  protected execute(_args: string[], flags: FlagValues): Promise<void> {
    const cwd = process.cwd();
    // Go builds the path with a literal "/" separator; keep it for identical output.
    const configPath = `${cwd}/.drun.yaml`;

    if (existsSync(configPath) && !flags.bool('force')) {
      throw new Error('.drun.yaml already exists (use --force to overwrite)');
    }

    const detected = new Detector(cwd).detect();

    if (!this.app.options.quiet) {
      if (detected !== '') {
        process.stdout.write(`Detected project type: ${detected}\n`);
      } else {
        process.stdout.write('No specific project type detected, using defaults\n');
      }
    }

    try {
      writeFileSync(configPath, generateConfig(detected), { mode: 0o644 });
    } catch (err) {
      throw wrapError('failed to write config', err);
    }

    process.stdout.write(`Created ${configPath}\n`);
    return Promise.resolve();
  }
}
