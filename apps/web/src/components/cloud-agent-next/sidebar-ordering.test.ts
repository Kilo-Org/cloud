import { describe, expect, it } from '@jest/globals';
import {
  comparePositionKeys,
  getPositionBetween,
  groupWorkspaceGroupsByDestination,
  isValidPositionKey,
  sortWorkspaceGroups,
  sortSmartFolderGroups,
  type SidebarWorkspaceGroup,
  type SidebarWorkspaceRow,
} from './sidebar-ordering';

const AT = '2026-01-01T00:00:00.000Z';

function row(
  worktreeId: string,
  overrides: Partial<SidebarWorkspaceRow> = {}
): SidebarWorkspaceRow {
  return {
    worktreeId,
    createdAt: AT,
    lastActivityAt: AT,
    sidebarPosition: null,
    statusUpdatedAt: null,
    destination: { kind: 'ungrouped' },
    ...overrides,
  };
}

function group(
  worktreeId: string,
  overrides: Partial<SidebarWorkspaceRow> = {},
  layers: SidebarWorkspaceRow[] = []
): SidebarWorkspaceGroup {
  return { root: row(worktreeId, overrides), layers };
}

function countReads<K extends keyof SidebarWorkspaceRow>(
  target: SidebarWorkspaceRow,
  key: K,
  onRead: () => void
): void {
  const value = target[key];
  Object.defineProperty(target, key, {
    enumerable: true,
    get() {
      onRead();
      return value;
    },
  });
}

describe('workspace ordering', () => {
  it('orders manual rows with the unpositioned first, then bytewise positions', () => {
    const groups = [
      group('positioned-9', { sidebarPosition: 'a9' }),
      group('unpositioned-old', {
        createdAt: '2025-01-01T00:00:00.000Z',
      }),
      group('positioned-8', { sidebarPosition: 'a8' }),
      group('unpositioned-new'),
    ];
    expect(sortWorkspaceGroups(groups, 'manual').map(item => item.root.worktreeId)).toEqual([
      'unpositioned-new',
      'unpositioned-old',
      'positioned-8',
      'positioned-9',
    ]);
    expect(comparePositionKeys('a8', 'a9')).toBeLessThan(0);
  });

  it('orders invalid manual positions as unpositioned', () => {
    const groups = [
      group('valid', { sidebarPosition: 'a', createdAt: '2025-01-01T00:00:00.000Z' }),
      group('invalid-upper', { sidebarPosition: 'B', createdAt: '2026-01-01T00:00:00.000Z' }),
      group('invalid-zero', { sidebarPosition: '0', createdAt: '2025-06-01T00:00:00.000Z' }),
    ];
    expect(sortWorkspaceGroups(groups, 'manual').map(item => item.root.worktreeId)).toEqual([
      'invalid-upper',
      'invalid-zero',
      'valid',
    ]);
  });

  it('breaks activity ties by root activity, creation time, then worktree id', () => {
    const newestLayer = new Date(Date.UTC(2026, 0, 1)).toISOString();
    const groups = [
      group('b-old', { createdAt: '2025-01-01T00:00:00.000Z' }),
      group('a-old', { createdAt: '2025-01-01T00:00:00.000Z' }),
      group('newer', { createdAt: '2025-02-01T00:00:00.000Z' }),
      group(
        'layer-only',
        {
          createdAt: '2026-01-01T00:00:00.000Z',
          lastActivityAt: '2025-06-01T00:00:00.000Z',
        },
        [row('layer', { lastActivityAt: newestLayer })]
      ),
    ];
    expect(sortWorkspaceGroups(groups, 'activity').map(item => item.root.worktreeId)).toEqual([
      'newer',
      'a-old',
      'b-old',
      'layer-only',
    ]);
  });

  it('orders activity rows by last activity and falls back to created order on ties', () => {
    const groups = [
      group('old', { createdAt: '2025-01-01T00:00:00.000Z' }),
      group('newer', {
        createdAt: '2025-02-01T00:00:00.000Z',
        lastActivityAt: '2026-02-01T00:00:00.000Z',
      }),
      group('newest', { lastActivityAt: '2026-03-01T00:00:00.000Z' }),
    ];
    expect(sortWorkspaceGroups(groups, 'activity').map(item => item.root.worktreeId)).toEqual([
      'newest',
      'newer',
      'old',
    ]);
  });

  it('creates and validates fractional positions with the shared helper', () => {
    const between = getPositionBetween('a2', null);
    expect(isValidPositionKey(between)).toBe(true);
    expect(comparePositionKeys(between, 'a2')).toBeGreaterThan(0);
    expect(isValidPositionKey('a0')).toBe(false);
    expect(isValidPositionKey(null)).toBe(false);
  });

  it('orders a stack by the newest layer activity', () => {
    const stacked = group('stack', {}, [
      row('layer', { lastActivityAt: '2026-03-01T00:00:00.000Z' }),
    ]);
    expect(sortWorkspaceGroups([group('other'), stacked], 'activity')[0]).toBe(stacked);
  });

  it('parses each activity timestamp once per group row before sorting', () => {
    let reads = 0;
    const groups = Array.from({ length: 24 }, (_, index) => {
      const timestamp = new Date(Date.UTC(2026, 0, 1, index)).toISOString();
      const root = row(`root-${String(index).padStart(2, '0')}`, { lastActivityAt: timestamp });
      countReads(root, 'lastActivityAt', () => reads++);
      const layers = Array.from({ length: 2 }, (_, layerIndex) => {
        const layer = row(`layer-${index}-${layerIndex}`, {
          lastActivityAt: new Date(Date.UTC(2026, 1, 1, index, layerIndex)).toISOString(),
        });
        countReads(layer, 'lastActivityAt', () => reads++);
        return layer;
      });
      return { root, layers };
    });

    const sorted = sortWorkspaceGroups(groups, 'activity');

    expect(sorted.map(item => item.root.worktreeId).slice(0, 3)).toEqual([
      'root-23',
      'root-22',
      'root-21',
    ]);
    expect(reads).toBe(groups.length * 3);
  });
});

describe('smart folder ordering', () => {
  it('uses its own saved order, not positions from regular folders or Ungrouped', () => {
    const groups = [
      group('first', { sidebarPosition: 'a2' }),
      group('second', { sidebarPosition: 'a1' }),
    ];
    expect(sortSmartFolderGroups(groups, 'manual', ['first', 'second'])).toEqual(groups);
    expect(groups.map(item => item.root.sidebarPosition)).toEqual(['a2', 'a1']);
  });

  it('puts new members above the saved order, even if they already have sidebar positions', () => {
    const groups = [
      group('saved-first'),
      group('new-old-workspace', {
        sidebarPosition: 'z',
        createdAt: '2025-01-01T00:00:00.000Z',
        statusUpdatedAt: '2026-03-01T00:00:00.000Z',
      }),
      group('saved-second'),
      group('other-new', { statusUpdatedAt: '2026-02-01T00:00:00.000Z' }),
    ];
    expect(
      sortSmartFolderGroups(groups, 'manual', ['saved-first', 'saved-second']).map(
        item => item.root.worktreeId
      )
    ).toEqual(['new-old-workspace', 'other-new', 'saved-first', 'saved-second']);
  });

  it('uses stack activity for new arrivals and ignores saved members that no longer match', () => {
    const root = group('stack', {}, [
      row('layer', { statusUpdatedAt: '2026-02-01T00:00:00.000Z' }),
    ]);
    expect(sortSmartFolderGroups([group('other'), root], 'manual', ['absent'])).toEqual([
      root,
      group('other'),
    ]);
  });

  it('reads each new arrival timestamp once before sorting', () => {
    let reads = 0;
    const groups = Array.from({ length: 24 }, (_, index) => {
      const root = row(`root-${String(index).padStart(2, '0')}`, {
        statusUpdatedAt: new Date(Date.UTC(2026, 0, 1, index)).toISOString(),
      });
      countReads(root, 'statusUpdatedAt', () => reads++);
      const layers = Array.from({ length: 2 }, (_, layerIndex) => {
        const layer = row(`layer-${index}-${layerIndex}`, {
          statusUpdatedAt: new Date(Date.UTC(2026, 1, 1, index, layerIndex)).toISOString(),
        });
        countReads(layer, 'statusUpdatedAt', () => reads++);
        return layer;
      });
      return { root, layers };
    });

    const sorted = sortSmartFolderGroups(groups, 'manual', ['absent']);

    expect(sorted.map(item => item.root.worktreeId).slice(0, 3)).toEqual([
      'root-23',
      'root-22',
      'root-21',
    ]);
    expect(reads).toBe(groups.length * 3);
  });

  it.each(['created', 'activity'] as const)(
    'keeps %s sorting independent of manual order',
    order => {
      const groups = [group('old', { createdAt: '2025-01-01T00:00:00.000Z' }), group('new')];
      expect(sortSmartFolderGroups(groups, order, ['old', 'new'])).toEqual(
        sortWorkspaceGroups(groups, order)
      );
    }
  );
});

describe('groupWorkspaceGroupsByDestination', () => {
  const needsYou = group('needs', { destination: { kind: 'smart', preset: 'needs_you' } });
  const manual = group('manual', { destination: { kind: 'manual', folderId: 'manual-folder' } });
  const inReview = group('review', { destination: { kind: 'smart', preset: 'in_review' } });
  const done = group('done', { destination: { kind: 'smart', preset: 'done' } });

  it('groups rows by the destination selected by the server', () => {
    const destinations = groupWorkspaceGroupsByDestination([needsYou, manual, inReview, done]);
    expect(destinations.smart.get('needs_you')?.map(item => item.root.worktreeId)).toEqual([
      'needs',
    ]);
    expect(destinations.manual.get('manual-folder')?.map(item => item.root.worktreeId)).toEqual([
      'manual',
    ]);
    expect(destinations.smart.get('in_review')?.map(item => item.root.worktreeId)).toEqual([
      'review',
    ]);
    expect(destinations.smart.get('done')?.map(item => item.root.worktreeId)).toEqual(['done']);
    expect(destinations.unfiled).toEqual([]);
  });

  it('preserves server-selected destinations without recalculating them', () => {
    const destinations = groupWorkspaceGroupsByDestination([
      group('ungrouped'),
      { ...manual, layers: [row('running')] },
    ]);
    expect(destinations.smart.size).toBe(0);
    expect(destinations.manual.get('manual-folder')?.map(item => item.root.worktreeId)).toEqual([
      'manual',
    ]);
    expect(destinations.unfiled.map(item => item.root.worktreeId)).toEqual(['ungrouped']);
  });
});
