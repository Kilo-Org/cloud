import { describe, expect, it } from 'vitest';

import { projectDisplayLabel, projectDisplayLabels } from './usage-project-labels';

const ROUTER_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_ROUTER_ID = '00000000-0000-4000-8000-000000000002';
const UNATTRIBUTED = 'Unattributed';

function pool(scope: 'user' | 'org', slug: string, routerId: string): string {
  return `Auto-routing benchmarks / ${scope}/${slug}/${routerId}`;
}

describe('projectDisplayLabel', () => {
  it('names a benchmark pool and keeps ordinary projects unchanged', () => {
    expect(projectDisplayLabel(pool('org', 'my-pool', ROUTER_ID), UNATTRIBUTED)).toBe(
      'my-pool (benchmark pool)'
    );
    expect(projectDisplayLabel('handbook', UNATTRIBUTED)).toBe('handbook');
  });

  it('labels the empty sentinel as unattributed', () => {
    expect(projectDisplayLabel('', UNATTRIBUTED)).toBe(UNATTRIBUTED);
  });

  it('does not treat a malformed reserved value as a benchmark pool', () => {
    for (const value of [
      'Auto-routing benchmarks / org/my-pool',
      'Auto-routing benchmarks / org/my-pool/not-a-uuid',
      `Auto-routing benchmarks / team/my-pool/${ROUTER_ID}`,
    ]) {
      expect(projectDisplayLabel(value, UNATTRIBUTED)).toBe(value);
    }
  });
});

describe('projectDisplayLabels', () => {
  it('disambiguates two pools that share a slug and leaves the rest plain', () => {
    const first = pool('org', 'shared', ROUTER_ID);
    const second = pool('org', 'shared', OTHER_ROUTER_ID);
    const solo = pool('user', 'solo', ROUTER_ID);
    const labels = projectDisplayLabels([first, second, solo, 'handbook', ''], UNATTRIBUTED);

    expect(labels.get(first)).toBe('shared (benchmark pool, 00000000)');
    expect(labels.get(second)).toBe('shared (benchmark pool, 00000000)');
    expect(labels.get(solo)).toBe('solo (benchmark pool)');
    expect(labels.get('handbook')).toBe('handbook');
    expect(labels.get('')).toBe(UNATTRIBUTED);
    // The full identifier stays the key, so distinct pools never collide.
    expect(labels.size).toBe(5);
  });

  it('labels a single pool without a router suffix', () => {
    const single = pool('user', 'only', ROUTER_ID);
    expect(projectDisplayLabels([single], UNATTRIBUTED).get(single)).toBe('only (benchmark pool)');
  });
});
