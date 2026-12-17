import { describe, expect, it } from 'vitest';
import { decodeConfig } from '@/config/decode';
import { availablePresets, loadPreset, presetExists } from '@/config/presets';

describe('presets', () => {
  it('ships every preset with the package', () => {
    for (const name of availablePresets()) {
      expect(presetExists(name)).toBe(true);
      const cfg = decodeConfig(loadPreset(name));
      expect(cfg.image).not.toBe('');
    }
  });

  it('reports a missing preset', () => {
    expect(presetExists('cobol')).toBe(false);
    expect(() => loadPreset('cobol')).toThrow(/preset "cobol" not found/);
  });

  it('decodes the Go preset', () => {
    const cfg = decodeConfig(loadPreset('go'));
    expect(cfg.image).toBe('golang:1.22');
  });
});
