import { describe, expect, it } from 'bun:test';
import { getPresetById, isValidPresetId } from '../../../src/api/services/provider-presets';
import { PROVIDER_PRESET_IDS } from '../../../src/shared/provider-preset-catalog';

describe('provider-presets-worldrouter', () => {
  it('registers worldrouter in PROVIDER_PRESET_IDS', () => {
    expect(PROVIDER_PRESET_IDS).toContain('worldrouter');
    expect(isValidPresetId('worldrouter')).toBe(true);
  });

  it('uses the OpenAI-compatible base URL with a /v1 suffix', () => {
    const preset = getPresetById('worldrouter');
    expect(preset?.id).toBe('worldrouter');
    expect(preset?.baseUrl).toBe('https://inference-api.worldrouter.ai/v1');
    expect(preset?.defaultProfileName).toBe('worldrouter');
  });

  it('pins the default model to the value-lite route', () => {
    const preset = getPresetById('worldrouter');
    expect(preset?.defaultModel).toBe('claude-opus-5-5:value-lite');
  });

  it('requires an API key', () => {
    const preset = getPresetById('worldrouter');
    expect(preset?.requiresApiKey).toBe(true);
    expect(preset?.apiKeyPlaceholder).toBe('sk-...');
  });

  it('is an alternative, non-featured provider', () => {
    const preset = getPresetById('worldrouter');
    expect(preset?.category).toBe('alternative');
    expect(preset?.featured).toBeUndefined();
  });

  it('normalizes whitespace and case in the preset id', () => {
    expect(getPresetById('  WorldRouter  ')?.id).toBe('worldrouter');
  });

  it('does not resolve partial or invalid ids', () => {
    expect(getPresetById('worldrouter-invalid')).toBeUndefined();
    expect(isValidPresetId('worldr')).toBe(false);
  });
});
