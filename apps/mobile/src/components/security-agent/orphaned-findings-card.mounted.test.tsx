// Mounted regression for the orphaned-findings card: bounded list virtualization,
// per-row delete phases, and memoization across unrelated parent re-renders.

import { createElement, type ReactNode, useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as SurfaceFeedbackModule from '@/lib/surface-feedback';

import { i18n } from '@/i18n';
import { act, type TestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { OrphanedFindingsCard } from './orphaned-findings-card';

type DeleteCall = { repoFullName: string; settle: (ok: boolean) => void };
type ConfirmRequest = { onConfirm: () => void };
type RepositoryFixture = { repoFullName: string; findingCount: number };
type FlashListProps = {
  data: readonly RepositoryFixture[];
  renderItem: (info: { item: RepositoryFixture | undefined; index: number }) => ReactNode;
  keyExtractor: (item: RepositoryFixture | undefined, index: number) => string;
  getItemType?: (item: RepositoryFixture, index: number) => string;
  extraData?: unknown;
  [key: string]: unknown;
};
type RowTrailingActionSpec = {
  kind?: string;
  label?: string;
  accessibilityLabel?: string;
  disabled?: boolean;
  accessibilityState?: unknown;
  onPress?: () => void;
};
type RecordedSnapshot = { readonly states: ReadonlyMap<string, unknown> };
type RecordedStore = { getSnapshot: () => RecordedSnapshot };

const world = vi.hoisted(() => ({
  deletes: [] as DeleteCall[],
  confirm: vi.fn<(request: ConfirmRequest) => void>(),
}));

const testState = vi.hoisted(() => ({
  shieldRenders: 0,
  clearRenders: new Map<string, number>(),
  flashRenders: [] as { props: FlashListProps }[],
}));

const stores = vi.hoisted(() => ({ all: [] as RecordedStore[] }));

vi.mock('react-native', () => ({ Platform: { OS: 'ios' }, Pressable: 'Pressable', View: 'View' }));

vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({
    confirm: (request: ConfirmRequest) => {
      world.confirm(request);
    },
    dialog: null,
  }),
}));

vi.mock('@/components/ui/icons', async () => {
  const { createElement: h } = await import('react');
  return {
    ShieldAlert: (props: Record<string, unknown>) => {
      testState.shieldRenders += 1;
      return h('ShieldAlert', props);
    },
  };
});

vi.mock('@/components/ui/row-trailing', async () => {
  const { createElement: h } = await import('react');
  return {
    renderRowTrailing: (spec: RowTrailingActionSpec | undefined) => {
      if (spec?.kind !== 'action') {
        return null;
      }
      const label = spec.accessibilityLabel ?? spec.label ?? '';
      testState.clearRenders.set(label, (testState.clearRenders.get(label) ?? 0) + 1);
      return h('ClearAction', {
        accessibilityLabel: label,
        disabled: spec.disabled === true,
        accessibilityState: spec.accessibilityState,
        onPress: spec.onPress,
      });
    },
  };
});

vi.mock('@shopify/flash-list', async () => {
  const { createElement: h, Fragment: F } = await import('react');
  return {
    FlashList: (props: FlashListProps) => {
      testState.flashRenders.push({ props });
      const rows = props.data.map((item, index) =>
        h(F, { key: props.keyExtractor(item, index) }, props.renderItem({ item, index }))
      );
      return h('FlashList', props, ...rows);
    },
  };
});

vi.mock('@/components/ui/text', async () => {
  const React = await import('react');
  return { Text: 'Text', TextClassContext: React.createContext<string | undefined>(undefined) };
});

vi.mock('@/lib/format', () => ({ formatNumber: String }));

vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#000', mutedForeground: '#666' }),
}));

const ORPHANED_REPOSITORIES = [
  { repoFullName: 'acme/one', findingCount: 3 },
  { repoFullName: 'acme/two', findingCount: 5 },
];

vi.mock('@/lib/hooks/use-security-orphaned-findings', () => ({
  useDeleteFindingsByRepository: () => ({
    mutateAsync: (repoFullName: string) =>
      new Promise((resolve, reject) => {
        world.deletes.push({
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
  }),
}));

vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { success: vi.fn(), error: vi.fn() },
}));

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

function renderCard(
  orphanedRepositories: readonly RepositoryFixture[] | undefined,
  canManage = true
) {
  return renderWithProviders(
    createElement(OrphanedFindingsCard, { scope: 'org-1', canManage, orphanedRepositories })
  );
}

function repositories(count: number): RepositoryFixture[] {
  return Array.from({ length: count }, (_, index) => ({
    repoFullName: `acme/repo-${index}`,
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

async function settleDelete(index: number, ok: boolean) {
  await act(async () => {
    world.deletes[index]?.settle(ok);
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  world.deletes.length = 0;
  world.confirm.mockReset();
  stores.all.length = 0;
  testState.shieldRenders = 0;
  testState.clearRenders.clear();
  testState.flashRenders.length = 0;
});

describe('OrphanedFindingsCard', () => {
  it('a failed delete for one repository does not leave another dimmed', async () => {
    const mounted = await renderCard(ORPHANED_REPOSITORIES);
    const renderer = mounted.renderer;

    await confirmClear(renderer, 'acme/one');
    expect(world.deletes.map(call => call.repoFullName)).toEqual(['acme/one']);
    expect(disabledStates(renderer)).toEqual([true, false]);

    await confirmClear(renderer, 'acme/two');
    expect(world.deletes.map(call => call.repoFullName)).toEqual(['acme/one', 'acme/two']);
    expect(disabledStates(renderer)).toEqual([true, true]);

    await settleDelete(0, false);
    expect(disabledStates(renderer)).toEqual([false, true]);

    await settleDelete(1, true);
    expect(disabledStates(renderer)).toEqual([false, false]);
    renderer.unmount();
  });

  it('a failed delete leaves nothing admitted for that repository', async () => {
    const mounted = await renderCard(ORPHANED_REPOSITORIES);
    const renderer = mounted.renderer;

    await confirmClear(renderer, 'acme/one');
    await settleDelete(0, false);

    expect(stores.all.map(store => store.getSnapshot().states.size)).toEqual([0]);
    expect(disabledStates(renderer)).toEqual([false, false]);
    renderer.unmount();
  });

  it('renders nothing when the orphaned repositories are absent or empty', async () => {
    const absent = await renderCard(undefined);
    expect(absent.renderer.toJSON()).toBeNull();
    absent.renderer.unmount();

    const empty = await renderCard([]);
    expect(empty.renderer.toJSON()).toBeNull();
    empty.renderer.unmount();
  });

  it('re-renders only the row whose delete phase changed', async () => {
    const mounted = await renderCard(ORPHANED_REPOSITORIES);
    const renderer = mounted.renderer;
    const labelFor = (repo: string) =>
      i18n.t('securityAgent.orphanedFindings.clearLabel', { repository: repo });
    testState.clearRenders.clear();

    await confirmClear(renderer, 'acme/one');

    expect(disabledStates(renderer)).toEqual([true, false]);
    expect(testState.clearRenders.get(labelFor('acme/one'))).toBe(1);
    expect(testState.clearRenders.get(labelFor('acme/two')) ?? 0).toBe(0);
    renderer.unmount();
  });

  it('keeps compact lists inline and bounds larger lists in a FlashList viewport', async () => {
    const inlineMounted = await renderCard(repositories(8));
    expect(testState.flashRenders).toHaveLength(0);
    expect(inlineMounted.renderer.root.findAllByType('FlashList')).toHaveLength(0);
    inlineMounted.renderer.unmount();

    const large = repositories(20);
    const largeMounted = await renderCard(large);
    const renderer = largeMounted.renderer;

    expect(testState.flashRenders).toHaveLength(1);
    expect(renderer.root.findAllByType('FlashList')).toHaveLength(1);
    const props = testState.flashRenders[0]?.props;
    if (!props) {
      throw new Error('Expected a FlashList render');
    }
    expect(props.nestedScrollEnabled).toBe(true);
    expect(props.style).toMatchObject({ flex: 0 });
    const height = (props.style as { height?: number }).height;
    expect(typeof height).toBe('number');
    expect(height).toBeGreaterThan(0);
    expect(height).toBeLessThan(20 * 52);
    expect(props.maintainVisibleContentPosition).toEqual({ disabled: true });
    expect(props.extraData).toMatchObject({ canManage: true });
    const first = large[0];
    if (!first) {
      throw new Error('Expected a repository fixture');
    }
    expect(props.keyExtractor(first, 0)).toBe('acme/repo-0');
    expect(props.keyExtractor(undefined, 20)).toBe('missing-orphaned-repository:20');
    expect(props.getItemType?.(first, 0)).toBe('orphaned-repository');
    expect(props.renderItem({ item: undefined, index: 20 })).toBeNull();

    await confirmClear(renderer, 'acme/repo-3');
    expect(world.deletes.map(call => call.repoFullName)).toEqual(['acme/repo-3']);
    const updatedProps = testState.flashRenders.at(-1)?.props;
    expect(updatedProps?.extraData).not.toBe(props.extraData);
    expect(updatedProps?.extraData).toMatchObject({ canManage: true });
    renderer.unmount();
  });

  it('skips reconciliation when an unrelated parent re-renders with the same props', async () => {
    const fixture = [{ repoFullName: 'acme/one', findingCount: 3 }];
    const parent: { rerender?: () => void } = {};
    function Parent() {
      const [, setTick] = useState(0);
      parent.rerender = () => {
        setTick(tick => tick + 1);
      };
      return createElement(OrphanedFindingsCard, {
        scope: 'org-1',
        canManage: true,
        orphanedRepositories: fixture,
      });
    }
    const mounted = await renderWithProviders(createElement(Parent));
    expect(testState.shieldRenders).toBeGreaterThan(0);
    const initialShieldRenders = testState.shieldRenders;
    const triggerParent = parent.rerender;
    if (typeof triggerParent !== 'function') {
      throw new TypeError('Expected the parent to expose its re-render trigger');
    }

    await act(async () => {
      triggerParent();
      await Promise.resolve();
    });

    expect(testState.shieldRenders).toBe(initialShieldRenders);
    mounted.renderer.unmount();
  });
});
