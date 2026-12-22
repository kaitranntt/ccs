import { describe, expect, it } from 'bun:test';
import { stripThinkingSuffix, stripThinkingSuffixesFromModelEnv } from '../thinking-config';

describe('stripThinkingSuffix', () => {
  it('removes a level or budget suffix', () => {
    expect(stripThinkingSuffix('claude-opus-5-5(high)')).toBe('claude-opus-5-5');
    expect(stripThinkingSuffix('claude-sonnet-5-5(8192)')).toBe('claude-sonnet-5-5');
  });

  it('keeps [1m] whichever side of the suffix it is on', () => {
    expect(stripThinkingSuffix('claude-opus-5-5(xhigh)[1m]')).toBe('claude-opus-5-5[1m]');
    expect(stripThinkingSuffix('claude-opus-5-5[1m](high)')).toBe('claude-opus-5-5[1m]');
  });

  it('leaves models without a suffix alone', () => {
    expect(stripThinkingSuffix('claude-opus-5-5')).toBe('claude-opus-5-5');
    expect(stripThinkingSuffix('claude-opus-5-5[1m]')).toBe('claude-opus-5-5[1m]');
    expect(stripThinkingSuffix('')).toBe('');
  });
});

describe('stripThinkingSuffixesFromModelEnv', () => {
  it('strips every model env var and leaves other keys untouched', () => {
    const result = stripThinkingSuffixesFromModelEnv({
      ANTHROPIC_MODEL: 'claude-opus-5-5(high)[1m]',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-5(high)',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-5-5(medium)',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-5-5',
      CLAUDE_CODE_SUBAGENT_MODEL: 'claude-sonnet-5-5(low)',
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:8317/api/provider/claude',
    });
    expect(result).toEqual({
      ANTHROPIC_MODEL: 'claude-opus-5-5[1m]',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-5',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-5-5',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-5-5',
      CLAUDE_CODE_SUBAGENT_MODEL: 'claude-sonnet-5-5',
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:8317/api/provider/claude',
    });
  });
});
