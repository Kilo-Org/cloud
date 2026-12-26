import { formatSessionDate } from './shared-session-meta';

describe('formatSessionDate', () => {
  function localMediumDate(iso: string): string {
    return new Intl.DateTimeFormat('en-US', { dateStyle: 'medium' }).format(new Date(iso));
  }

  it('formats an ISO timestamp as a medium date in the runtime timezone', () => {
    expect(formatSessionDate('2026-08-19T12:00:00.000Z')).toBe(
      localMediumDate('2026-08-19T12:00:00.000Z')
    );
  });

  it('formats Postgres-style timestamps with a space separator', () => {
    expect(formatSessionDate('2026-08-19 19:28:42.33099+00')).toBe(
      localMediumDate('2026-08-19T19:28:42.33099Z')
    );
  });

  it('returns null for missing or invalid dates', () => {
    expect(formatSessionDate(null)).toBeNull();
    expect(formatSessionDate('not-a-date')).toBeNull();
  });
});
