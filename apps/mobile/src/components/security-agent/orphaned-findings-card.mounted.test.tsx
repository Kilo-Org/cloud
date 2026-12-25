// Mounted regression for the orphaned-findings card: bounded initial rows with
// on-demand loading, per-scope page reset, memoized parent updates, and the
// delete phase where each row owns its own busy state and refusal.

import { createElement, type ReactNode, useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as SurfaceFeedbackModule from '@/lib/surface-feedback';

import { i18n } from '@/i18n';
import { act, type TestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { ORPHANED_REPOSITORIES_PAGE_SIZE, OrphanedFindingsCard } from './orphaned-findings-card';

/** One delete call the transport recorded, with the handle its test settles. */
type DeleteCall = { repoFullName: string; settle: (ok: boolean) => void };

type ConfirmRequest = { onConfirm: () => void };

type Repository = { repoFullName: string; findingCount: number };

const world = vi.hoisted(() => {
  const deletes: DeleteCall[] = [];
  return {
    deletes,
    confirm: vi.fn<(request: ConfirmRequest) => void>(),
    repositories: [] as Repository[],
    textRenders: [] as ReactNode[],
    mutateAsync: (repoFullName: string) =>
      new Promise<{ deletedCount: number }>((resolve, reject) => {
        deletes.push({
          repoFullName,
          settle: (ok: boolean) => {
            if (ok) {
              resolve({ deletedCount: 3 });
              return;
            }
            reject(new Error('The delete failed.'));
          },
        });
      }),
  };
});

vi.mock('react-native', () => ({ Platform: { OS: 'ios' }, Pressable: 'Pressable', View: 'View' }));

vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));

vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({
    confirm: world.confirm,
    dialog: null,
  }),
}));

vi.mock('@/components/ui/icons', () => ({ ShieldAlert: 'ShieldAlert' }));

vi.mock('@/components/ui/text', async () => {
  const React = await import('react');
  return {
    Text: (props: { children?: ReactNode }) => {
      world.textRenders.push(props.children);
      return React.createElement('Text', null, props.children);
    },
    TextClassContext: React.createContext<string | undefined>(undefined),
  };
});

vi.mock('@/lib/format', () => ({ formatNumber: String }));

vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#000', mutedForeground: '#666' }),
}));

vi.mock('@/lib/hooks/use-security-orphaned-findings', () => ({
  useOrphanedRepositories: () => ({ data: world.repositories }),
  useDeleteFindingsByRepository: () => ({ mutateAsync: world.mutateAsync }),
}));

vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { success: vi.fn(), error: vi.fn() },
}));

/** The one part of a surface store a case can read from outside the card. */
type RecordedSnapshot = { readonly states: ReadonlyMap<string, unknown> };
type RecordedStore = { getSnapshot: () => RecordedSnapshot };

/** Every surface store the adapters created, so a case can see what a settle left. */
const stores = vi.hoisted(() => ({ all: [] as RecordedStore[] }));

vi.mock('@/lib/surface-feedback', async importOriginal => {
  const actual = await importOriginal<typeof SurfaceFeedbackModule>();
  return {
    ...actual,
    createSurfaceFeedbackStore: () => {
      const created: RecordedStore = actual.createSurfaceFeedbackStore();
      stores.all.push(created);
      return created;
    },
  };
});

function makeRepositories(count: number): Repository[] {
  return Array.from({ length: count }, (_, index) => ({
    repoFullName: `acme/repo-${String(index + 1).padStart(2, '0')}`,
    findingCount: index + 1,
  }));
}

/** The Clear control of one repository row. */
function clearButton(renderer: TestRenderer.ReactTestRenderer, repoFullName: string) {
  const label = i18n.t('securityAgent.orphanedFindings.clearLabel', { repository: repoFullName });
  const found = renderer.root.findAll(node => node.props.accessibilityLabel === label)[0];
  if (!found) {
    throw new Error(`no Clear control for ${repoFullName}`);
  }
  return found;
}

/** How many repository rows currently mount their Clear control. */
function visibleRowCount(renderer: TestRenderer.ReactTestRenderer): number {
  return world.repositories.filter(repo => {
    const label = i18n.t('securityAgent.orphanedFindings.clearLabel', {
      repository: repo.repoFullName,
    });
    return renderer.root.findAll(node => node.props.accessibilityLabel === label).length > 0;
  }).length;
}

function loadMoreButton(renderer: TestRenderer.ReactTestRenderer) {
  return renderer.root.findAll(
    node =>
      String(node.type) === 'Button' && node.props.accessibilityLabel === i18n.t('common.loadMore')
  );
}

/** Presses the visible Load more button. */
function pressLoadMore(renderer: TestRenderer.ReactTestRenderer) {
  const [button] = loadMoreButton(renderer);
  if (!button) {
    throw new Error('no Load more button');
  }
  const onPress = button.props.onPress;
  if (typeof onPress !== 'function') {
    throw new TypeError('the Load more button has no press handler');
  }
  act(() => {
    (onPress as () => void)();
  });
}

/** How many times a repository's name text rendered since the counter was reset. */
function nameTextRenders(repoFullName: string): number {
  return world.textRenders.filter(children => children === repoFullName).length;
}

/** Whether each row's Clear control is disabled, in render order. */
function disabledStates(renderer: TestRenderer.ReactTestRenderer): boolean[] {
  return ['acme/one', 'acme/two'].map(repo => clearButton(renderer, repo).props.disabled === true);
}

/** Presses Clear for a repository, then accepts the confirmation. */
async function confirmClear(renderer: TestRenderer.ReactTestRenderer, repoFullName: string) {
  const press = clearButton(renderer, repoFullName).props.onPress;
  if (typeof press !== 'function') {
    throw new TypeError('the Clear control has no press handler');
  }
  act(() => {
    (press as () => void)();
  });
  const request = world.confirm.mock.calls.at(-1)?.[0];
  if (!request) {
    throw new Error('the delete confirmation was not requested');
  }
  await act(async () => {
    request.onConfirm();
    await Promise.resolve();
  });
}

beforeEach(() => {
  world.deletes.length = 0;
  world.confirm.mockReset();
  world.textRenders.length = 0;
  world.repositories = [
    { repoFullName: 'acme/one', findingCount: 3 },
    { repoFullName: 'acme/two', findingCount: 5 },
  ];
  stores.all.length = 0;
});

describe('OrphanedFindingsCard paging and memoization', () => {
  it('mounts one page initially and reveals the rest through Load more', async () => {
    world.repositories = makeRepositories(ORPHANED_REPOSITORIES_PAGE_SIZE * 2 + 5);
    const mounted = await renderWithProviders(
      createElement(OrphanedFindingsCard, { scope: 'org-1', canManage: true })
    );
    const renderer = mounted.renderer;

    expect(visibleRowCount(renderer)).toBe(ORPHANED_REPOSITORIES_PAGE_SIZE);
    expect(loadMoreButton(renderer)).toHaveLength(1);

    pressLoadMore(renderer);
    expect(visibleRowCount(renderer)).toBe(ORPHANED_REPOSITORIES_PAGE_SIZE * 2);
    expect(loadMoreButton(renderer)).toHaveLength(1);

    pressLoadMore(renderer);
    expect(visibleRowCount(renderer)).toBe(ORPHANED_REPOSITORIES_PAGE_SIZE * 2 + 5);
    expect(loadMoreButton(renderer)).toHaveLength(0);

    renderer.unmount();
  });

  it('resets the visible page when scope changes', async () => {
    world.repositories = makeRepositories(ORPHANED_REPOSITORIES_PAGE_SIZE * 2);
    const mounted = await renderWithProviders(
      createElement(OrphanedFindingsCard, { scope: 'org-1', canManage: true })
    );
    const renderer = mounted.renderer;

    pressLoadMore(renderer);
    expect(visibleRowCount(renderer)).toBe(ORPHANED_REPOSITORIES_PAGE_SIZE * 2);

    act(() => {
      renderer.update(createElement(OrphanedFindingsCard, { scope: 'org-2', canManage: true }));
    });
    expect(visibleRowCount(renderer)).toBe(ORPHANED_REPOSITORIES_PAGE_SIZE);

    pressLoadMore(renderer);
    expect(visibleRowCount(renderer)).toBe(ORPHANED_REPOSITORIES_PAGE_SIZE * 2);

    act(() => {
      renderer.update(createElement(OrphanedFindingsCard, { scope: 'org-1', canManage: true }));
    });
    expect(visibleRowCount(renderer)).toBe(ORPHANED_REPOSITORIES_PAGE_SIZE);

    renderer.unmount();
  });

  it('skips rendering the card when an unrelated parent update keeps its props', async () => {
    let parentRenders = 0;
    let rerenderParent: () => void = () => undefined;
    function Parent() {
      parentRenders += 1;
      const [, setTick] = useState(0);
      rerenderParent = () => {
        setTick(value => value + 1);
      };
      return createElement(OrphanedFindingsCard, { scope: 'org-1', canManage: true });
    }

    const mounted = await renderWithProviders(createElement(Parent));
    const renderer = mounted.renderer;
    expect(visibleRowCount(renderer)).toBe(2);
    world.textRenders.length = 0;

    const rendersBefore = parentRenders;
    act(() => {
      rerenderParent();
    });

    expect(parentRenders).toBe(rendersBefore + 1);
    expect(world.textRenders).toEqual([]);

    renderer.unmount();
  });

  it('re-renders only the row whose delete state changes', async () => {
    const mounted = await renderWithProviders(
      createElement(OrphanedFindingsCard, { scope: 'org-1', canManage: true })
    );
    const renderer = mounted.renderer;
    world.textRenders.length = 0;

    await confirmClear(renderer, 'acme/one');
    expect(nameTextRenders('acme/one')).toBeGreaterThan(0);
    expect(nameTextRenders('acme/two')).toBe(0);

    world.textRenders.length = 0;
    await act(async () => {
      world.deletes[0]?.settle(false);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(nameTextRenders('acme/one')).toBeGreaterThan(0);
    expect(nameTextRenders('acme/two')).toBe(0);

    renderer.unmount();
  });
});

describe('OrphanedFindingsCard delete phase', () => {
  it('a failed delete for one repository does not leave another dimmed', async () => {
    const mounted = await renderWithProviders(
      createElement(OrphanedFindingsCard, { scope: 'org-1', canManage: true })
    );
    const renderer = mounted.renderer;

    await confirmClear(renderer, 'acme/one');
    expect(world.deletes.map(call => call.repoFullName)).toEqual(['acme/one']);
    expect(disabledStates(renderer)).toEqual([true, false]);

    await confirmClear(renderer, 'acme/two');
    expect(world.deletes.map(call => call.repoFullName)).toEqual(['acme/one', 'acme/two']);
    expect(disabledStates(renderer)).toEqual([true, true]);

    // A fails: only A's row goes live again, while B is still deleting.
    await act(async () => {
      world.deletes[0]?.settle(false);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(disabledStates(renderer)).toEqual([false, true]);

    await act(async () => {
      world.deletes[1]?.settle(true);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(disabledStates(renderer)).toEqual([false, false]);

    renderer.unmount();
  });

  it('a failed delete leaves nothing admitted for that repository', async () => {
    const mounted = await renderWithProviders(
      createElement(OrphanedFindingsCard, { scope: 'org-1', canManage: true })
    );
    const renderer = mounted.renderer;

    await confirmClear(renderer, 'acme/one');
    await act(async () => {
      world.deletes[0]?.settle(false);
      await Promise.resolve();
      await Promise.resolve();
    });

    // The mutation hook's toast names the failure and the row is pressable
    // again, so the store must not keep the refused delete's entry until the
    // card unmounts.
    expect(stores.all.map(store => store.getSnapshot().states.size)).toEqual([0]);
    expect(disabledStates(renderer)).toEqual([false, false]);

    renderer.unmount();
  });
});
