import { describe, expect, it } from 'vitest';

import { buildContextWindow } from './context-window';

describe('buildContextWindow', () => {
  it('builds the first window from the gap start', () => {
    expect(buildContextWindow({ startLine: 10, endLine: 100, windowSize: 20 })).toEqual({
      startLine: 10,
      endLine: 29,
    });
  });

  it('builds a continuation window from the remaining gap start', () => {
    expect(buildContextWindow({ startLine: 30, endLine: 100, windowSize: 20 })).toEqual({
      startLine: 30,
      endLine: 49,
    });
  });

  it('clamps the window by the gap endLine', () => {
    expect(buildContextWindow({ startLine: 90, endLine: 100, windowSize: 20 })).toEqual({
      startLine: 90,
      endLine: 100,
    });
  });
});
