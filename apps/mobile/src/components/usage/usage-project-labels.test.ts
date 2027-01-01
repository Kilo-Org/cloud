import { describe, expect, it } from 'vitest';

import { projectDisplayLabel, projectDisplayLabels } from '@kilocode/app-shared/utils';

const ROUTER_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_ROUTER_ID = '00000000-0000-4000-8000-000000000002';
const UNATTRIBUTED = 'Unattributed';

function benchmarkProjectId(scope: 'user' | 'org', slug: string, routerId: string): string {
  return `Auto-routing benchmarks / ${scope}/${slug}/${routerId}`;
}

describe('projectDisplayLabel', () => {
  it('names a benchmark pool and keeps ordinary projects unchanged', () => {
    const pool = benchmarkProjectId('org', 'my-pool', ROUTER_ID);
    expect(projectDisplayLabel(pool, UNATTRIBUTED)).toBe('my-pool (benchmark pool)');
    expect(projectDisplayLabel('handbook', UNATTRIBUTED)).toBe('handbook');
  });

  it('labels the empty DBT sentinel as unattributed', () => {
    expect(projectDisplayLabel('', UNATTRIBUTED)).toBe(UNATTRIBUTED);
  });

  it('does not treat a malformed reserved value as a benchmark pool', () => {
    for (const value of [
      'Auto-routing benchmarks / org/my-pool',
      'Auto-routing benchmarks / org/my-pool/not-a-uuid',
      `Auto-routing benchmarks / team/my-pool/${ROUTER_ID}`,
      `Auto-routing benchmarks / org/Bad_Slug/${ROUTER_ID}`,
      `Auto-routing benchmarks / org/platform/${ROUTER_ID}/extra`,
      'Auto-routing benchmarks / platform',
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
});
