import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { wrapError } from '@/common/errors';

/**
 * Language presets (the Go `//go:embed *.yaml` files). They ship with the package in
 * `assets/presets/` and are read relative to this module, which sits two levels below the
 * package root both in `src/` (tests) and in `dist/` (build).
 */
const PRESETS_DIR = fileURLToPath(new URL('../../assets/presets/', import.meta.url));

const AVAILABLE = ['go', 'node', 'python', 'rust', 'odin'] as const;

/** Directory holding the preset YAML files. */
export function presetsDir(): string {
  return PRESETS_DIR;
}

/** Raw YAML of a preset; throws when it does not exist. */
export function loadPreset(name: string): string {
  try {
    return readFileSync(`${PRESETS_DIR}${name}.yaml`, 'utf8');
  } catch (err) {
    throw wrapError(`preset "${name}" not found`, err);
  }
}

export function availablePresets(): string[] {
  return [...AVAILABLE];
}

export function presetExists(name: string): boolean {
  try {
    loadPreset(name);
    return true;
  } catch {
    return false;
  }
}
