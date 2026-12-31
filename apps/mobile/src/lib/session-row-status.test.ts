import { describe, expect, it } from 'vitest';

import { selectSessionRowLiveStatus, selectSessionRowStatusKind } from './session-row-status';

describe('selectSessionRowLiveStatus', () => {
  it('pairs the idle glyph with the Idle label for an idle session', () => {
    expect(selectSessionRowLiveStatus('idle')).toEqual({
      glyphKind: 'idle',
      labelKey: 'common.idle',
    });
  });

  it.each([undefined, null, 'running', 'needsInput', 'scheduled'] as const)(
    'pairs the running glyph with the Working label for %s',
    statusKind => {
      expect(selectSessionRowLiveStatus(statusKind)).toEqual({
        glyphKind: 'running',
        labelKey: 'common.working',
      });
    }
  );
});

describe('selectSessionRowStatusKind', () => {
  it('keeps needsInput > scheduled > live > none precedence', () => {
    expect(
      selectSessionRowStatusKind({ needsInput: true, statusKind: 'scheduled', live: true })
    ).toBe('needsInput');
    expect(
      selectSessionRowStatusKind({ needsInput: false, statusKind: 'scheduled', live: true })
    ).toBe('scheduled');
    expect(selectSessionRowStatusKind({ needsInput: false, statusKind: null, live: true })).toBe(
      'live'
    );
    expect(selectSessionRowStatusKind({ needsInput: false, statusKind: null, live: false })).toBe(
      'none'
    );
  });
});
