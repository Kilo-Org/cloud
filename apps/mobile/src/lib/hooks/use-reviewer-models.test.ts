import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useReviewerModels } from './use-reviewer-models';

const mockState = vi.hoisted(() => ({
  calls: [] as {
    organizationId: string | undefined;
    audience: string;
    options: { enabled?: boolean } | undefined;
  }[],
  sentinel: { models: [] },
}));

vi.mock('@/lib/code-reviewer-config', () => ({ PERSONAL_SCOPE: 'personal' }));
vi.mock('@/lib/hooks/use-available-models', () => ({
  useAvailableModels: (
    organizationId: string | undefined,
    audience: string,
    options?: { enabled?: boolean }
  ) => {
    mockState.calls.push({ organizationId, audience, options });
    return mockState.sentinel;
  },
}));

beforeEach(() => {
  mockState.calls.length = 0;
});

describe('useReviewerModels', () => {
  it('uses the personal catalog with default enabled behavior', () => {
    const result = useReviewerModels('personal');

    expect(result).toBe(mockState.sentinel);
    expect(mockState.calls).toEqual([
      { organizationId: undefined, audience: 'shared_services', options: {} },
    ]);
  });

  it('uses the organization catalog and forwards the enabled option', () => {
    const result = useReviewerModels('org_1', { enabled: false });

    expect(result).toBe(mockState.sentinel);
    expect(mockState.calls).toEqual([
      {
        organizationId: 'org_1',
        audience: 'shared_services',
        options: { enabled: false },
      },
    ]);
  });
});
