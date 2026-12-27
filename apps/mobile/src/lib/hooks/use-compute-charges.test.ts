import { describe, expect, test, vi } from 'vitest';

import { buildComputeChargesInput } from './use-compute-charges';
import { usageRangeWindow } from './usage-window';

vi.mock('@tanstack/react-query', () => ({ useQuery: vi.fn() }));
vi.mock('@/lib/trpc', () => ({ useTRPC: () => ({}) }));
vi.mock('@/lib/hooks/use-app-lifecycle', () => ({ useAppLifecycle: () => ({ isActive: true }) }));

const NOW = new Date('2026-11-12T15:30:00.000Z');
const WINDOW = usageRangeWindow('7d', NOW);

describe('buildComputeChargesInput', () => {
  test('maps a personal scope to its own charges with no organization', () => {
    expect(
      buildComputeChargesInput({
        scope: { kind: 'personal' },
        window: WINDOW,
        groupBy: 'day',
        page: 0,
      })
    ).toEqual({
      view: 'self',
      startDate: '2026-11-06T00:00:00.000Z',
      endDate: '2026-11-12T15:30:00.000Z',
      groupBy: 'day',
      page: 0,
    });
  });

  test('maps an organization-wide scope to all charges in that organization', () => {
    expect(
      buildComputeChargesInput({
        scope: { kind: 'organization', organizationId: 'org-1', orgWide: true },
        window: WINDOW,
        groupBy: 'session',
        page: 2,
      })
    ).toEqual({
      organizationId: 'org-1',
      view: 'all',
      startDate: '2026-11-06T00:00:00.000Z',
      endDate: '2026-11-12T15:30:00.000Z',
      groupBy: 'session',
      page: 2,
    });
  });

  test('maps a personal-context membership to self charges inside that organization', () => {
    expect(
      buildComputeChargesInput({
        scope: { kind: 'personal', includeOrgs: true, organizationId: 'org-2' },
        window: WINDOW,
        groupBy: 'day',
        page: 0,
      })
    ).toEqual({
      organizationId: 'org-2',
      view: 'self',
      startDate: '2026-11-06T00:00:00.000Z',
      endDate: '2026-11-12T15:30:00.000Z',
      groupBy: 'day',
      page: 0,
    });
  });

  test('maps an organization member scope to their own charges inside that organization', () => {
    expect(
      buildComputeChargesInput({
        scope: { kind: 'organization', organizationId: 'org-1', orgWide: false },
        window: WINDOW,
        groupBy: 'day',
        page: 1,
      })
    ).toEqual({
      organizationId: 'org-1',
      view: 'self',
      startDate: '2026-11-06T00:00:00.000Z',
      endDate: '2026-11-12T15:30:00.000Z',
      groupBy: 'day',
      page: 1,
    });
  });
});
