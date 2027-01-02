import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import type { ModelStats } from '@kilocode/db/schema';
import {
  ENKRYPT_STALE_AFTER_MS,
  EnkryptBenchmarkSchema,
  EnkryptVerificationSchema,
  type EnkryptBenchmark,
} from '@kilocode/db/schema-types';
import { invalidateEnkryptPublicationCache, publishEnkryptModelStats } from './enkrypt-publication';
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
