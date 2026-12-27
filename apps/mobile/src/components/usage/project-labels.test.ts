import { describe, expect, it } from 'vitest';

import { projectDisplayLabel, projectDisplayLabels } from './project-labels';

const ROUTER_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_ROUTER_ID = '00000000-0000-4000-8000-000000000002';
const TEMPLATES = {
  unattributed: 'Unattributed',
  benchmarkPool: '{{slug}} (benchmark pool)',
  benchmarkPoolDisambiguated: '{{slug}} (benchmark pool, {{routerId}})',
} as const;

function benchmarkPoolId(scope: 'user' | 'org', slug: string, routerId: string): string {
  return `Auto-routing benchmarks / ${scope}/${slug}/${routerId}`;
}

describe('projectDisplayLabel', () => {
  it('names a benchmark pool and keeps ordinary projects unchanged', () => {
    const pool = benchmarkPoolId('org', 'my-pool', ROUTER_ID);
    expect(projectDisplayLabel(pool, TEMPLATES)).toBe('my-pool (benchmark pool)');
    expect(projectDisplayLabel('handbook', TEMPLATES)).toBe('handbook');
  });

  it('labels the empty value as unattributed', () => {
    expect(projectDisplayLabel('', TEMPLATES)).toBe('Unattributed');
  });

  it('does not treat malformed reserved values as benchmark pools', () => {
    for (const value of [
      'Auto-routing benchmarks',
      'Auto-routing benchmarks / org/my-pool',
      'Auto-routing benchmarks / org/my-pool/not-a-uuid',
      'Auto-routing benchmarks / team/my-pool/00000000-0000-4000-8000-000000000001',
      'Auto-routing benchmarks / User/my-pool/00000000-0000-4000-8000-000000000001',
      'Auto-routing benchmarks / org/my-pool/00000000-0000-4000-8000-000000000001/extra',
      'Auto-routing benchmarks / platform',
    ]) {
      expect(projectDisplayLabel(value, TEMPLATES)).toBe(value);
    }
  });
});

describe('projectDisplayLabels', () => {
  it('disambiguates two pools that share a slug and leaves the rest unchanged', () => {
    const first = benchmarkPoolId('org', 'shared', ROUTER_ID);
    const second = benchmarkPoolId('user', 'shared', OTHER_ROUTER_ID);
    const solo = benchmarkPoolId('org', 'solo', ROUTER_ID);
    const labels = projectDisplayLabels([first, second, solo, 'handbook', ''], TEMPLATES);

    expect(labels.get(first)).toBe('shared (benchmark pool, 00000001)');
    expect(labels.get(second)).toBe('shared (benchmark pool, 00000002)');
    expect(labels.get(first)).not.toBe(labels.get(second));
    expect(labels.get(solo)).toBe('solo (benchmark pool)');
    expect(labels.get('handbook')).toBe('handbook');
    expect(labels.get('')).toBe('Unattributed');
    // The full identifier stays the key, so distinct pools never collide.
    expect(labels.size).toBe(5);
  });

  it('labels a single pool without a router suffix', () => {
    const pool = benchmarkPoolId('user', 'only', ROUTER_ID);
    expect(projectDisplayLabels([pool], TEMPLATES).get(pool)).toBe('only (benchmark pool)');
  });

  it('uses the supplied localized templates for generated labels', () => {
    const pool = benchmarkPoolId('org', 'shared', ROUTER_ID);
    const labels = projectDisplayLabels([pool, ''], {
      unattributed: 'Sans projet',
      benchmarkPool: '{{slug}} (pool)',
      benchmarkPoolDisambiguated: '{{slug}} (pool {{routerId}})',
    });

    expect(labels.get(pool)).toBe('shared (pool)');
    expect(labels.get('')).toBe('Sans projet');
  });
});
