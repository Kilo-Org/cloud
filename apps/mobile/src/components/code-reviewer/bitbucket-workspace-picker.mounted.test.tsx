import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { BitbucketWorkspacePicker } from './bitbucket-workspace-picker';

const hook = vi.hoisted(() => ({
  mutateAsync:
    vi.fn<(vars: { workspaceUuid: string; workspaceSlug: string }) => Promise<unknown>>(),
  scopes: [] as string[],
}));

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/choice-row', () => ({ ChoiceRow: 'ChoiceRow' }));
vi.mock('@/components/ui/icons', () => ({ AlertCircle: 'AlertCircle', Users: 'Users' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-bitbucket', () => ({
  useSelectBitbucketWorkspace: (scope: string) => {
    hook.scopes.push(scope);
    return { mutateAsync: hook.mutateAsync };
  },
}));

type PickerStatus = Parameters<typeof BitbucketWorkspacePicker>[0]['status'];

const WORKSPACES = [
  { uuid: 'workspace-1', slug: 'acme-platform', name: 'Acme Platform' },
  { uuid: 'workspace-2', slug: 'acme-labs', name: 'Acme Labs' },
];

function status(overrides: Partial<PickerStatus> = {}): PickerStatus {
  return {
    canSelectWorkspace: true,
    availableWorkspaces: [...WORKSPACES],
    ...overrides,
  };
}

async function mount(value: PickerStatus): Promise<{
  root: ReactTestRenderer['root'];
  unmount: () => void;
}> {
  const { renderer, unmount } = await renderWithProviders(
    createElement(BitbucketWorkspacePicker, {
      scope: 'org-1',
      organizationName: 'Acme',
      status: value,
    })
  );
  return { root: renderer.root, unmount };
}

function nodes(root: ReactTestRenderer['root'], type: string) {
  return root.findAll(node => Object.is(node.type, type));
}

function nodeAt(root: ReactTestRenderer['root'], type: string, index = 0) {
  const node = nodes(root, type)[index];
  if (node === undefined) {
    throw new Error(`Expected ${type} at index ${index}`);
  }
  return node;
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  hook.mutateAsync.mockReset();
  hook.mutateAsync.mockResolvedValue({ success: true });
  hook.scopes.length = 0;
});

describe('BitbucketWorkspacePicker', () => {
  it('selects a workspace row and submits its UUID and slug', async () => {
    const { root, unmount } = await mount(status());

    expect(nodes(root, 'Card')).toHaveLength(1);
    expect(nodes(root, 'RowGroup')).toHaveLength(1);
    expect(nodes(root, 'ChoiceRow')).toHaveLength(2);
    expect(nodeAt(root, 'ChoiceRow', 0).props.selected).toBe(true);
    expect(nodeAt(root, 'ChoiceRow', 0).props.label).toBe('Acme Platform');
    expect(nodeAt(root, 'ChoiceRow', 0).props.description).toBe('acme-platform');

    await act(() => {
      (nodeAt(root, 'ChoiceRow', 1).props.onPress as () => void)();
    });
    expect(nodeAt(root, 'ChoiceRow', 1).props.selected).toBe(true);
    expect(hook.scopes[0]).toBe('org-1');

    await act(async () => {
      (nodeAt(root, 'Button').props.onPress as () => void)();
      await Promise.resolve();
    });
    await flush();

    expect(hook.mutateAsync).toHaveBeenCalledExactlyOnceWith({
      workspaceUuid: 'workspace-2',
      workspaceSlug: 'acme-labs',
    });
    unmount();
  });

  it('keeps the rows and action busy while a selection is pending', async () => {
    const deferred = Promise.withResolvers<unknown>();
    hook.mutateAsync.mockReturnValue(deferred.promise);
    const { root, unmount } = await mount(status());

    await act(async () => {
      (nodeAt(root, 'Button').props.onPress as () => void)();
      await Promise.resolve();
    });

    expect(nodeAt(root, 'Button').props.loading).toBe(true);
    expect(nodeAt(root, 'Button').props.disabled).toBe(true);
    expect(nodes(root, 'ChoiceRow').every(row => row.props.disabled === true)).toBe(true);

    await act(async () => {
      deferred.resolve({ success: true });
      await Promise.resolve();
    });
    await flush();

    expect(nodeAt(root, 'Button').props.loading).toBe(false);
    expect(nodeAt(root, 'Button').props.disabled).toBe(false);
    unmount();
  });

  it('waits on the authorizer when this reader cannot select a workspace', async () => {
    const { root, unmount } = await mount(
      status({ canSelectWorkspace: false, availableWorkspaces: [] })
    );

    const empty = nodeAt(root, 'EmptyState');
    expect(empty.props.title).toBe(i18n.t('codeReviewer.bitbucketWorkspacePicker.waitingTitle'));
    expect(empty.props.description).toBe(
      i18n.t('codeReviewer.bitbucketWorkspacePicker.waitingDescription')
    );
    expect(nodes(root, 'ChoiceRow')).toHaveLength(0);
    expect(nodes(root, 'Button')).toHaveLength(0);
    unmount();
  });

  it('shows the empty state when no workspace is available', async () => {
    const { root, unmount } = await mount(status({ availableWorkspaces: [] }));

    const empty = nodeAt(root, 'EmptyState');
    expect(empty.props.title).toBe(i18n.t('codeReviewer.bitbucketWorkspacePicker.emptyTitle'));
    expect(empty.props.description).toBe(
      i18n.t('codeReviewer.bitbucketWorkspacePicker.emptyDescription')
    );
    expect(nodes(root, 'ChoiceRow')).toHaveLength(0);
    expect(nodes(root, 'Button')).toHaveLength(0);
    unmount();
  });

  it('shows the mutation failure inline and lets the reader try again', async () => {
    hook.mutateAsync.mockRejectedValue(new Error('refused'));
    const { root, unmount } = await mount(status());

    await act(async () => {
      (nodeAt(root, 'Button').props.onPress as () => void)();
      await Promise.resolve();
    });
    await flush();

    expect(nodeAt(root, 'AccessibleStatus').props.message).toBe(
      i18n.t('codeReviewer.bitbucketWorkspacePicker.selectFailed')
    );
    expect(nodeAt(root, 'Button').props.loading).toBe(false);
    expect(nodes(root, 'ChoiceRow').every(row => row.props.disabled === false)).toBe(true);
    unmount();
  });
});
