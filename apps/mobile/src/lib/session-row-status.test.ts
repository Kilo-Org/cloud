import { describe, expect, it } from 'vitest';

import { selectSessionRowLivePresentation, selectSessionRowStatusKind } from './session-row-status';

describe('selectSessionRowLivePresentation', () => {
  it('maps idle to the idle glyph and label', () => {
    expect(selectSessionRowLivePresentation('idle')).toEqual({
      glyphKind: 'idle',
      labelKey: 'common.idle',
    });
  });

  it('maps running and other known kinds to the running glyph and working label', () => {
    expect(selectSessionRowLivePresentation('running')).toEqual({
      glyphKind: 'running',
      labelKey: 'common.working',
    });
    expect(selectSessionRowLivePresentation('needsInput')).toEqual({
      glyphKind: 'running',
      labelKey: 'common.working',
    });
  });

  it('keeps the running glyph and static LIVE word when the kind is absent', () => {
    expect(selectSessionRowLivePresentation(null)).toEqual({
      glyphKind: 'running',
      labelKey: 'agents.sessionList.live',
    });
    expect(selectSessionRowLivePresentation(undefined)).toEqual({
      glyphKind: 'running',
      labelKey: 'agents.sessionList.live',
    });
  });
});

describe('selectSessionRowStatusKind', () => {
  it('keeps needsInput over scheduled over live over none', () => {
    expect(
      selectSessionRowStatusKind({ needsInput: true, statusKind: 'scheduled', live: true })
    ).toBe('needsInput');
    expect(
      selectSessionRowStatusKind({ needsInput: false, statusKind: 'scheduled', live: true })
    ).toBe('scheduled');
    expect(
      selectSessionRowStatusKind({ needsInput: false, statusKind: 'running', live: true })
    ).toBe('live');
    expect(
      selectSessionRowStatusKind({ needsInput: false, statusKind: 'running', live: false })
    ).toBe('none');
  });
});
