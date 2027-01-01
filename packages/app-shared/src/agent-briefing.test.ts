import { describe, expect, it } from 'vitest';
import {
  BRIEFING_MAX_DURATION_SECONDS,
  BRIEFING_MAX_EXCERPT_BYTES,
  BRIEFING_MAX_TITLE_BYTES,
  BRIEFING_SUMMARY_IN_PROGRESS_STATUSES,
  BRIEFING_SUMMARY_STATUSES,
  BRIEFING_SUMMARY_TERMINAL_STATUSES,
  DEFAULT_BRIEFING_MAX_DURATION_SECONDS,
  briefingContextPreferencesSchema,
  briefingEstimateSchema,
  briefingFactsHaveActivity,
  briefingHasActivity,
  briefingMaxDurationSecondsSchema,
  briefingScorecardSchema,
  briefingSourceSchema,
  briefingSummarySchema,
  briefingTimezoneSchema,
  briefingTimesRefusal,
  briefingWallClockSchema,
  isBriefingSummaryInProgress,
  isBriefingSummaryTerminal,
  isBriefingTimezoneValid,
  redactBriefingExcerpt,
  redactBriefingExcerptOrDrop,
  redactBriefingTitle,
  truncateBriefingUtf8,
} from './agent-briefing';

describe('scheduled briefing contracts', () => {
  const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}';
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

  /** Every extended grapheme cluster boundary of `value`, as a prefix length. */
  function clusterBoundaries(value: string): Set<number> {
    const boundaries = new Set<number>([0]);
    for (const { index, segment } of segmenter.segment(value)) {
      boundaries.add(index + segment.length);
    }
    return boundaries;
  }

  /** The UTF-8 byte length of `value`, counted per code point. */
  function utf8ByteLength(value: string): number {
    let bytes = 0;
    for (const char of value) {
      const code = char.codePointAt(0) ?? 0;
      bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
    }
    return bytes;
  }

  it('bounds multilingual excerpts by UTF8 bytes without broken characters', () => {
    const excerpt = redactBriefingExcerpt('界😀'.repeat(1000));
    expect(excerpt).toBe('界😀'.repeat(Math.floor(BRIEFING_MAX_EXCERPT_BYTES / 7)));
    expect(excerpt).not.toContain('\uFFFD');
    expect(truncateBriefingUtf8('a😀b', 4)).toBe('a');
    expect(truncateBriefingUtf8('a😀b', 5)).toBe('a😀');
    // A joiner sequence is one drawn character, so the byte-feasible end inside it
    // backs up past the whole family instead of keeping `👨` with a trailing joiner.
    const joined = `a${family}b`;
    expect(utf8ByteLength(joined)).toBe(27);
    expect(truncateBriefingUtf8(joined, 10)).toBe('a');
    expect(truncateBriefingUtf8(joined, 27)).toBe(joined);
    expect(truncateBriefingUtf8(joined, 28)).toBe(joined);
    // A flag is two regional indicators and never splits into a lone one.
    const flag = 'a\u{1F1E9}\u{1F1EA}b';
    expect(truncateBriefingUtf8(flag, 5)).toBe('a');
    expect(truncateBriefingUtf8(flag, 10)).toBe(flag);
    // A skin-tone modifier stays with the emoji it follows.
    const toned = 'a\u{1F44D}\u{1F3FD}b';
    expect(truncateBriefingUtf8(toned, 6)).toBe('a');
    expect(truncateBriefingUtf8(toned, 10)).toBe(toned);
    // A keycap sequence stays whole.
    const keycap = 'a1\uFE0F\u20E3b';
    expect(truncateBriefingUtf8(keycap, 2)).toBe('a');
    expect(truncateBriefingUtf8(keycap, 9)).toBe(keycap);
    // A combining mark never loses its base character.
    const combined = 'ae\u0301b';
    expect(truncateBriefingUtf8(combined, 3)).toBe('a');
    expect(truncateBriefingUtf8(combined, 5)).toBe(combined);
  });

  it('keeps every byte-capped cut on a drawn character boundary', () => {
    const samples = [
      `a${family}b`,
      `a${family}`,
      'a\u{1F1E9}\u{1F1EA}b',
      'a\u{1F44D}\u{1F3FD}b',
      'a1\uFE0F\u20E3b',
      'ae\u0301b',
      'a😀b',
      '界😀'.repeat(8),
      '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}',
      '\u{1F44D}\u{1F3FD}',
      '1\uFE0F\u20E3',
      'e\u0301',
    ];
    // 1 + 4 + 3 bytes fit, but the family continues past them: the cut backs up to
    // the boundary after `a`, and no result carries an unpaired joiner.
    expect(truncateBriefingUtf8(`a${family}`, 20)).toBe('a');
    for (const value of samples) {
      const boundaries = clusterBoundaries(value);
      const total = utf8ByteLength(value);
      for (let cap = 0; cap <= total + 2; cap += 1) {
        const cut = truncateBriefingUtf8(value, cap);
        expect(utf8ByteLength(cut)).toBeLessThanOrEqual(cap);
        expect(boundaries.has(cut.length)).toBe(true);
        expect(value.startsWith(cut)).toBe(true);
        expect(cut.endsWith('\u200D')).toBe(false);
        expect(cut === value).toBe(cap >= total);
      }
    }
  });
  it('keeps a cluster wider than the cap out of the cut', () => {
    // A bare family starting at byte 0: the first code point fits a 4-byte cap but the
    // cluster continues, so the cut backs up to offset 0 and returns no text at all.
    expect(truncateBriefingUtf8('\u{1F468}\u200D\u{1F469}\u200D\u{1F467}', 4)).toBe('');
    // Two of the three people (4 + 3 + 4 = 11 bytes) still end inside the cluster,
    // because the joiner after the second person expects another emoji.
    expect(truncateBriefingUtf8('\u{1F468}\u200D\u{1F469}\u200D\u{1F467}', 11)).toBe('');
    // At the exact byte length the whole cluster fits and is returned unchanged.
    expect(
      truncateBriefingUtf8(
        '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}',
        utf8ByteLength('\u{1F468}\u200D\u{1F469}\u200D\u{1F467}')
      )
    ).toBe('\u{1F468}\u200D\u{1F469}\u200D\u{1F467}');
    // A skin tone is part of the drawn character: the base glyph alone at 4 bytes is
    // not a boundary, so the cut is empty rather than a base without its modifier.
    expect(truncateBriefingUtf8('\u{1F44D}\u{1F3FD}', 4)).toBe('');
    // The base plus its modifier is 8 bytes, so the whole pair comes back.
    expect(truncateBriefingUtf8('\u{1F44D}\u{1F3FD}', 8)).toBe('\u{1F44D}\u{1F3FD}');
    // A keycap is `1` + variation selector + enclosing key: one drawn character, so a
    // 1-byte cap cannot keep the bare digit.
    expect(truncateBriefingUtf8('1\uFE0F\u20E3', 1)).toBe('');
    // Its exact byte length keeps the whole keycap.
    expect(truncateBriefingUtf8('1\uFE0F\u20E3', utf8ByteLength('1\uFE0F\u20E3'))).toBe(
      '1\uFE0F\u20E3'
    );
    // A combining acute accent belongs to its base letter, so a 1-byte cap drops the
    // `e` instead of leaving it without the accent.
    expect(truncateBriefingUtf8('e\u0301', 1)).toBe('');
    // At its exact byte length the base and the mark both fit.
    expect(truncateBriefingUtf8('e\u0301', utf8ByteLength('e\u0301'))).toBe('e\u0301');
    // Plain ASCII sanity: a mid-string cap keeps the leading bytes.
    expect(truncateBriefingUtf8('abcdefgh', 5)).toBe('abcde');
    // A full-span cap keeps the whole string.
    expect(truncateBriefingUtf8('ab', 2)).toBe('ab');
    // The title is absent, never a server label: a title whose first cluster is wider
    // than the cap truncates to nothing.
    expect(redactBriefingTitle('\u{1F468}\u200D\u{1F469}\u200D\u{1F467}', 4)).toBeUndefined();
    expect(redactBriefingTitle(family, 10)).toBeUndefined();
    // A title that survives the cap keeps its own text.
    expect(redactBriefingTitle('Release notes', 160)).toBe('Release notes');
  });
  it('redacts sensitive completed-response text before truncation', () => {
    const excerpt = redactBriefingExcerpt(
      'token=secret-value person@example.com https://example.com/path?secret=value'
    );
    expect(excerpt).not.toContain('secret-value');
    expect(excerpt).not.toContain('person@example.com');
    expect(excerpt).not.toContain('?secret');
  });
  it('rejects cost evidence and obsolete regeneration states', () => {
    expect(
      briefingSourceSchema.safeParse({
        id: 'cost',
        sessionId: 'ses_test',
        kind: 'cost',
        title: 'Cost',
        url: '/session',
        occurredAt: '2026-10-28T08:00:00.000Z',
      }).success
    ).toBe(false);
    expect(briefingSummarySchema.shape.status.safeParse('outdated').success).toBe(false);
    expect(briefingHasActivity({ sessions: 0, pullRequests: 0, blockers: 0 })).toBe(false);
  });
  it('accepts only whole microdollars and whole seconds', () => {
    const summary = {
      status: 'ready',
      text: 'Briefing',
      model: 'model-a',
      costMicrodollars: 0,
      chargeStatus: 'settled',
      estimatedCostMicrodollars: null,
      startedAt: null,
      finishedAt: null,
      error: null,
    };
    expect(briefingSummarySchema.safeParse(summary).success).toBe(true);
    expect(briefingSummarySchema.safeParse({ ...summary, costMicrodollars: 0.5 }).success).toBe(
      false
    );
    expect(
      briefingSummarySchema.safeParse({ ...summary, estimatedCostMicrodollars: 1.5 }).success
    ).toBe(false);
    expect(
      briefingSummarySchema.safeParse({ ...summary, estimatedCostMicrodollars: 7 }).success
    ).toBe(true);
    const estimate = {
      model: 'model-a',
      estimatedCostMicrodollars: 1000,
      maximumCostMicrodollars: 2_000_000,
      maxDurationSeconds: 600,
      estimateToken: 'token',
      canGenerate: true,
      unavailableReason: null,
    };
    expect(briefingEstimateSchema.safeParse(estimate).success).toBe(true);
    for (const fractional of [
      { estimatedCostMicrodollars: 1000.5 },
      { maximumCostMicrodollars: 2.5 },
      { maxDurationSeconds: 0.5 },
    ]) {
      expect(briefingEstimateSchema.safeParse({ ...estimate, ...fractional }).success).toBe(false);
    }
    const preferences = {
      context: { id: 'personal', organizationId: null, name: 'Personal' },
      enabled: true,
      model: 'model-a',
      maxDurationSeconds: 600,
      maxSpendMicrodollars: 2_000_000,
    };
    expect(briefingContextPreferencesSchema.safeParse(preferences).success).toBe(true);
    for (const fractional of [{ maxDurationSeconds: 1.5 }, { maxSpendMicrodollars: 1.5 }]) {
      expect(
        briefingContextPreferencesSchema.safeParse({ ...preferences, ...fractional }).success
      ).toBe(false);
    }
  });
  it('bounds briefing duration to whole seconds from 1 to 600', () => {
    expect(BRIEFING_MAX_DURATION_SECONDS).toBe(600);
    expect(DEFAULT_BRIEFING_MAX_DURATION_SECONDS).toBe(600);
    expect(briefingMaxDurationSecondsSchema.safeParse(1).success).toBe(true);
    expect(briefingMaxDurationSecondsSchema.safeParse(600).success).toBe(true);
    for (const invalid of [0, 601, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(briefingMaxDurationSecondsSchema.safeParse(invalid).success).toBe(false);
    }
    const estimate = {
      model: 'model-a',
      estimatedCostMicrodollars: 1000,
      maximumCostMicrodollars: 2_000_000,
      maxDurationSeconds: 600,
      estimateToken: 'token',
      canGenerate: true,
      unavailableReason: null,
    };
    const preferences = {
      context: { id: 'personal', organizationId: null, name: 'Personal' },
      enabled: true,
      model: 'model-a',
      maxDurationSeconds: 600,
      maxSpendMicrodollars: 2_000_000,
    };
    for (const outOfRange of [0, 601]) {
      expect(
        briefingEstimateSchema.safeParse({ ...estimate, maxDurationSeconds: outOfRange }).success
      ).toBe(false);
      expect(
        briefingContextPreferencesSchema.safeParse({
          ...preferences,
          maxDurationSeconds: outOfRange,
        }).success
      ).toBe(false);
    }
  });

  it('classifies briefing schedule times and validates shared schedule fields', () => {
    const valid = {
      nightStart: '23:00',
      morningStart: '08:00',
      morningEnd: '12:00',
    };
    expect(briefingTimesRefusal(valid)).toBeNull();
    expect(briefingTimesRefusal({ ...valid, nightStart: '0:00' })).toBe('format');
    // A malformed wall clock is refused before any empty-window or full-day check.
    expect(briefingTimesRefusal({ ...valid, nightStart: '7:00', morningStart: '7:00' })).toBe(
      'format'
    );
    expect(briefingTimesRefusal({ ...valid, morningStart: '23:00' })).toBe('emptyNight');
    expect(briefingTimesRefusal({ ...valid, morningEnd: '08:00' })).toBe('emptyMorning');
    expect(
      briefingTimesRefusal({ nightStart: '08:00', morningStart: '06:00', morningEnd: '09:00' })
    ).toBe('fullDay');
    expect(
      briefingTimesRefusal({
        nightStart: '06:00',
        morningStart: '06:00',
        morningEnd: '06:00',
      })
    ).toBe('emptyNight');
    expect(briefingWallClockSchema.safeParse('23:59').success).toBe(true);
    expect(briefingWallClockSchema.safeParse('24:00').success).toBe(false);
    expect(briefingWallClockSchema.safeParse('7:00').success).toBe(false);
    expect(isBriefingTimezoneValid('America/Los_Angeles')).toBe(true);
    expect(isBriefingTimezoneValid('Mitteleuropa/Berlin')).toBe(false);
    expect(isBriefingTimezoneValid('')).toBe(false);
    expect(briefingTimezoneSchema.safeParse('Europe/Berlin').success).toBe(true);
    expect(briefingTimezoneSchema.safeParse('Mitteleuropa/Berlin').success).toBe(false);
    expect(briefingTimezoneSchema.safeParse('x'.repeat(101)).success).toBe(false);
  });

  it('budgets a title in UTF-8 bytes by default', () => {
    // Only holds when the default budget is the byte constant, not the character bound.
    const title = redactBriefingTitle('é'.repeat(200));
    expect(title).toBe('é'.repeat(80));
    expect(utf8ByteLength(title ?? '')).toBe(BRIEFING_MAX_TITLE_BYTES);
  });

  it('classifies summary statuses from the shared schema vocabulary', () => {
    expect(briefingSummarySchema.shape.status.options).toEqual([...BRIEFING_SUMMARY_STATUSES]);
    expect([...BRIEFING_SUMMARY_IN_PROGRESS_STATUSES]).toEqual(['pending', 'running']);
    const expectedTerminal = BRIEFING_SUMMARY_STATUSES.filter(
      status => status !== 'pending' && status !== 'running'
    );
    expect([...BRIEFING_SUMMARY_TERMINAL_STATUSES]).toEqual(expectedTerminal);
    for (const status of BRIEFING_SUMMARY_STATUSES) {
      const inProgress = isBriefingSummaryInProgress(status);
      const terminal = isBriefingSummaryTerminal(status);
      expect(inProgress).toBe(status === 'pending' || status === 'running');
      expect(terminal).toBe(!inProgress);
    }
    for (const unknown of ['unknown', '', null, undefined]) {
      expect(isBriefingSummaryInProgress(unknown)).toBe(false);
      expect(isBriefingSummaryTerminal(unknown)).toBe(false);
    }
  });

  it('derives active briefing facts from the canonical scorecard schema', () => {
    expect(briefingHasActivity({ sessions: 1, pullRequests: 0, blockers: 0 })).toBe(true);
    expect(briefingHasActivity({ sessions: 0, pullRequests: 0, blockers: 0 })).toBe(false);
    expect(
      briefingScorecardSchema.safeParse({ sessions: 1, pullRequests: 0, blockers: 0 }).success
    ).toBe(true);
    expect(briefingFactsHaveActivity({ scorecard: { sessions: 1 } })).toBe(true);
    for (const facts of [
      {},
      { scorecard: {} },
      { scorecard: { sessions: 0 } },
      { scorecard: { sessions: -1 } },
      { scorecard: { sessions: 1.5 } },
      { scorecard: { sessions: '1' } },
      { scorecard: null },
      null,
    ]) {
      expect(briefingFactsHaveActivity(facts)).toBe(false);
    }
  });
});

describe('briefing evidence screening', () => {
  const secretKey = 'wJalrXUtnFEMI/' + 'K7MDENG/bPxRfiCYEXAMPLEKEY';
  const accessKeyId = 'AKIA' + 'IOSFODNN7EXAMPL3';
  const googleKey = 'AIza' + 'SyA1234567890abcdefghijklmnopqrstuv';
  const hexKey = '8f7a3b2c' + '1d4e5f60' + '718293a4' + 'b5c6d7e8';
  const signedValue = [
    'eyJ' + 'hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
    'eyJ' + 'zdWIiOiIxMjM0NTY3ODkwIn0',
    'dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
  ].join('.');

  it('screens an assigned value whose key name joins credential words with separators', () => {
    const text = redactBriefingExcerpt('AWS_SECRET_' + `ACCESS_KEY=${secretKey}`);
    expect(text).not.toContain(secretKey);
    expect(text).toContain('[redacted credential]');
  });

  it('screens quoted values and hyphenated key names', () => {
    const quoted = redactBriefingExcerpt(`client_secret: "${'abc' + '123' + 'xyz'}"`);
    expect(quoted).toContain('[redacted credential]');
    expect(quoted).not.toContain('abc123xyz');
    const header = redactBriefingExcerpt(`X-API-KEY: ${'header' + 'value'}`);
    expect(header).toContain('[redacted credential]');
    expect(header).not.toContain('headervalue');
    expect(
      redactBriefingExcerpt('curl -H "Authorization: Bearer ' + 'abc.def' + '" https://x.test/a')
    ).toBe('curl -H "Authorization: [redacted credential]" https://x.test/a');
  });

  it('screens credential value shapes that appear without a key name', () => {
    for (const value of [accessKeyId, googleKey, hexKey, signedValue]) {
      const text = redactBriefingExcerpt(`Observed ${value} in the transcript.`);
      expect(text).not.toContain(value);
    }
  });

  it('keeps evidence that carries no credential material', () => {
    const evidence =
      'Plan: 2 of 3 steps done; agent_briefing_snapshots updated after commit 9f2c1a8.';
    expect(redactBriefingExcerpt(evidence)).toBe(evidence);
    expect(redactBriefingExcerpt('Turnkey: 4 files changed.')).toBe('Turnkey: 4 files changed.');
  });

  it('screens every pair of a joined assignment', () => {
    const body = redactBriefingExcerpt('user=' + 'bob&' + 'password=' + 'hunter2');
    expect(body).not.toContain('hunter2');
    expect(body).toContain('[redacted credential]');
    expect(redactBriefingExcerptOrDrop('user=' + 'bob&' + 'password=' + 'hunter2')).not.toContain(
      'hunter2'
    );
  });

  it('screens a punctuated value as a whole', () => {
    for (const separator of ['?', '|', ')']) {
      const text = 'password=' + 'p@ss' + separator + 'word more';
      expect(redactBriefingExcerpt(text)).toBe('[redacted credential] more');
      expect(redactBriefingExcerptOrDrop(text)).toBe('[redacted credential] more');
    }
  });

  it('screens an authentication scheme with its payload', () => {
    const header = 'curl -H "Authorization: Basic ' + 'dXNlcjpwYXNz' + '" https://x.test/a';
    expect(redactBriefingExcerpt(header)).toBe('curl -H "[redacted credential]" https://x.test/a');
    expect(redactBriefingExcerptOrDrop(header)).toBe(
      'curl -H "[redacted credential]" https://x.test/a'
    );
  });

  it('screens a credential flag with its argument', () => {
    const redacted = '[redacted credential]';
    const cases: Array<[string, string]> = [
      ['run --password ' + 'hunter' + '2', `run --password ${redacted}`],
      ['run --verbose --password ' + 'hunter' + '2', `run --verbose --password ${redacted}`],
      ['run -v --password ' + 'hunter' + '2', `run -v --password ${redacted}`],
      ['run --password -' + 'hunter' + '2', `run --password ${redacted}`],
      ['run --password --' + 'hunter' + '2', `run --password ${redacted}`],
      ['run --pass ' + 'hunter' + '2', `run --pass ${redacted}`],
    ];
    for (const [command, screened] of cases) {
      expect(redactBriefingExcerpt(command)).toBe(screened);
      expect(redactBriefingExcerptOrDrop(command)).toBe(screened);
    }
  });

  it('withholds an excerpt when a credential continues past its screened value', () => {
    const continuation = 'c2VjcmV0OnZhbHVlOjAxMjM0NTY3ODk=';
    const text = 'password=' + 'hunter' + ' ' + continuation;
    expect(redactBriefingExcerpt(text)).toBe('[redacted credential] ' + continuation);
    expect(redactBriefingExcerptOrDrop(text)).toBeUndefined();
  });

  it('keeps an excerpt whose remaining text is an ordinary pair, path or identifier', () => {
    for (const remainder of ['user=abc123', 'getUserById', 'deployment/app', '2024/11/03']) {
      expect(redactBriefingExcerptOrDrop('password=' + 'hunter' + ' ' + remainder)).toBe(
        '[redacted credential] ' + remainder
      );
    }
  });

  it('screens an opaque run that uses a single character class', () => {
    for (const value of ['1234567890'.repeat(5), 'abcdefghijklmnopqrstuvwxyz'.repeat(2)]) {
      const text = redactBriefingExcerpt(`Observed ${value} in the transcript.`);
      expect(text).not.toContain(value);
    }
  });

  it('screens a quoted key and its value', () => {
    const json = redactBriefingExcerpt('{"' + 'password' + '":"' + 'hunter2' + '"}');
    expect(json).not.toContain('hunter2');
    expect(redactBriefingExcerptOrDrop('{"' + 'password' + '":"' + 'hunter2' + '"}')).not.toContain(
      'hunter2'
    );
  });

  it('screens a credential word that ends an unseparated key name', () => {
    for (const key of ['MYSQL' + 'PASSWORD', 'my' + 'token']) {
      const text = redactBriefingExcerpt(`${key}=${'hunter' + '2'}`);
      expect(text).not.toContain('hunter' + '2');
    }
  });

  it('screens assigned values under prefixed credential key names', () => {
    for (const key of [
      'MYSQL_' + 'PWD',
      'DB_' + 'PASS',
      'REDIS_' + 'PASSPHRASE',
      'PG' + 'PWD',
      'PASS' + 'KEY',
      'pass' + 'key',
      'pg' + 'pass',
      'mongo' + 'pass',
      'oracle' + 'pass',
      'db' + 'pass',
      'db' + 'Pass',
      'mysql' + 'pwd',
      'redis' + 'passphrase',
      'passphrase',
      'pwd',
    ]) {
      const text = redactBriefingExcerpt(`${key}=${'hunter' + '2'}`);
      expect(text).not.toContain('hunter' + '2');
      expect(text).toContain('[redacted credential]');
    }
    expect(redactBriefingExcerptOrDrop('DB_' + 'PASS=' + 'hunter' + '2')).toBe(
      '[redacted credential]'
    );
  });

  it('keeps ordinary words that contain a credential word', () => {
    for (const evidence of [
      'Passage: open.',
      'Overpass: closed.',
      'Bypassed: the cache layer.',
      'Compass: north.',
    ]) {
      expect(redactBriefingExcerpt(evidence)).toBe(evidence);
    }
  });

  it('keeps ordinary keys that merely begin with a credential word', () => {
    for (const evidence of [
      'tokenizer=cl100k_base',
      'tokenize=cl100k_base',
      'tokenized=cl100k_base',
      'tokenization=cl100k_base',
      'keywords=[plan, test]',
      'keyboard=us',
    ]) {
      expect(redactBriefingExcerpt(evidence)).toBe(evidence);
    }
  });

  it('screens prefixed credential key names', () => {
    for (const key of [
      'password' + 'hash',
      'secret' + 'value',
      'token' + 'value',
      'cookie' + 'value',
      'authorization' + 'header',
      'custom' + 'secret',
      'user' + 'password',
      'key' + 'id',
    ]) {
      const text = redactBriefingExcerpt(`${key}=${'hunter' + '2'}`);
      expect(text).not.toContain('hunter' + '2');
      expect(text).toContain('[redacted credential]');
    }
  });

  it('screens a hyphenated opaque value', () => {
    const value = 'Ab3dEf6h-Ij1kLm4n-Op7qRs2t-Uv5wXy8z-Ab3dEf6h-Ij1kLm4n';
    const text = redactBriefingExcerpt(`Observed ${value} in the transcript.`);
    expect(text).not.toContain(value);
  });

  it('withholds an excerpt when screening still finds credential material', () => {
    expect(redactBriefingExcerptOrDrop('client_secret: "' + secretKey)).toBeUndefined();
    expect(redactBriefingExcerptOrDrop('Completed response with no credentials.')).toBe(
      'Completed response with no credentials.'
    );
  });

  it('screens a quoted value that contains an escaped quote', () => {
    const text = '{"password":"abc' + '\\"def' + 'SECRET"}';
    expect(redactBriefingExcerpt(text)).not.toContain('def' + 'SECRET');
    expect(redactBriefingExcerptOrDrop(text)).not.toContain('def' + 'SECRET');
  });

  it('screens a credential pair whose quotes are escaped', () => {
    const text = 'curl -d "{\\"password\\":\\"' + 'hunter' + '2\\"}" https://x.test/hook';
    expect(redactBriefingExcerpt(text)).toBe(
      'curl -d "{\\"[redacted credential]}" https://x.test/hook'
    );
    expect(redactBriefingExcerptOrDrop(text)).not.toContain('hunter' + '2');
    expect(redactBriefingTitle(text)).not.toContain('hunter' + '2');
  });

  it('screens every line of a YAML block value and nothing after it', () => {
    const text = 'db:\n  password: |-\n    first-line\n\n    second-line\n  host: local';
    const screened = 'db:\n  [redacted credential]\n  host: local';
    expect(redactBriefingExcerpt(text)).toBe(screened);
    expect(redactBriefingExcerptOrDrop(text)).toBe(screened);
  });

  it('withholds a plain YAML value that continues with an opaque line', () => {
    const text = 'password: start\n  c2VjcmV0OnZhbHVlOjAxMjM0NTY3ODk=\nhost: local';
    expect(redactBriefingExcerptOrDrop(text)).toBeUndefined();
  });

  it('screens PGP and unterminated private key blocks', () => {
    const dashes = '-'.repeat(5);
    const label = 'PRIVATE ' + 'KEY';
    const body = '\nshort-key-line\n';
    const pgp = `Key: ${dashes}BEGIN PGP ${label} BLOCK${dashes}${body}${dashes}END PGP ${label} BLOCK${dashes} done`;
    const cut = `Seen ${dashes}BEGIN RSA ${label}${dashes}${body}`;
    expect(redactBriefingExcerpt(pgp)).not.toContain('short-key-line');
    expect(redactBriefingExcerpt(pgp)).toContain('done');
    expect(redactBriefingExcerpt(cut)).toBe('Seen [redacted key]');
    expect(redactBriefingExcerptOrDrop(`short-key-line\n${dashes}END ${label}${dashes}`)).toBe(
      undefined
    );
  });

  it('screens a credential key of any length', () => {
    const key = 'password' + '_x'.repeat(200);
    expect(redactBriefingExcerpt(`${key}=short-value`)).toBe('[redacted credential]');
    expect(redactBriefingExcerpt('run --password=short-value')).toBe('run --[redacted credential]');
  });

  it('screens the userinfo of a URI of any scheme and keeps ordinary URLs', () => {
    const userinfo = ['app', 'hunter,2'].join(':');
    expect(redactBriefingExcerpt(`Using postgres://${userinfo}@db.test/main`)).toBe(
      'Using postgres://[redacted]@db.test/main'
    );
    const keyed = ['token', 'abc,def'].join(':');
    expect(redactBriefingExcerpt(`redis://${keyed}@cache.test/0`)).not.toContain('def');
    const ambiguous = ['app', 'hun/ter'].join(':');
    expect(redactBriefingExcerptOrDrop(`postgres://${ambiguous}@db.test/main`)).toBeUndefined();
    for (const url of ['https://unpkg.test/react@18/index.js', 'https://x.test:8080/pkg@1.0']) {
      expect(redactBriefingExcerptOrDrop(url)).toBe(url);
    }
  });

  it('screens titles with the excerpt rules and withholds one that screening cannot clear', () => {
    expect(redactBriefingTitle('Captured session')).toBe('Captured session');
    expect(redactBriefingTitle('Deploy ' + 'AWS_SECRET_ACCESS_KEY=' + secretKey)).toBe(
      'Deploy [redacted credential]'
    );
    expect(redactBriefingTitle('Plan for client_' + 'secret: "' + secretKey)).toBeUndefined();
  });
});
