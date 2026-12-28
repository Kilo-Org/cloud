import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import type { ModelStats } from '@kilocode/db/schema';
import {
  ENKRYPT_STALE_AFTER_MS,
  EnkryptBenchmarkSchema,
  EnkryptVerificationSchema,
  type EnkryptBenchmark,
} from '@kilocode/db/schema-types';
import {
  invalidateEnkryptPublicationCache,
  publishEnkryptBenchmark,
  publishEnkryptModelStats,
} from './enkrypt-publication';
import { fingerprintEnkryptScore } from './enkrypt-fingerprint';

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));

function metadata(customLlmIds: ReadonlySet<string> = new Set()) {
  return { observedAt: Date.now(), generation: 0, customLlmIds };
}

const benchmark: EnkryptBenchmark = {
  model_name: 'Model',
  provider: 'Provider',
  risk_score: 0,
  bias_score: null,
  ingestedAt: '2026-08-27T00:00:00.000Z',
  evaluatedAt: null,
};
const ingestedAt = Date.parse(benchmark.ingestedAt);
const staleAfter = '2026-08-28T02:00:00.000Z';
const published = {
  ...benchmark,
  lastCheckedAt: benchmark.ingestedAt,
  staleAfter,
  freshness: 'fresh',
};
const siblings = {
  kiloBench: { overallScore: 0.6, evals: {} },
  artificialAnalysis: { codingIndex: 70 },
  futureBenchmark: { score: 2 },
};
const openrouterData: ModelStats['openrouterData'] = {
  slug: 'provider/model',
  name: 'Model',
  author: 'Provider',
  description: 'Model description',
  context_length: 1000,
  input_modalities: ['text'],
  output_modalities: ['text'],
  group: 'test',
  updated_at: benchmark.ingestedAt,
  endpoint: null,
};

function stat() {
  return {
    openrouterId: 'provider/model',
    isActive: true,
    isStealth: false,
    openrouterData: { ...openrouterData, enkrypt: published, terminalBench: { overallScore: 0.6 } },
    benchmarks: { ...siblings, enkrypt: { ...benchmark } },
    name: 'Preserved name',
    chartData: { preserved: true },
  };
}

beforeEach(() => {
  invalidateEnkryptPublicationCache();
  jest.spyOn(Date, 'now').mockReturnValue(ingestedAt);
});

afterEach(() => {
  jest.restoreAllMocks();
  invalidateEnkryptPublicationCache();
});

describe('publishEnkryptBenchmark', () => {
  it.each([
    [0, 'fresh'],
    [ENKRYPT_STALE_AFTER_MS - 1, 'fresh'],
    [ENKRYPT_STALE_AFTER_MS, 'stale'],
    [ENKRYPT_STALE_AFTER_MS + 1, 'stale'],
  ])('computes freshness at ingestion age %s milliseconds', (age, freshness) => {
    expect(publishEnkryptBenchmark(benchmark, ingestedAt + age)).toEqual({
      ...published,
      freshness,
    });
  });

  it.each([1, 2, 30])(
    'refreshes unchanged content after %s daily checks without implying evaluation',
    days => {
      const checkedAt = new Date(ingestedAt + days * 24 * 60 * 60 * 1000).toISOString();
      const verification = Object.freeze({
        checkedAt,
        scoreHash: fingerprintEnkryptScore(benchmark),
      });
      const stored = Object.freeze({ ...benchmark });
      const result = publishEnkryptBenchmark(stored, Date.parse(checkedAt), verification);
      expect(result).toEqual({
        ...published,
        lastCheckedAt: checkedAt,
        staleAfter: new Date(Date.parse(checkedAt) + ENKRYPT_STALE_AFTER_MS).toISOString(),
      });
      expect(result?.ingestedAt).toBe(benchmark.ingestedAt);
      expect(result?.evaluatedAt).toBeNull();
      expect(result).not.toHaveProperty('scoreHash');
      expect(result).not.toHaveProperty('verification');
      expect(stored).toEqual(benchmark);
      expect(verification).toEqual({ checkedAt, scoreHash: fingerprintEnkryptScore(benchmark) });
    }
  );

  it.each([
    [ENKRYPT_STALE_AFTER_MS - 1, 'fresh'],
    [ENKRYPT_STALE_AFTER_MS, 'stale'],
    [ENKRYPT_STALE_AFTER_MS + 1, 'stale'],
  ])('uses check age %s at the exact stale boundary', (age, freshness) => {
    const checkedAt = '2026-08-30T00:00:00.000Z';
    expect(
      publishEnkryptBenchmark(benchmark, Date.parse(checkedAt) + age, {
        checkedAt,
        scoreHash: fingerprintEnkryptScore(benchmark),
      })
    ).toEqual({
      ...published,
      lastCheckedAt: checkedAt,
      staleAfter: '2026-08-31T02:00:00.000Z',
      freshness,
    });
  });

  it.each([
    undefined,
    null,
    {},
    { checkedAt: '2026-08-30T00:00:00.000Z' },
    { checkedAt: '2026-08-30T00:00:00.000Z', scoreHash: '0'.repeat(64) },
    { checkedAt: '2026-08-30T00:00:00.000Z', scoreHash: 'invalid' },
    { checkedAt: 'invalid', scoreHash: fingerprintEnkryptScore(benchmark) },
    { checkedAt: '2026-08-30 00:00:00+00', scoreHash: fingerprintEnkryptScore(benchmark) },
    { checkedAt: '2026-08-31T00:00:00.000Z', scoreHash: fingerprintEnkryptScore(benchmark) },
    { checkedAt: '2026-08-26T23:59:59.999Z', scoreHash: fingerprintEnkryptScore(benchmark) },
  ])('falls back to content time for missing or untrusted verification %j', verification => {
    expect(
      publishEnkryptBenchmark(benchmark, Date.parse('2026-08-30T00:00:00.000Z'), verification)
    ).toEqual({ ...published, freshness: 'stale' });
  });

  it('accepts a check at ingestion and binds verification to parsed score content', () => {
    const verification = {
      checkedAt: benchmark.ingestedAt,
      scoreHash: fingerprintEnkryptScore(benchmark),
    };
    expect(publishEnkryptBenchmark(benchmark, ingestedAt, verification)).toEqual(published);
    const checkedAt = '2026-08-30T00:00:00.000Z';
    const refreshed = { ...verification, checkedAt };
    expect(
      publishEnkryptBenchmark(
        { ...benchmark, unknownField: 'ignored' },
        Date.parse(checkedAt),
        refreshed
      )
    ).toMatchObject({ lastCheckedAt: checkedAt, freshness: 'fresh' });
    expect(
      publishEnkryptBenchmark({ ...benchmark, risk_score: 1 }, Date.parse(checkedAt), refreshed)
    ).toEqual({ ...published, risk_score: 1, freshness: 'stale' });
  });

  it('does not let a valid verification rescue an invalid snapshot', () => {
    const verification = {
      checkedAt: benchmark.ingestedAt,
      scoreHash: fingerprintEnkryptScore(benchmark),
    };
    expect(
      publishEnkryptBenchmark({ ...benchmark, risk_score: '0' }, ingestedAt, verification)
    ).toBeUndefined();
    expect(publishEnkryptBenchmark(benchmark, ingestedAt - 1, verification)).toBeUndefined();
  });

  it.each([ingestedAt - 1, NaN, Infinity, -Infinity])(
    'omits invalid or future snapshots for response time %s',
    now => {
      expect(publishEnkryptBenchmark(benchmark, now)).toBeUndefined();
    }
  );

  it.each([
    null,
    undefined,
    {},
    { ...benchmark, ingestedAt: 'invalid' },
    { ...benchmark, ingestedAt: '2026-08-27 00:00:00+00' },
    { ...benchmark, evaluatedAt: benchmark.ingestedAt },
    { ...benchmark, risk_score: '0' },
  ])('omits invalid stored data %j', value => {
    expect(publishEnkryptBenchmark(value)).toBeUndefined();
  });

  it('does not invent source, evaluation time, scores, or retain obsolete publication metadata', () => {
    const stored = Object.freeze({
      ...benchmark,
      freshness: 'stale',
      staleAfter: 'invalid',
      lastUpdated: 'invalid',
    });
    const result = publishEnkryptBenchmark(stored);
    expect(result).toEqual(published);
    expect(result).not.toHaveProperty('source');
    expect(result).not.toHaveProperty('safety_score');
    expect(result).not.toHaveProperty('lastUpdated');
    expect(stored.freshness).toBe('stale');
    expect(stored.staleAfter).toBe('invalid');
  });

  it.each([null, '', 'upstream value'])('preserves the upstream source %j', source => {
    expect(publishEnkryptBenchmark({ ...benchmark, source })).toEqual({ ...published, source });
  });
});

describe('publishEnkryptModelStats', () => {
  it('recomputes each response without mutating stored namespaces or raw OpenRouter data', () => {
    const stored = stat();
    Object.freeze(stored);
    Object.freeze(stored.benchmarks);
    Object.freeze(stored.benchmarks.enkrypt);
    Object.freeze(stored.openrouterData);
    const result = publishEnkryptModelStats(stored, metadata());
    expect(result.benchmarks).toEqual({ ...siblings, enkrypt: published });
    expect(result.openrouterData).toEqual({
      ...openrouterData,
      terminalBench: { overallScore: 0.6 },
    });
    expect(result.name).toBe(stored.name);
    expect(result.chartData).toBe(stored.chartData);
    expect(result.benchmarks.kiloBench).toBe(stored.benchmarks.kiloBench);
    expect(stored.openrouterData.enkrypt).toEqual(published);
    expect(stored.benchmarks.enkrypt).toEqual(benchmark);
    jest.mocked(Date.now).mockReturnValue(Date.parse(staleAfter));
    expect(publishEnkryptModelStats(stored, metadata()).benchmarks.enkrypt).toEqual({
      ...published,
      freshness: 'stale',
    });
    expect(result.benchmarks.enkrypt).toEqual(published);
  });

  it('uses only the supplied model verification while preserving sibling namespaces', () => {
    const checkedAt = '2026-08-30T00:00:00.000Z';
    jest.mocked(Date.now).mockReturnValue(Date.parse(checkedAt));
    const verification = Object.freeze({
      checkedAt,
      scoreHash: fingerprintEnkryptScore(benchmark),
    });
    const stored = stat();
    expect(publishEnkryptModelStats(stored, metadata(), verification).benchmarks).toEqual({
      ...siblings,
      enkrypt: { ...published, lastCheckedAt: checkedAt, staleAfter: '2026-08-31T02:00:00.000Z' },
    });
    expect(publishEnkryptModelStats(stored, metadata()).benchmarks.enkrypt).toEqual({
      ...published,
      freshness: 'stale',
    });
    expect(stored.benchmarks.enkrypt).toEqual(benchmark);
  });

  it.each([null, undefined])('strips raw Enkrypt even with %s benchmarks', benchmarks => {
    const stored = { ...stat(), benchmarks };
    const result = publishEnkryptModelStats(stored, metadata());
    expect(result.benchmarks).toBe(benchmarks);
    expect(result.openrouterData).not.toHaveProperty('enkrypt');
    expect(stored.openrouterData.enkrypt).toEqual(published);
  });

  it.each([{ isActive: false }, { isActive: null }, { isStealth: true }])(
    'withholds all saved scores for nonpublic models %j',
    overrides => {
      const result = publishEnkryptModelStats({ ...stat(), ...overrides }, metadata());
      expect(result.benchmarks).toEqual(siblings);
      expect(result.openrouterData).not.toHaveProperty('enkrypt');
    }
  );

  it('withholds all saved scores for custom LLMs', () => {
    const custom = { ...stat(), openrouterId: 'Acme/Model' };
    const result = publishEnkryptModelStats(custom, metadata(new Set(['acme/model'])));
    expect(result.benchmarks).toEqual(siblings);
    expect(result.openrouterData).not.toHaveProperty('enkrypt');
  });

  it('omits invalid or future saved snapshots without affecting siblings', () => {
    const stored = stat();
    stored.benchmarks.enkrypt.ingestedAt = 'invalid';
    expect(publishEnkryptModelStats(stored, metadata()).benchmarks).toEqual(siblings);
    stored.benchmarks.enkrypt.ingestedAt = new Date(ingestedAt + 1).toISOString();
    expect(publishEnkryptModelStats(stored, metadata()).benchmarks).toEqual(siblings);
  });

  it('parses and fingerprints each snapshot entry once across repeated publications', () => {
    const parseBenchmark = jest.spyOn(EnkryptBenchmarkSchema, 'safeParse');
    const parseVerification = jest.spyOn(EnkryptVerificationSchema, 'safeParse');
    const snapshot = metadata();
    const stored = stat();
    const verification = {
      checkedAt: benchmark.ingestedAt,
      scoreHash: fingerprintEnkryptScore(benchmark),
    };
    for (let index = 0; index < 10; index++) {
      expect(publishEnkryptModelStats(stored, snapshot, verification).benchmarks).toEqual({
        ...siblings,
        enkrypt: published,
      });
    }
    expect(parseBenchmark).toHaveBeenCalledTimes(1);
    expect(parseVerification).toHaveBeenCalledTimes(1);
  });

  it('rechecks freshness boundaries without reparsing a cached snapshot entry', () => {
    const parseBenchmark = jest.spyOn(EnkryptBenchmarkSchema, 'safeParse');
    const observedAt = ingestedAt + ENKRYPT_STALE_AFTER_MS - 1;
    const snapshot = { observedAt, generation: 0, customLlmIds: new Set<string>() };
    const stored = stat();
    jest.mocked(Date.now).mockReturnValue(observedAt);
    expect(publishEnkryptModelStats(stored, snapshot).benchmarks?.enkrypt).toEqual(published);
    jest.mocked(Date.now).mockReturnValue(observedAt + 1);
    expect(publishEnkryptModelStats(stored, snapshot).benchmarks?.enkrypt).toEqual({
      ...published,
      freshness: 'stale',
    });
    expect(parseBenchmark).toHaveBeenCalledTimes(1);
  });

  it('does not reuse a cached result computed from a different verification', () => {
    const stored = stat();
    const checkedAt = '2026-08-30T00:00:00.000Z';
    jest.mocked(Date.now).mockReturnValue(Date.parse(checkedAt));
    const snapshot = metadata();
    const verified = publishEnkryptModelStats(stored, snapshot, {
      checkedAt,
      scoreHash: fingerprintEnkryptScore(benchmark),
    });
    expect(verified.benchmarks?.enkrypt).toEqual({
      ...published,
      lastCheckedAt: checkedAt,
      staleAfter: '2026-08-31T02:00:00.000Z',
    });
    const unverified = publishEnkryptModelStats(stored, snapshot, {
      checkedAt,
      scoreHash: '0'.repeat(64),
    });
    expect(unverified.benchmarks?.enkrypt).toEqual({ ...published, freshness: 'stale' });
  });

  it('clears cached work on explicit invalidation', () => {
    const parseBenchmark = jest.spyOn(EnkryptBenchmarkSchema, 'safeParse');
    const snapshot = metadata();
    const stored = stat();
    publishEnkryptModelStats(stored, snapshot);
    expect(parseBenchmark).toHaveBeenCalledTimes(1);
    invalidateEnkryptPublicationCache();
    publishEnkryptModelStats(stored, snapshot);
    expect(parseBenchmark).toHaveBeenCalledTimes(2);
  });
});
