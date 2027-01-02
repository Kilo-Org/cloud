import { describe, expect, it } from 'vitest';

import {
  BENCHMARK_PLATFORM_PROJECT_ID,
  BENCHMARK_PROJECT_ID_MAX_LENGTH,
  BENCHMARK_PROJECT_PREFIX,
  BENCHMARK_PROJECT_SLUG_PATTERN,
  isBenchmarkProjectId,
  parseBenchmarkProjectId,
  projectDisplayLabel,
  projectDisplayLabels,
} from './benchmark-project';
import { BENCHMARK_PROJECT_SLUG_PATTERN as RE_EXPORTED_SLUG_PATTERN } from './utils';

const ROUTER_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_ROUTER_ID = '00000000-0000-4000-8000-000000000002';
const UPPERCASE_ROUTER_ID = ROUTER_ID.toUpperCase();
const NIL_ROUTER_ID = '00000000-0000-0000-0000-000000000000';
const MAX_ROUTER_ID = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
const INVALID_VERSION_ROUTER_ID = ROUTER_ID.replace('-4000-', '-0000-');
const INVALID_VARIANT_ROUTER_ID = ROUTER_ID.replace('-8000-', '-0000-');
const UNATTRIBUTED = 'Unattributed';

function benchmarkProjectId(scope: 'user' | 'org', slug: string, routerId: string): string {
  return `${BENCHMARK_PROJECT_PREFIX} / ${scope}/${slug}/${routerId}`;
}

describe('benchmark project constants', () => {
  it('re-exports the slug pattern through the shared utils entrypoint', () => {
    expect(RE_EXPORTED_SLUG_PATTERN).toBe(BENCHMARK_PROJECT_SLUG_PATTERN);
    expect(BENCHMARK_PROJECT_SLUG_PATTERN.test('my-pool')).toBe(true);
    expect(BENCHMARK_PROJECT_SLUG_PATTERN.test('Bad_Slug')).toBe(false);
  });
});

describe('parseBenchmarkProjectId', () => {
  it('formats and round-trips pool ids for both scopes', () => {
    for (const scope of ['user', 'org'] as const) {
      const id = benchmarkProjectId(scope, 'my-pool', ROUTER_ID);
      expect(parseBenchmarkProjectId(id)).toEqual({
        scope,
        slug: 'my-pool',
        routerId: ROUTER_ID,
      });
      expect(isBenchmarkProjectId(id)).toBe(true);
    }
  });

  it('accepts uppercase, nil, and max RFC 9562 UUIDs', () => {
    for (const routerId of [UPPERCASE_ROUTER_ID, NIL_ROUTER_ID, MAX_ROUTER_ID]) {
      const id = benchmarkProjectId('org', 'my-pool', routerId);
      expect(parseBenchmarkProjectId(id)).toEqual({
        scope: 'org',
        slug: 'my-pool',
        routerId,
      });
    }
  });

  it('rejects malformed, missing, overlong, and platform values', () => {
    const overlong = benchmarkProjectId('org', 'my-pool', ROUTER_ID) + 'x'.repeat(300);
    expect(overlong.length).toBeGreaterThan(BENCHMARK_PROJECT_ID_MAX_LENGTH);
    const invalidVersion = benchmarkProjectId('org', 'my-pool', INVALID_VERSION_ROUTER_ID);
    const invalidVariant = benchmarkProjectId('org', 'my-pool', INVALID_VARIANT_ROUTER_ID);
    for (const value of [
      `${BENCHMARK_PROJECT_PREFIX} / org/my-pool`,
      `${BENCHMARK_PROJECT_PREFIX} / org/my-pool/not-a-uuid`,
      `${BENCHMARK_PROJECT_PREFIX} / team/my-pool/${ROUTER_ID}`,
      `${BENCHMARK_PROJECT_PREFIX} / org/Bad_Slug/${ROUTER_ID}`,
      `${BENCHMARK_PROJECT_PREFIX} / org/platform/${ROUTER_ID}/extra`,
      `${BENCHMARK_PROJECT_PREFIX} / platform`,
      BENCHMARK_PLATFORM_PROJECT_ID,
      invalidVersion,
      invalidVariant,
      overlong,
      'handbook',
      '',
      null,
      undefined,
    ]) {
      expect(parseBenchmarkProjectId(value)).toBeNull();
    }
  });

  it('treats only pool ids and the platform sentinel as reserved', () => {
    expect(isBenchmarkProjectId(BENCHMARK_PLATFORM_PROJECT_ID)).toBe(true);
    expect(isBenchmarkProjectId(benchmarkProjectId('user', 'my-pool', ROUTER_ID))).toBe(true);
    expect(isBenchmarkProjectId(`${BENCHMARK_PROJECT_PREFIX} / junk`)).toBe(false);
    expect(isBenchmarkProjectId('handbook')).toBe(false);
    expect(isBenchmarkProjectId(null)).toBe(false);
    expect(isBenchmarkProjectId(undefined)).toBe(false);
  });
});

describe('projectDisplayLabel', () => {
  it('names a benchmark pool and keeps ordinary projects unchanged', () => {
    const pool = benchmarkProjectId('org', 'my-pool', ROUTER_ID);
    expect(projectDisplayLabel(pool, UNATTRIBUTED)).toBe('my-pool (benchmark pool)');
    expect(projectDisplayLabel('handbook', UNATTRIBUTED)).toBe('handbook');
  });

  it('labels the empty DBT sentinel as unattributed', () => {
    expect(projectDisplayLabel('', UNATTRIBUTED)).toBe(UNATTRIBUTED);
  });

  it('does not treat a malformed or platform reserved value as a benchmark pool', () => {
    const overlong = benchmarkProjectId('org', 'my-pool', ROUTER_ID) + 'x'.repeat(300);
    for (const value of [
      `${BENCHMARK_PROJECT_PREFIX} / org/my-pool`,
      `${BENCHMARK_PROJECT_PREFIX} / org/my-pool/not-a-uuid`,
      `${BENCHMARK_PROJECT_PREFIX} / team/my-pool/${ROUTER_ID}`,
      `${BENCHMARK_PROJECT_PREFIX} / org/Bad_Slug/${ROUTER_ID}`,
      `${BENCHMARK_PROJECT_PREFIX} / org/platform/${ROUTER_ID}/extra`,
      BENCHMARK_PLATFORM_PROJECT_ID,
      overlong,
    ]) {
      expect(projectDisplayLabel(value, UNATTRIBUTED)).toBe(value);
    }
  });
});

describe('projectDisplayLabels', () => {
  it('disambiguates two pools that share a slug and leaves the rest plain', () => {
    const first = benchmarkProjectId('org', 'shared', ROUTER_ID);
    const second = benchmarkProjectId('org', 'shared', OTHER_ROUTER_ID);
    const solo = benchmarkProjectId('user', 'solo', ROUTER_ID);
    const labels = projectDisplayLabels([first, second, solo, 'handbook', ''], UNATTRIBUTED);

    expect(labels.get(first)).toBe(`shared (benchmark pool, ${ROUTER_ID.slice(0, 8)})`);
    expect(labels.get(second)).toBe(`shared (benchmark pool, ${OTHER_ROUTER_ID.slice(0, 8)})`);
    expect(labels.get(solo)).toBe('solo (benchmark pool)');
    expect(labels.get('handbook')).toBe('handbook');
    expect(labels.get('')).toBe(UNATTRIBUTED);
    // The full identifier stays the key, so distinct pools never collide.
    expect(labels.size).toBe(5);
  });

  it('labels a single pool without a router suffix', () => {
    const pool = benchmarkProjectId('user', 'only', ROUTER_ID);
    expect(projectDisplayLabels([pool], UNATTRIBUTED).get(pool)).toBe('only (benchmark pool)');
  });

  it('does not mark a pool ambiguous when the same id is repeated', () => {
    const pool = benchmarkProjectId('user', 'only', ROUTER_ID);
    const labels = projectDisplayLabels([pool, pool], UNATTRIBUTED);
    expect(labels.get(pool)).toBe('only (benchmark pool)');
    expect(labels.size).toBe(1);
  });
});
