/* eslint-disable max-lines -- cohesive unit-test suite for session-list-helpers pure functions */
import type * as GitUrlProjectModule from '@kilocode/app-shared/git-url-project';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { KNOWN_PLATFORMS } from '@kilocode/app-shared/platforms';

import { i18n } from '@/i18n';
import { CLOUD_AGENT_CONNECTION_ID } from '@/lib/active-sessions-live';
import { type ActiveSession } from '@/lib/hooks/use-agent-sessions';
import { sessionBranchLabel } from '@/lib/session-branch-label';
import { parseTimestamp, timeAgo } from '@/lib/utils';

import {
  activeSessionMetaTimestamp,
  canExitSessionFromList,
  clearProjectOptionCache,
  composeActiveSessionSpokenMeta,
  composeActiveSessionVisibleMeta,
  expandPlatformFilter,
  formatMeta,
  formatScheduledWake,
  knownPlatformBucket,
  normalisePlatformSelection,
  PLATFORM_FILTERS,
  projectOptionDisplayName,
  projectOptionKey,
  remoteAgentLabel,
  remoteMeta,
  remoteSessionEyebrowLabel,
  remoteSessionEyebrowState,
  repoNameFromGitUrl,
  selectRemoteRowSpokenMeta,
  storedSessionEyebrowLabel,
  storedSessionEyebrowState,
} from './session-list-helpers';
import { sectionAwareTimeMeta } from './session-row-time-meta';
import { composeSessionProvenanceSubtitle } from './session-provenance-subtitle';

const formatGitUrlProjectSpy = vi.hoisted(() => vi.fn());

vi.mock('@kilocode/app-shared/git-url-project', async importOriginal => {
  const actual = await importOriginal<typeof GitUrlProjectModule>();
  formatGitUrlProjectSpy.mockImplementation(actual.formatGitUrlProject);
  return { ...actual, formatGitUrlProject: formatGitUrlProjectSpy };
});

beforeEach(() => {
  clearProjectOptionCache();
  formatGitUrlProjectSpy.mockClear();
});

afterEach(async () => {
  await i18n.changeLanguage('en');
});

function makeActive(over: Partial<ActiveSession> = {}): ActiveSession {
  return {
    id: 'a1',
    status: 'running',
    title: 'test',
    connectionId: 'c1',
    ...over,
  };
}

describe('composeSessionProvenanceSubtitle', () => {
  it('returns "label · #N" when both a branch label and a PR number exist', () => {
    expect(composeSessionProvenanceSubtitle({ branchLabel: 'feature/x', prNumber: 42 })).toBe(
      'feature/x · #42'
    );
  });

  it('returns the label when only a branch label is present', () => {
    expect(composeSessionProvenanceSubtitle({ branchLabel: 'feature/x', prNumber: null })).toBe(
      'feature/x'
    );
    expect(
      composeSessionProvenanceSubtitle({ branchLabel: 'feature/x', prNumber: undefined })
    ).toBe('feature/x');
  });

  it('returns "#N" when only a PR number is present', () => {
    expect(composeSessionProvenanceSubtitle({ branchLabel: null, prNumber: 7 })).toBe('#7');
  });

  it('returns null when neither a branch label nor a PR number is present', () => {
    expect(composeSessionProvenanceSubtitle({ branchLabel: null, prNumber: null })).toBeNull();
    expect(composeSessionProvenanceSubtitle({ branchLabel: null, prNumber: undefined })).toBeNull();
    expect(composeSessionProvenanceSubtitle({ branchLabel: '', prNumber: null })).toBeNull();
    expect(composeSessionProvenanceSubtitle({ branchLabel: '', prNumber: 7 })).toBe('#7');
  });

  it('joins the label without decoding it again', () => {
    // One decode: `a%2520b` decodes to `a%20b`, and composing the label must
    // never turn that into `a b` while the spoken label still says `a%20b`.
    expect(
      composeSessionProvenanceSubtitle({
        branchLabel: sessionBranchLabel('a%2520b'),
        prNumber: null,
      })
    ).toBe('a%20b');
    expect(composeSessionProvenanceSubtitle({ branchLabel: 'a%2520b', prNumber: null })).toBe(
      'a%2520b'
    );
  });
});

describe('canExitSessionFromList', () => {
  it('returns true for a real CLI connection id', () => {
    expect(canExitSessionFromList(makeActive({ connectionId: 'c1' }))).toBe(true);
  });

  it('returns false for the cloud-agent sentinel connection id', () => {
    expect(canExitSessionFromList(makeActive({ connectionId: CLOUD_AGENT_CONNECTION_ID }))).toBe(
      false
    );
  });
});

describe('remoteAgentLabel', () => {
  it('returns the platform label for cli', () => {
    expect(remoteAgentLabel('cli')).toBe('CLI');
  });

  it('returns the platform label for cloud-agent-web', () => {
    expect(remoteAgentLabel('cloud-agent-web')).toBe('CLOUD AGENT');
  });

  it("returns 'LIVE' for undefined", () => {
    expect(remoteAgentLabel(undefined)).toBe('LIVE');
  });

  it("returns 'LIVE' for empty origin", () => {
    expect(remoteAgentLabel('')).toBe('LIVE');
  });

  it("returns 'LIVE' for unknown origin", () => {
    expect(remoteAgentLabel('unknown')).toBe('LIVE');
  });
});

describe('activeSessionMetaTimestamp', () => {
  it('prefers lastActivityAt over updatedAt', () => {
    expect(
      activeSessionMetaTimestamp({
        lastActivityAt: '2024-06-01T00:00:00.000Z',
        updatedAt: '2024-01-01T00:00:00.000Z',
      })
    ).toBe('2024-06-01T00:00:00.000Z');
  });

  it('falls back to updatedAt when lastActivityAt is absent', () => {
    expect(activeSessionMetaTimestamp({ updatedAt: '2024-01-01T00:00:00.000Z' })).toBe(
      '2024-01-01T00:00:00.000Z'
    );
  });

  it('returns undefined when neither timestamp is present', () => {
    expect(activeSessionMetaTimestamp({})).toBeUndefined();
  });
});

describe('remoteMeta', () => {
  it('returns the same relative-time string as formatMeta when updatedAt is present', () => {
    const updatedAt = '2024-01-01T00:00:00.000Z';
    expect(remoteMeta({ updatedAt })).toBe(formatMeta(updatedAt));
    expect(remoteMeta({ updatedAt })).toBe(timeAgo(parseTimestamp(updatedAt)).toUpperCase());
  });

  it('prefers lastActivityAt over updatedAt', () => {
    const lastActivityAt = '2024-06-01T00:00:00.000Z';
    const updatedAt = '2024-01-01T00:00:00.000Z';
    expect(remoteMeta({ lastActivityAt, updatedAt })).toBe(formatMeta(lastActivityAt));
  });

  it('formats the relative time from the caller\u2019s sampled clock', () => {
    // A memoized row cannot read the wall clock behind the memo, so the caller
    // passes the tick that re-rendered it. The same timestamp therefore reads
    // differently for two sampled clocks, and each matches `timeAgo`.
    const updatedAt = '2026-01-01T00:00:00.000Z';
    const base = parseTimestamp(updatedAt).getTime();
    const firstTick = base + 5 * 60_000;
    const laterTick = base + 20 * 60_000;

    expect(remoteMeta({ updatedAt }, firstTick)).toBe(
      timeAgo(parseTimestamp(updatedAt), undefined, firstTick).toUpperCase()
    );
    expect(remoteMeta({ updatedAt }, laterTick)).toBe(
      timeAgo(parseTimestamp(updatedAt), undefined, laterTick).toUpperCase()
    );
    expect(remoteMeta({ updatedAt }, laterTick)).not.toBe(remoteMeta({ updatedAt }, firstTick));
  });

  it('falls back to updatedAt when lastActivityAt is absent', () => {
    const updatedAt = '2024-01-01T00:00:00.000Z';
    expect(remoteMeta({ updatedAt })).toBe(formatMeta(updatedAt));
  });

  it('returns undefined when neither timestamp is present (never idle/busy/retry status words)', () => {
    // Former fallback uppercased session.status into the timestamp slot
    // (BUSY/IDLE/RETRY). Status is no longer a parameter; assert undefined
    // for each status that used to leak, plus a row with no status field.
    // Extra `status` fields stay on the object so a regression that re-reads
    // `.status` would still see them — remoteMeta must ignore them.
    const idleRow: { updatedAt?: string; lastActivityAt?: string; status?: string } = {
      status: 'idle',
    };
    const busyRow: { updatedAt?: string; lastActivityAt?: string; status?: string } = {
      status: 'busy',
    };
    const retryRow: { updatedAt?: string; lastActivityAt?: string; status?: string } = {
      status: 'retry',
    };
    const noStatusRow: { updatedAt?: string; lastActivityAt?: string } = {};
    expect(remoteMeta(idleRow)).toBeUndefined();
    expect(remoteMeta(busyRow)).toBeUndefined();
    expect(remoteMeta(retryRow)).toBeUndefined();
    expect(remoteMeta(noStatusRow)).toBeUndefined();
  });
});

describe('formatMeta (moved helper, regression guard)', () => {
  it('matches the original timeAgo + toUpperCase behavior', () => {
    expect(formatMeta('2024-01-01T00:00:00.000Z')).toBe(
      timeAgo(parseTimestamp('2024-01-01T00:00:00.000Z')).toUpperCase()
    );
  });
  it('omits a missing restored timestamp', () => {
    expect(formatMeta(null)).toBe('');
  });
});

describe('sectionAwareTimeMeta', () => {
  // 2026-10-30T19:00Z is a Friday. The rows below land on the calendar days the
  // Agents list buckets as Today/Yesterday/a weekday in UTC, so each heading is
  // the one that section really renders above the row. The zone is passed in so
  // the suite never depends on the machine it runs on.
  const NOW = new Date('2026-10-30T19:00:00.000Z').getTime();
  const ZONE = 'UTC';
  const HOUR = 60 * 60 * 1000;

  function clockOf(iso: string): string {
    return new Intl.DateTimeFormat('en', {
      hour: 'numeric',
      minute: '2-digit',
      timeZone: ZONE,
    }).format(new Date(iso));
  }

  it('shows the clock time of the row timestamp when the relative label restates the heading', () => {
    const iso = new Date(NOW - 27 * HOUR).toISOString();
    // The premise: the relative label is the section heading itself.
    expect(formatMeta(iso, NOW)).toBe('YESTERDAY');

    expect(sectionAwareTimeMeta(iso, 'Yesterday', { nowMs: NOW, timeZone: ZONE })).toEqual({
      visible: clockOf(iso),
      clock: clockOf(iso),
      spoken: clockOf(iso),
    });
  });

  it('matches a heading already in the eyebrow casing, and every locale casing', async () => {
    const iso = new Date(NOW - 27 * HOUR).toISOString();
    expect(sectionAwareTimeMeta(iso, 'YESTERDAY', { nowMs: NOW, timeZone: ZONE }).clock).toBe(
      clockOf(iso)
    );

    // German heads the section "Gestern" while RelativeTimeFormat says "gestern".
    await i18n.changeLanguage('de');
    expect(formatMeta(iso, NOW)).toBe('GESTERN');
    expect(
      sectionAwareTimeMeta(iso, 'Gestern', { nowMs: NOW, timeZone: ZONE }).clock
    ).not.toBeNull();
  });

  it('counts calendar days, so a 47-hour-old row is not "yesterday"', () => {
    // The shape the History list showed: read on local Tuesday 20:52, a session
    // from local Sunday 21:00 is 47 h 52 m old, so the elapsed-time word is
    // "yesterday" while the heading above it names Sunday.
    const now = new Date('2026-11-10T20:52:00.000Z').getTime();
    const iso = new Date('2026-11-08T21:00:00.000Z').toISOString();
    expect(formatMeta(iso, now)).toBe('YESTERDAY');

    expect(sectionAwareTimeMeta(iso, 'Sunday', { nowMs: now, timeZone: ZONE })).toEqual({
      visible: '2 DAYS AGO',
      clock: null,
      spoken: '2 days ago',
    });
  });

  it('still reaches the clock time for a row the calendar really places yesterday', () => {
    // 26 hours old, but the previous local date: the day word agrees with the
    // heading, so the row shows its clock instead of repeating the section.
    const now = new Date('2026-11-10T12:00:00.000Z').getTime();
    const iso = new Date('2026-11-09T10:00:00.000Z').toISOString();
    expect(sectionAwareTimeMeta(iso, 'Yesterday', { nowMs: now, timeZone: ZONE })).toEqual({
      visible: clockOf(iso),
      clock: clockOf(iso),
      spoken: clockOf(iso),
    });
  });

  it('names the day the given zone shows, not the one the runtime started in', () => {
    // Sunday 21:00 UTC is Monday 11:00 in Kiritimati, and the clock reads
    // Tuesday 23:00 there, so the row is the previous local date and its
    // heading is that day's weekday. In UTC the same row is two dates back, so
    // the label cannot name yesterday under a weekday heading.
    const now = new Date('2026-11-10T09:00:00.000Z').getTime();
    const iso = new Date('2026-11-08T21:00:00.000Z').toISOString();
    expect(
      sectionAwareTimeMeta(iso, 'Monday', { nowMs: now, timeZone: 'Pacific/Kiritimati' })
    ).toEqual({
      visible: 'YESTERDAY',
      clock: null,
      spoken: 'yesterday',
    });
    expect(sectionAwareTimeMeta(iso, 'Sunday', { nowMs: now, timeZone: 'UTC' }).spoken).toBe(
      '2 days ago'
    );
  });

  it('keeps the relative label under a heading it does not repeat', () => {
    const today = new Date(NOW - 3 * HOUR).toISOString();
    expect(sectionAwareTimeMeta(today, 'Today', { nowMs: NOW, timeZone: ZONE })).toEqual({
      visible: '3 HOURS AGO',
      clock: null,
      spoken: '3 hours ago',
    });

    const midWeek = new Date(NOW - 51 * HOUR).toISOString();
    expect(sectionAwareTimeMeta(midWeek, 'Wednesday', { nowMs: NOW, timeZone: ZONE })).toEqual({
      visible: '2 DAYS AGO',
      clock: null,
      spoken: '2 days ago',
    });
  });

  it('keeps the elapsed-time label on a row with no section (Home card, share sheet)', () => {
    // Scope: only rows under a date heading read the calendar. A 47-hour-old
    // row with no heading keeps the label every other surface renders.
    const iso = new Date('2026-11-08T21:00:00.000Z').toISOString();
    const nowMs = new Date('2026-11-10T20:52:00.000Z').getTime();
    expect(sectionAwareTimeMeta(iso, null, { nowMs, timeZone: ZONE })).toEqual({
      visible: 'YESTERDAY',
      clock: null,
      spoken: 'yesterday',
    });
    expect(sectionAwareTimeMeta(iso, undefined, { nowMs, timeZone: ZONE })).toEqual({
      visible: 'YESTERDAY',
      clock: null,
      spoken: 'yesterday',
    });
    // And it is exactly what `formatMeta` draws, not merely a similar word.
    expect(sectionAwareTimeMeta(iso, null, { nowMs, timeZone: ZONE }).visible).toBe(
      formatMeta(iso, nowMs)
    );
  });

  it('omits the meta for an unparseable timestamp instead of inventing a clock', () => {
    expect(
      sectionAwareTimeMeta('not-a-timestamp', 'Yesterday', { nowMs: NOW, timeZone: ZONE })
    ).toEqual({
      visible: '',
      clock: null,
      spoken: '',
    });
  });
});

describe('formatScheduledWake', () => {
  it('returns null when the timestamp does not parse', () => {
    expect(formatScheduledWake('not-a-timestamp')).toBeNull();
    expect(formatScheduledWake('')).toBeNull();
    expect(formatScheduledWake('2026-13-45T99:99:99Z')).toBeNull();
  });

  it('formats a valid ISO wake as a clock time with an hour and a minute', () => {
    const wake = formatScheduledWake('2026-09-24T09:00:00.000Z');
    expect(wake).not.toBeNull();
    expect(wake).toMatch(/\d/);
    expect(wake).toContain(':');
  });

  it('follows the active language (German uses a 24-hour clock)', async () => {
    await i18n.changeLanguage('de');
    const wake = formatScheduledWake('2026-09-24T09:00:00.000Z');
    expect(wake).not.toBeNull();
    expect(wake).not.toMatch(/AM|PM/);
  });
});

describe('expandPlatformFilter (regression guard for filter expansion)', () => {
  it('expands cloud-agent to include cloud-agent-web', () => {
    expect(expandPlatformFilter(['cloud-agent']).toSorted()).toEqual(
      ['cloud-agent', 'cloud-agent-web'].toSorted()
    );
  });

  it('expands extension to vscode and agent-manager', () => {
    expect(expandPlatformFilter(['extension']).toSorted()).toEqual(
      ['agent-manager', 'vscode'].toSorted()
    );
  });

  it('passes through unknown concrete values unchanged', () => {
    expect(expandPlatformFilter(['cli', 'other'])).toEqual(['cli', 'other']);
  });
});

describe('knownPlatformBucket (inverse of expandPlatformFilter)', () => {
  it('folds a platform variant into its filter bucket', () => {
    expect(knownPlatformBucket('cloud-agent-web')).toBe('cloud-agent');
    expect(knownPlatformBucket('vscode')).toBe('extension');
    expect(knownPlatformBucket('agent-manager')).toBe('extension');
  });

  it('returns the bucket itself for a bucket', () => {
    for (const bucket of PLATFORM_FILTERS) {
      expect(knownPlatformBucket(bucket)).toBe(bucket);
    }
  });

  it('returns null for an unknown platform', () => {
    expect(knownPlatformBucket('future-platform')).toBeNull();
    expect(knownPlatformBucket('')).toBeNull();
  });

  it('inverts expandPlatformFilter on every bucket', () => {
    for (const bucket of PLATFORM_FILTERS) {
      for (const platform of expandPlatformFilter([bucket])) {
        expect(knownPlatformBucket(platform)).toBe(bucket);
      }
    }
  });

  it('assigns every known platform to a dedicated non-other bucket in display order', () => {
    for (const platform of KNOWN_PLATFORMS) {
      const bucket = knownPlatformBucket(platform);
      expect(bucket).not.toBeNull();
      expect(bucket).not.toBe('other');
      expect(PLATFORM_FILTERS).toContain(bucket);
    }
    expect(knownPlatformBucket('gastown')).toBe('gastown');
    expect(PLATFORM_FILTERS.indexOf('gastown')).toBeLessThan(PLATFORM_FILTERS.indexOf('other'));
  });
});

describe('normalisePlatformSelection (persisted selection → sheet rows)', () => {
  it('collapses a stored variant into its bucket and keeps an unknown platform', () => {
    expect(normalisePlatformSelection(['cloud-agent-web', 'vscode'])).toEqual([
      'cloud-agent',
      'extension',
    ]);
    expect(normalisePlatformSelection(['jetbrains'])).toEqual(['jetbrains']);
  });

  it('dedupes a bucket saved alongside one of its variants', () => {
    expect(normalisePlatformSelection(['cloud-agent', 'cloud-agent-web'])).toEqual(['cloud-agent']);
    expect(normalisePlatformSelection(['extension', 'vscode', 'agent-manager'])).toEqual([
      'extension',
    ]);
  });

  it('expands to every raw platform of the checked row, so the history query covers the bucket', () => {
    expect(
      expandPlatformFilter(normalisePlatformSelection(['cloud-agent-web'])).toSorted()
    ).toEqual(['cloud-agent', 'cloud-agent-web'].toSorted());
  });
});

describe('projectOptionKey (visible-label identity)', () => {
  it('folds https, ssh, and a .git suffix into one key', () => {
    const key = projectOptionKey('https://github.com/org/repo.git');
    expect(key).toBe('org/repo');
    expect(projectOptionKey('https://github.com/org/repo')).toBe(key);
    expect(projectOptionKey('git@github.com:org/repo.git')).toBe(key);
    expect(projectOptionKey('git@github.com:org/repo')).toBe(key);
  });

  it('trims and lowercases the formatted label', () => {
    expect(projectOptionKey('https://github.com/Kilo-Org/KiloCode.git')).toBe('kilo-org/kilocode');
  });

  it('folds an encoded URL and the decoded repository name into one key', () => {
    const encoded = 'https://github.com/org/%E5%B1%B1%E7%94%B0-API.git';
    expect(projectOptionKey(encoded)).toBe(projectOptionKey('git@github.com:org/山田-API.git'));
    expect(projectOptionKey(encoded)).toBe('org/山田-api');
  });
});

describe('projectOption cache', () => {
  const url = 'https://github.com/org/repo.git';

  it('reuses the parsed display label and key for repeated calls', () => {
    expect(projectOptionKey(url)).toBe('org/repo');
    expect(projectOptionDisplayName(url)).toBe('org/repo');
    expect(projectOptionKey(url)).toBe('org/repo');
    expect(formatGitUrlProjectSpy).toHaveBeenCalledTimes(1);
  });

  it('re-folds the cached label on a language change without reparsing the URL', async () => {
    const upper = 'https://github.com/org/IDEA.git';
    await i18n.changeLanguage('en');
    expect(projectOptionKey(upper)).toBe('org/idea');
    expect(formatGitUrlProjectSpy).toHaveBeenCalledTimes(1);

    await i18n.changeLanguage('tr');
    expect(projectOptionKey(upper)).toBe('org/ıdea');
    expect(projectOptionDisplayName(upper)).toBe('org/IDEA');
    expect(formatGitUrlProjectSpy).toHaveBeenCalledTimes(1);
  });

  it('reparses expired entries after the TTL', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      expect(projectOptionKey(url)).toBe('org/repo');
      expect(formatGitUrlProjectSpy).toHaveBeenCalledTimes(1);

      now.mockReturnValue(1_000_000 + 5 * 60_000);
      expect(projectOptionKey(url)).toBe('org/repo');
      expect(formatGitUrlProjectSpy).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });

  it('evicts the least recently used entry at the cache bound', () => {
    const cachedUrl = (index: number) => `https://github.com/org/repo-${index}.git`;
    for (let index = 0; index < 1000; index += 1) {
      projectOptionKey(cachedUrl(index));
    }
    expect(formatGitUrlProjectSpy).toHaveBeenCalledTimes(1000);

    // Touch entry 0 so entry 1 becomes the least recently used.
    projectOptionKey(cachedUrl(0));
    projectOptionKey(cachedUrl(1000));
    expect(formatGitUrlProjectSpy).toHaveBeenCalledTimes(1001);

    projectOptionKey(cachedUrl(0));
    expect(formatGitUrlProjectSpy).toHaveBeenCalledTimes(1001);
    projectOptionKey(cachedUrl(1));
    expect(formatGitUrlProjectSpy).toHaveBeenCalledTimes(1002);
  });

  it('reparses after the explicit clear', () => {
    projectOptionKey(url);
    expect(formatGitUrlProjectSpy).toHaveBeenCalledTimes(1);
    clearProjectOptionCache();
    projectOptionKey(url);
    expect(formatGitUrlProjectSpy).toHaveBeenCalledTimes(2);
  });
});

describe('repoNameFromGitUrl', () => {
  it('returns null for null', () => {
    expect(repoNameFromGitUrl(null)).toBeNull();
  });

  it('returns null for undefined', () => {
    expect(repoNameFromGitUrl(undefined)).toBeNull();
  });

  it('returns null for empty string', () => {
    expect(repoNameFromGitUrl('')).toBeNull();
  });

  it('returns the last path segment for an SSH URL with .git suffix', () => {
    expect(repoNameFromGitUrl('git@github.com:org/my-repo.git')).toBe('my-repo');
  });

  it('returns the last path segment for an SSH URL without .git suffix', () => {
    expect(repoNameFromGitUrl('git@github.com:org/my-repo')).toBe('my-repo');
  });

  it('returns the last path segment for an https URL with .git suffix', () => {
    expect(repoNameFromGitUrl('https://github.com/org/my-repo.git')).toBe('my-repo');
  });

  it('returns the last path segment for an https URL without .git suffix', () => {
    expect(repoNameFromGitUrl('https://github.com/org/my-repo')).toBe('my-repo');
  });

  it('handles a nested group/project path (GitLab style) by returning the last segment', () => {
    // formatGitUrlProject strips the dash-prefixed project segment when there
    // are >=2 leading parts, so the last segment is the repo name.
    expect(repoNameFromGitUrl('https://gitlab.com/group/sub/my-repo.git')).toBe('my-repo');
  });

  it('returns the decoded repository name for a percent-encoded git URL', () => {
    expect(repoNameFromGitUrl('https://github.com/org/%E5%B1%B1%E7%94%B0-API.git')).toBe(
      '山田-API'
    );
    expect(
      repoNameFromGitUrl(
        'git@github.com:org/%D0%BC%D0%B5%D1%82%D0%B0%D0%B4%D0%B0%D0%BD%D0%BD%D1%8B%D0%B5.git'
      )
    ).toBe('метаданные');
  });
});

describe('storedSessionEyebrowLabel (canonical eyebrow — repo-name-first)', () => {
  it('returns the uppercased repo name when git_url is present (SSH)', () => {
    expect(
      storedSessionEyebrowLabel({
        git_url: 'git@github.com:org/my-repo.git',
        created_on_platform: 'cli',
      })
    ).toBe('MY-REPO');
  });

  it('returns the uppercased repo name when git_url is present (https)', () => {
    expect(
      storedSessionEyebrowLabel({
        git_url: 'https://github.com/org/my-repo.git',
        created_on_platform: 'cloud-agent',
      })
    ).toBe('MY-REPO');
  });

  it('falls back to the platform label when git_url is null', () => {
    expect(storedSessionEyebrowLabel({ git_url: null, created_on_platform: 'cli' })).toBe('CLI');
  });

  it('falls back to the platform label when git_url is the empty string', () => {
    expect(storedSessionEyebrowLabel({ git_url: '', created_on_platform: 'cloud-agent' })).toBe(
      'CLOUD AGENT'
    );
  });

  it('labels a stored session of unknown origin without a live status', () => {
    const neutral = i18n.t('common.unknown');
    const live = i18n.t('agents.sessionList.live');
    // The backend's `'unknown'` sentinel is the reachable unrecorded origin;
    // the empty string is the same class through a data anomaly. `platformLabel`'s
    // own tests cover null and undefined with their nullable signature.
    for (const created_on_platform of ['', 'unknown']) {
      const label = storedSessionEyebrowLabel({ git_url: null, created_on_platform });
      expect(label).toBe(neutral);
      expect(label).not.toBe(live);
    }
  });

  it('shows the decoded repository name for a percent-encoded git_url', () => {
    expect(
      storedSessionEyebrowLabel({
        git_url:
          'https://github.com/org/%D0%BC%D0%B5%D1%82%D0%B0%D0%B4%D0%B0%D0%BD%D0%BD%D1%8B%D0%B5.git',
        created_on_platform: 'cloud-agent-web',
      })
    ).toBe('МЕТАДАННЫЕ');
    expect(
      storedSessionEyebrowLabel({
        git_url: 'git@github.com:org/%E5%B1%B1%E7%94%B0-API.git',
        created_on_platform: 'cli',
      })
    ).toBe('山田-API');
  });
});

describe('remoteSessionEyebrowLabel (canonical eyebrow — repo-name-first)', () => {
  it('returns the uppercased repo name when gitUrl is present (SSH)', () => {
    expect(
      remoteSessionEyebrowLabel({
        gitUrl: 'git@github.com:org/my-repo.git',
        createdOnPlatform: 'cli',
      })
    ).toBe('MY-REPO');
  });

  it('returns the uppercased repo name when gitUrl is present (https)', () => {
    expect(
      remoteSessionEyebrowLabel({
        gitUrl: 'https://github.com/org/my-repo.git',
        createdOnPlatform: 'cloud-agent',
      })
    ).toBe('MY-REPO');
  });

  it('returns "LIVE" when gitUrl is null and origin is undefined (origin-not-heartbeat)', () => {
    expect(remoteSessionEyebrowLabel({ gitUrl: null, createdOnPlatform: undefined })).toBe('LIVE');
  });

  it('returns "LIVE" when gitUrl is undefined and origin is "unknown"', () => {
    expect(remoteSessionEyebrowLabel({ gitUrl: undefined, createdOnPlatform: 'unknown' })).toBe(
      'LIVE'
    );
  });

  it('returns "CLI" when gitUrl is undefined and origin is "cli"', () => {
    expect(remoteSessionEyebrowLabel({ gitUrl: undefined, createdOnPlatform: 'cli' })).toBe('CLI');
  });

  it('returns "CLOUD AGENT" when gitUrl is undefined and origin is "cloud-agent-web"', () => {
    expect(
      remoteSessionEyebrowLabel({ gitUrl: undefined, createdOnPlatform: 'cloud-agent-web' })
    ).toBe('CLOUD AGENT');
  });

  it('shows the decoded repository name for a percent-encoded gitUrl', () => {
    expect(
      remoteSessionEyebrowLabel({
        gitUrl:
          'https://github.com/org/%D0%BC%D0%B5%D1%82%D0%B0%D0%B4%D0%B0%D0%BD%D0%BD%D1%8B%D0%B5.git',
        createdOnPlatform: 'cloud-agent-web',
      })
    ).toBe('МЕТАДАННЫЕ');
  });

  it('repo name wins over a known platform origin', () => {
    expect(
      remoteSessionEyebrowLabel({
        gitUrl: 'https://github.com/org/my-repo.git',
        createdOnPlatform: 'cli',
      })
    ).toBe('MY-REPO');
  });
});

describe('storedSessionEyebrowState (the tint key beside the label)', () => {
  it('names the placeholder for an origin the row cannot name', () => {
    for (const created_on_platform of ['', 'unknown']) {
      expect(storedSessionEyebrowState({ git_url: null, created_on_platform })).toBe('unknown');
    }
  });

  it('names the platform for an eyebrow that only states the agent type', () => {
    // The type is metadata: the row takes the muted pair instead of an
    // accent, so the session title leads. `CLOUD AGENT` hashed to the amber
    // ramp entry before this key existed, and drew the eye away from the title.
    expect(
      storedSessionEyebrowState({ git_url: null, created_on_platform: 'cloud-agent-web' })
    ).toBe('platform');
    expect(storedSessionEyebrowState({ git_url: null, created_on_platform: 'cli' })).toBe(
      'platform'
    );
  });

  it('names the repository for a repo-name eyebrow, which labels the row context', () => {
    // The repository names the row's context, not the session: with the
    // session title leading, the label and its strip take the muted pair
    // instead of a saturated ramp entry.
    expect(
      storedSessionEyebrowState({
        git_url: 'https://github.com/org/my-repo.git',
        created_on_platform: 'cloud-agent-web',
      })
    ).toBe('repository');
    // A git URL whose project segment is empty renders the label fallback, so
    // the tint falls back with it.
    expect(
      storedSessionEyebrowState({ git_url: 'git@github.com:/', created_on_platform: 'cli' })
    ).toBe('platform');
  });
});

describe('remoteSessionEyebrowState (the tint key beside the label)', () => {
  it('names the live state for every unrecorded origin the label renders as LIVE', async () => {
    for (const createdOnPlatform of [undefined, '', 'unknown']) {
      expect(remoteSessionEyebrowState({ gitUrl: null, createdOnPlatform })).toBe('live');
    }
    // The word is catalog copy: the tint keys off the state, not its text.
    await i18n.changeLanguage('de');
    expect(remoteSessionEyebrowLabel({ gitUrl: null, createdOnPlatform: undefined })).toBe(
      i18n.t('agents.sessionList.live')
    );
    expect(remoteSessionEyebrowState({ gitUrl: null, createdOnPlatform: undefined })).toBe('live');
    await i18n.changeLanguage('en');
  });

  it('names the platform for an eyebrow that only states the agent type', () => {
    // The type is metadata: the row takes the muted pair instead of an
    // accent, so the session title leads. `CLOUD AGENT` hashed to the amber
    // ramp entry before this key existed, and drew the eye away from the title.
    expect(remoteSessionEyebrowState({ gitUrl: null, createdOnPlatform: 'cli' })).toBe('platform');
    expect(remoteSessionEyebrowState({ gitUrl: '', createdOnPlatform: 'cloud-agent-web' })).toBe(
      'platform'
    );
  });

  it('names the repository for a repo-name eyebrow, which labels the row context', () => {
    expect(remoteSessionEyebrowState({ gitUrl: 'https://github.com/org/my-repo.git' })).toBe(
      'repository'
    );
  });
});

describe('eyebrow casing follows the active locale (Turkish i → İ)', () => {
  it('uppercases the stored-session repo name with the locale', async () => {
    await i18n.changeLanguage('tr');
    expect(
      storedSessionEyebrowLabel({
        git_url: 'git@github.com:org/instance.git',
        created_on_platform: 'cli',
      })
    ).toBe('İNSTANCE');
  });

  it('uppercases the remote-session repo name with the locale', async () => {
    await i18n.changeLanguage('tr');
    expect(remoteSessionEyebrowLabel({ gitUrl: 'https://github.com/org/instance.git' })).toBe(
      'İNSTANCE'
    );
  });
});

describe('composeActiveSessionVisibleMeta', () => {
  it('both cost and time → "$cost · timeMeta"', () => {
    expect(composeActiveSessionVisibleMeta('$0.12', '5M AGO')).toBe('$0.12 · 5M AGO');
  });

  it('cost only → cost', () => {
    expect(composeActiveSessionVisibleMeta('$3.50', undefined)).toBe('$3.50');
  });

  it('time only → timeMeta', () => {
    expect(composeActiveSessionVisibleMeta(null, '1H AGO')).toBe('1H AGO');
  });

  it('neither → undefined', () => {
    expect(composeActiveSessionVisibleMeta(null, undefined)).toBeUndefined();
  });

  it('null cost with empty time → undefined', () => {
    expect(composeActiveSessionVisibleMeta(null, '')).toBeUndefined();
  });
});

describe('composeActiveSessionSpokenMeta', () => {
  it('both cost and time → "cost <cost>, <time>"', () => {
    expect(composeActiveSessionSpokenMeta('12 cents', '5 minutes ago')).toBe(
      'cost 12 cents, 5 minutes ago'
    );
  });

  it('cost only → "cost <cost>"', () => {
    expect(composeActiveSessionSpokenMeta('3 dollars', null)).toBe('cost 3 dollars');
  });

  it('time only → timeSpoken', () => {
    expect(composeActiveSessionSpokenMeta(null, '1 hour ago')).toBe('1 hour ago');
  });

  it('neither → null', () => {
    expect(composeActiveSessionSpokenMeta(null, null)).toBeNull();
  });
});

describe('selectRemoteRowSpokenMeta', () => {
  it('separates metadata clauses with the catalog’s own comma, never a conjunction', async () => {
    await i18n.changeLanguage('ar');
    expect(
      selectRemoteRowSpokenMeta({
        variant: 'list',
        needsInput: false,
        scheduled: true,
        scheduledWake: 'wake',
        costSpoken: null,
        timeSpoken: 'activity',
      })
    ).toBe('wake\u060C activity');
  });

  it('keeps cost and activity alongside a scheduled wake', () => {
    const result = selectRemoteRowSpokenMeta({
      variant: 'list',
      needsInput: false,
      scheduled: true,
      scheduledWake: 'tomorrow',
      costSpoken: '12 cents',
      timeSpoken: '5 minutes ago',
    });
    expect(result).toContain('tomorrow');
    expect(result).toContain('12 cents');
    expect(result).toContain('5 minutes ago');
  });

  it.each([
    {
      variant: 'list',
      needsInput: true,
      scheduled: false,
      scheduledWake: null,
      expected: 'cost 12 cents, 5 minutes ago',
    },
    {
      variant: 'list',
      needsInput: false,
      scheduled: true,
      scheduledWake: null,
      expected: 'cost 12 cents, 5 minutes ago',
    },
    { variant: 'card', needsInput: true, scheduled: false, scheduledWake: null, expected: null },
    {
      variant: 'card',
      needsInput: false,
      scheduled: true,
      scheduledWake: 'tomorrow',
      expected: 'tomorrow',
    },
    { variant: 'card', needsInput: false, scheduled: true, scheduledWake: null, expected: null },
  ] as const)(
    'preserves $variant metadata precedence for needsInput=$needsInput, scheduled=$scheduled, wake=$scheduledWake',
    ({ expected, ...state }) => {
      expect(
        selectRemoteRowSpokenMeta({
          ...state,
          costSpoken: '12 cents',
          timeSpoken: '5 minutes ago',
        })
      ).toBe(expected);
    }
  );
});
