import { describe, expect, it } from 'bun:test';
import { findModel } from '../model-catalog';

describe('findModel with configuration suffixes', () => {
  it('finds the catalog entry whichever order [1m] and (level) come in', () => {
    expect(findModel('claude', 'claude-opus-5-5(high)[1m]')?.id).toBe('claude-opus-5-5');
    expect(findModel('claude', 'claude-opus-5-5[1m](high)')?.id).toBe('claude-opus-5-5');
  });
});
