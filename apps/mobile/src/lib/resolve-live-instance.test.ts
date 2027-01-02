import { describe, expect, it } from 'vitest';

import { type InstancePickerInstance } from '@/lib/picker-bridge';

import { resolveLiveInstance } from './resolve-live-instance';

const SELECTED: InstancePickerInstance = {
  connectionId: 'conn-stale',
  name: 'host-a',
  projectName: 'proj',
  kind: 'cli',
  startedAt: null,
  gitBranch: null,
};

describe('resolveLiveInstance', () => {
  it('returns the instance with the same connectionId', () => {
    const live: InstancePickerInstance = {
      ...SELECTED,
      version: '1.2.3',
    };

    expect(resolveLiveInstance(SELECTED, [live])).toBe(live);
  });

  it('returns null when another instance shares name and projectName but has a different connectionId', () => {
    const sameNamedPeer: InstancePickerInstance = {
      ...SELECTED,
      connectionId: 'conn-live',
    };

    expect(resolveLiveInstance(SELECTED, [sameNamedPeer])).toBeNull();
  });

  it('returns null when no instance matches the connectionId', () => {
    const unrelated: InstancePickerInstance = {
      ...SELECTED,
      connectionId: 'conn-other',
      name: 'host-b',
      projectName: 'other',
    };

    expect(resolveLiveInstance(SELECTED, [unrelated])).toBeNull();
    expect(resolveLiveInstance(SELECTED, [])).toBeNull();
  });
});
