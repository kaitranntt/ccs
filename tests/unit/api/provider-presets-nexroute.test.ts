import { describe, expect, it } from 'bun:test';
import { getPresetById, isValidPresetId } from '../../../src/api/services/provider-presets';
import { PROVIDER_PRESET_IDS } from '../../../src/shared/provider-preset-catalog';

describe('provider-presets-nexroute', () => {
  it('registers nexroute in PROVIDER_PRESET_IDS', () => {
    expect(PROVIDER_PRESET_IDS).toContain('nexroute');
    expect(isValidPresetId('nexroute')).toBe(true);
  });

  it('uses the OpenAI-compatible base URL with a /v1 suffix', () => {
    const preset = getPresetById('nexroute');
    expect(preset?.id).toBe('nexroute');
    expect(preset?.baseUrl).toBe('https://nexroute.run/v1');
    expect(preset?.defaultProfileName).toBe('nexroute');
  });

  it('pins a bare default model id', () => {
    const preset = getPresetById('nexroute');
    expect(preset?.defaultModel).toBe('gpt-oss-120b');
  });

  it('requires an API key', () => {
    const preset = getPresetById('nexroute');
    expect(preset?.requiresApiKey).toBe(true);
    expect(preset?.apiKeyPlaceholder).toBe('sk-live-...');
  });

  it('is an alternative, non-featured provider', () => {
    const preset = getPresetById('nexroute');
    expect(preset?.category).toBe('alternative');
    expect(preset?.featured).toBeUndefined();
  });

  it('normalizes whitespace and case in the preset id', () => {
    expect(getPresetById('  NexRoute  ')?.id).toBe('nexroute');
  });

  it('does not resolve partial or invalid ids', () => {
    expect(getPresetById('nexroute-invalid')).toBeUndefined();
    expect(isValidPresetId('cloudg')).toBe(false);
  });
});
