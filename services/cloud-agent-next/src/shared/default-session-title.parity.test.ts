import { describe, expect, it } from 'vitest';
import * as canonical from '@kilocode/session-ingest-contracts';
import * as mirrored from './default-session-title.js';

describe('default session title parity', () => {
  it('matches the canonical placeholder pattern', () => {
    expect(mirrored.DEFAULT_SESSION_TITLE_PATTERN.source).toBe(
      canonical.DEFAULT_SESSION_TITLE_PATTERN.source
    );
    expect(mirrored.DEFAULT_SESSION_TITLE_PATTERN.flags).toBe(
      canonical.DEFAULT_SESSION_TITLE_PATTERN.flags
    );
  });

  it('formats every kind and date input like the canonical helper', () => {
    const timestamps = [
      0,
      Date.UTC(2026, 11, 21, 1, 2, 3, 4),
      new Date(Date.UTC(2025, 0, 1, 0, 0, 0, 999)),
    ];
    for (const kind of ['root', 'child'] as const) {
      for (const now of timestamps) {
        expect(mirrored.formatDefaultSessionTitle(kind, now)).toBe(
          canonical.formatDefaultSessionTitle(kind, now)
        );
      }
    }
    expect(mirrored.formatDefaultSessionTitle()).toMatch(canonical.DEFAULT_SESSION_TITLE_PATTERN);
  });

  it('detects placeholder titles like the canonical helper', () => {
    const timestamps = [0, Date.UTC(2026, 11, 21, 1, 2, 3, 4)];
    const titles: Array<string | null | undefined> = [
      null,
      undefined,
      '',
      'Named session',
      'New session - 2026-12-21T01:02:03.004Z',
      'New session - 2026-12-21',
      'Child session - 2026-12-21T01:02:03.004Z',
      'Child session - 2026-12-21T01:02:03.005Z',
      'Other session - 2026-12-21T01:02:03.004Z',
      '  New session - 2026-12-21T01:02:03.004Z  ',
      '  Child session - 2026-12-21T01:02:03.004Z  ',
      '  Named session  ',
      ...timestamps.flatMap(now => [
        mirrored.formatDefaultSessionTitle('root', now),
        mirrored.formatDefaultSessionTitle('child', now),
      ]),
    ];
    for (const title of titles) {
      expect(mirrored.isDefaultSessionTitle(title)).toBe(canonical.isDefaultSessionTitle(title));
    }
  });
});
