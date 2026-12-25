import { describe, expect, it } from 'vitest';

import { projectDisplayLabels } from './usage-project-labels';

const ROUTER_ID = '550e8400-e29b-41d4-a716-446655440000';
const OTHER_ROUTER_ID = '11111111-1111-4111-8111-111111111111';
const UNATTRIBUTED = 'Unattributed';

function pool(scope: 'user' | 'org', slug: string, routerId: string): string {
  return `Auto-routing benchmarks / ${scope}/${slug}/${routerId}`;
}

describe('projectDisplayLabels', () => {
  it('names a benchmark pool and keeps ordinary projects unchanged', () => {
    const single = pool('org', 'my-pool', ROUTER_ID);
    const labels = projectDisplayLabels([single, 'handbook'], UNATTRIBUTED);
    expect(labels.get(single)).toBe('my-pool (benchmark pool)');
    expect(labels.get('handbook')).toBe('handbook');
  });

  it('labels the empty sentinel as unattributed', () => {
    expect(projectDisplayLabels([''], UNATTRIBUTED).get('')).toBe(UNATTRIBUTED);
  });

  it('does not treat a malformed reserved value as a benchmark pool', () => {
    const values = [
      'Auto-routing benchmarks / org/my-pool',
      'Auto-routing benchmarks / org/my-pool/not-a-uuid',
      `Auto-routing benchmarks / team/my-pool/${ROUTER_ID}`,
    ];
    const labels = projectDisplayLabels(values, UNATTRIBUTED);
    for (const value of values) {
      expect(labels.get(value)).toBe(value);
    }
  });

  it('disambiguates two pools that share a slug and leaves the rest plain', () => {
    const first = pool('org', 'shared', ROUTER_ID);
    const second = pool('org', 'shared', OTHER_ROUTER_ID);
    const solo = pool('user', 'solo', ROUTER_ID);
    const labels = projectDisplayLabels([first, second, solo, 'handbook', ''], UNATTRIBUTED);

    expect(labels.get(first)).toBe('shared (benchmark pool, 550e8400)');
    expect(labels.get(second)).toBe('shared (benchmark pool, 11111111)');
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
