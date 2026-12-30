/* eslint-disable max-lines -- one mounted suite pins the workspace picker, waiting/no-workspace/read-only notices, reconnect confirmation, error copy and the shared sheet together over one mock harness */
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import {
  type BitbucketOAuthAttentionStatus,
  BitbucketOAuthManagement,
  BitbucketOAuthSheet,
} from './bitbucket-oauth-management';

type ConfirmRequest = {
  title: string;
  message: string;
  confirmLabel: string;
  onConfirm: () => void;
};

const confirmMock = vi.hoisted(() => ({ requests: [] as ConfirmRequest[] }));
const selectMock = vi.hoisted(() => ({
  mutateAsync: vi.fn<(vars: { workspaceUuid: string; workspaceSlug: string }) => Promise<unknown>>(
    () => Promise.resolve({})
  ),
}));
const disconnectMock = vi.hoisted(() => ({
  mutateAsync: vi.fn<(vars: { integrationId: string }) => Promise<unknown>>(() =>
    Promise.resolve({})
  ),
}));
const hookState = vi.hoisted(() => ({ selectPending: false, disconnectPending: false }));

vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  ScrollView: 'ScrollView',
  View: 'View',
  useWindowDimensions: () => ({ width: 400, height: 800 }),
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/button', async () => {
  const { createElement: h } = await import('react');
  return { Button: (props: { children?: unknown }) => h('Button', props) };
});
vi.mock('@/components/ui/choice-row', async () => {
  const { createElement: h } = await import('react');
  return { ChoiceRow: (props: Record<string, unknown>) => h('ChoiceRow', props) };
});
vi.mock('@/components/ui/dialog', async () => {
  const { createElement: h } = await import('react');
  return {
    useConfirmDialog: () => ({
      confirm: (request: ConfirmRequest) => {
        confirmMock.requests.push(request);
      },
      dialog: h('ConfirmDialog'),
    }),
  };
});
vi.mock('@/components/ui/radio-group', async () => {
  const { createElement: h } = await import('react');
  return { RadioGroup: (props: Record<string, unknown>) => h('RadioGroup', props) };
});
vi.mock('@/components/ui/row-group', async () => {
  const { createElement: h } = await import('react');
  return { RowGroup: (props: Record<string, unknown>) => h('RowGroup', props) };
});
vi.mock('@/components/ui/sheet', async () => {
  const { createElement: h } = await import('react');
  return { Sheet: (props: Record<string, unknown>) => h('Sheet', props) };
});
vi.mock('@/components/sheet-header', async () => {
  const { createElement: h } = await import('react');
  return { SheetHeader: (props: Record<string, unknown>) => h('SheetHeader', props) };
});
vi.mock('@/components/ui/text', async () => {
  const { createElement: h } = await import('react');
  return { Text: (props: { children?: unknown }) => h('Text', props) };
});
vi.mock('@/lib/hooks/use-bitbucket', () => ({
  useSelectBitbucketWorkspace: () => ({
    mutateAsync: selectMock.mutateAsync,
    isPending: hookState.selectPending,
  }),
  useDisconnectBitbucket: () => ({
    mutateAsync: disconnectMock.mutateAsync,
    isPending: hookState.disconnectPending,
  }),
}));

const WORKSPACES = [
  { uuid: 'ws-uuid-1', slug: 'acme', name: 'Acme' },
  { uuid: 'ws-uuid-2', slug: 'beta', name: 'Beta' },
] as const;

function selectionStatus(over: Record<string, unknown> = {}): BitbucketOAuthAttentionStatus {
  return {
    method: 'oauth',
    status: 'workspace_selection_required',
    integrationId: 'oauth-1',
    integrationStatus: 'pending',
    recoveryAction: null,
    workspace: null,
    authorizingNickname: 'authorizer',
    availableWorkspaces: WORKSPACES,
    canSelectWorkspace: true,
    canManage: true,
    invalidatedAt: null,
    invalidationReason: null,
    expiresAt: null,
    lastValidatedAt: null,
    repositoryCache: { status: 'uninitialized', repositories: [], syncedAt: null },
    ...over,
  } as unknown as BitbucketOAuthAttentionStatus;
}

function reconnectStatus(over: Record<string, unknown> = {}): BitbucketOAuthAttentionStatus {
  return {
    method: 'oauth',
    status: 'reconnect_required',
    integrationId: 'oauth-1',
    integrationStatus: 'pending',
    recoveryAction: 'disconnect_and_connect',
    workspace: null,
    authorizingNickname: 'authorizer',
    canManage: true,
    invalidatedAt: null,
    invalidationReason: null,
    expiresAt: null,
    lastValidatedAt: null,
    repositoryCache: { status: 'uninitialized', repositories: [], syncedAt: null },
    ...over,
  } as unknown as BitbucketOAuthAttentionStatus;
}

const mounted: (() => void)[] = [];

async function mountManagement(
  status: BitbucketOAuthAttentionStatus
): Promise<ReactTestRenderer['root']> {
  const view = await renderWithProviders(
    createElement(BitbucketOAuthManagement, { scope: 'org-1', status })
  );
  mounted.push(view.unmount);
  return view.renderer.root;
}

async function mountSheet(
  status: BitbucketOAuthAttentionStatus
): Promise<ReactTestRenderer['root']> {
  const view = await renderWithProviders(
    createElement(BitbucketOAuthSheet, {
      visible: true,
      onClose: vi.fn<() => void>(),
      scope: 'org-1',
      status,
    })
  );
  mounted.push(view.unmount);
  return view.renderer.root;
}

function texts(root: ReactTestRenderer['root']): string[] {
  return root
    .findAllByType('Text')
    .map(node => {
      const children = node.props.children;
      if (typeof children === 'string') {
        return children;
      }
      if (Array.isArray(children)) {
        return children.join('');
      }
      return '';
    })
    .filter(text => text.length > 0);
}

function buttonWithLabel(root: ReactTestRenderer['root'], label: string) {
  return root
    .findAllByType('Button')
    .find(button => button.findAllByType('Text').some(text => text.props.children === label));
}

beforeEach(() => {
  confirmMock.requests.length = 0;
  selectMock.mutateAsync.mockReset();
  selectMock.mutateAsync.mockResolvedValue({});
  disconnectMock.mutateAsync.mockReset();
  disconnectMock.mutateAsync.mockResolvedValue({});
  hookState.selectPending = false;
  hookState.disconnectPending = false;
});

afterEach(() => {
  for (const unmount of mounted.splice(0)) {
    unmount();
  }
});

describe('BitbucketOAuthManagement workspace selection', () => {
  it('selects the workspace the person picks and submits both identifiers', async () => {
    const root = await mountManagement(selectionStatus());

    const group = root.findByType('RadioGroup');
    expect(group.props.label).toBe(i18n.t('codeReviewer.bitbucketOAuth.workspaceGroupLabel'));
    const rows = root.findAllByType('ChoiceRow');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.props.selected).toBe(true);
    expect(rows[1]?.props.selected).toBe(false);

    const secondRow = rows[1];
    if (!secondRow) {
      throw new Error('expected a second workspace row');
    }
    await act(async () => {
      (secondRow.props.onPress as () => void)();
      await Promise.resolve();
    });
    const updatedRows = root.findAllByType('ChoiceRow');
    expect(updatedRows[0]?.props.selected).toBe(false);
    expect(updatedRows[1]?.props.selected).toBe(true);

    const submit = buttonWithLabel(root, i18n.t('codeReviewer.bitbucketOAuth.selectWorkspace'));
    expect(submit).toBeDefined();
    if (!submit) {
      throw new Error('expected the workspace selection button');
    }
    await act(async () => {
      (submit.props.onPress as () => void)();
      await Promise.resolve();
    });

    expect(selectMock.mutateAsync).toHaveBeenCalledExactlyOnceWith({
      workspaceUuid: 'ws-uuid-2',
      workspaceSlug: 'beta',
    });
  });

  it('shows the waiting notice with no picker or submit when another user must choose', async () => {
    const root = await mountManagement(
      selectionStatus({ canSelectWorkspace: false, availableWorkspaces: WORKSPACES })
    );

    expect(texts(root)).toContain(i18n.t('codeReviewer.bitbucketOAuth.waitingOtherUserTitle'));
    expect(texts(root)).toContain(
      i18n.t('codeReviewer.bitbucketOAuth.waitingOtherUserDescription')
    );
    expect(root.findAllByType('RadioGroup')).toHaveLength(0);
    expect(root.findAllByType('ChoiceRow')).toHaveLength(0);
    expect(
      buttonWithLabel(root, i18n.t('codeReviewer.bitbucketOAuth.selectWorkspace'))
    ).toBeUndefined();
    expect(buttonWithLabel(root, i18n.t('integrations.disconnect'))).toBeDefined();
  });

  it('asks for disconnect and reconnect when no workspaces are available', async () => {
    const root = await mountManagement(selectionStatus({ availableWorkspaces: [] }));

    expect(texts(root)).toContain(i18n.t('codeReviewer.bitbucketOAuth.noWorkspacesTitle'));
    expect(texts(root)).toContain(i18n.t('codeReviewer.bitbucketOAuth.noWorkspacesDescription'));
    expect(root.findAllByType('ChoiceRow')).toHaveLength(0);
    expect(
      buttonWithLabel(root, i18n.t('codeReviewer.bitbucketOAuth.selectWorkspace'))
    ).toBeUndefined();
    expect(buttonWithLabel(root, i18n.t('integrations.disconnect'))).toBeDefined();
  });

  it('keeps managers off the picker and submit while the selection request runs', async () => {
    hookState.selectPending = true;
    const root = await mountManagement(selectionStatus());

    expect(root.findAllByType('ChoiceRow').every(row => row.props.disabled === true)).toBe(true);
    const submit = buttonWithLabel(root, i18n.t('codeReviewer.bitbucketOAuth.selectWorkspace'));
    expect(submit?.props.disabled).toBe(true);
  });

  it('keeps the picker and submit disabled while a disconnect is in flight', async () => {
    hookState.disconnectPending = true;
    const root = await mountManagement(selectionStatus());

    expect(root.findAllByType('ChoiceRow').every(row => row.props.disabled === true)).toBe(true);
    const submit = buttonWithLabel(root, i18n.t('codeReviewer.bitbucketOAuth.selectWorkspace'));
    expect(submit?.props.disabled).toBe(true);
    if (!submit) {
      throw new Error('expected the workspace selection button');
    }
    await act(async () => {
      (submit.props.onPress as () => void)();
      await Promise.resolve();
    });
    expect(selectMock.mutateAsync).not.toHaveBeenCalled();
  });
});

describe('BitbucketOAuthManagement reconnect and permissions', () => {
  it('offers reconnect guidance and confirms before disconnecting', async () => {
    const root = await mountManagement(reconnectStatus());

    expect(texts(root)).toContain(i18n.t('codeReviewer.bitbucketOAuth.attentionTitle'));
    expect(texts(root)).toContain(i18n.t('codeReviewer.bitbucketOAuth.reconnectDescription'));

    const disconnectButton = buttonWithLabel(root, i18n.t('integrations.disconnect'));
    expect(disconnectButton).toBeDefined();
    if (!disconnectButton) {
      throw new Error('expected the disconnect button');
    }
    await act(async () => {
      (disconnectButton.props.onPress as () => void)();
      await Promise.resolve();
    });

    expect(disconnectMock.mutateAsync).not.toHaveBeenCalled();
    expect(confirmMock.requests).toHaveLength(1);
    const request = confirmMock.requests[0];
    expect(request?.title).toBe(i18n.t('codeReviewer.bitbucketOAuth.disconnectTitle'));
    expect(request?.message).toBe(i18n.t('codeReviewer.bitbucketOAuth.disconnectMessage'));
    expect(request?.confirmLabel).toBe(i18n.t('integrations.disconnect'));

    await act(async () => {
      request?.onConfirm();
      await Promise.resolve();
    });
    expect(disconnectMock.mutateAsync).toHaveBeenCalledExactlyOnceWith({
      integrationId: 'oauth-1',
    });
  });

  it('shows a read-only notice and no controls to a non-manager', async () => {
    const root = await mountManagement(
      selectionStatus({ canManage: false, canSelectWorkspace: false })
    );

    expect(texts(root)).toContain(i18n.t('codeReviewer.bitbucketOAuth.readOnlyTitle'));
    expect(texts(root)).toContain(i18n.t('codeReviewer.bitbucketOAuth.readOnlyWorkspaceSelection'));
    expect(root.findAllByType('RadioGroup')).toHaveLength(0);
    expect(
      buttonWithLabel(root, i18n.t('codeReviewer.bitbucketOAuth.selectWorkspace'))
    ).toBeUndefined();
    expect(buttonWithLabel(root, i18n.t('integrations.disconnect'))).toBeUndefined();
  });

  it('shows the reconnect read-only notice to a non-manager', async () => {
    const root = await mountManagement(reconnectStatus({ canManage: false }));

    expect(texts(root)).toContain(i18n.t('codeReviewer.bitbucketOAuth.readOnlyReconnect'));
    expect(buttonWithLabel(root, i18n.t('integrations.disconnect'))).toBeUndefined();
  });

  it('does not offer disconnect without an integration id', async () => {
    const root = await mountManagement(selectionStatus({ integrationId: null }));

    expect(buttonWithLabel(root, i18n.t('integrations.disconnect'))).toBeUndefined();
  });

  it('shows an authored refusal sentence from the server inline', async () => {
    const refusal = Object.assign(new Error('Select an available workspace'), {
      name: 'TRPCClientError',
      data: { code: 'BAD_REQUEST', zodError: null },
    });
    selectMock.mutateAsync.mockRejectedValueOnce(refusal);
    const root = await mountManagement(selectionStatus());

    const submit = buttonWithLabel(root, i18n.t('codeReviewer.bitbucketOAuth.selectWorkspace'));
    if (!submit) {
      throw new Error('expected the workspace selection button');
    }
    await act(async () => {
      (submit.props.onPress as () => void)();
      await Promise.resolve();
    });

    expect(root.findByType('AccessibleStatus').props.message).toBe('Select an available workspace');
  });

  it('falls back to localized copy for a raw transport message', async () => {
    selectMock.mutateAsync.mockRejectedValueOnce(new Error('Select failed'));
    const root = await mountManagement(selectionStatus());

    const submit = buttonWithLabel(root, i18n.t('codeReviewer.bitbucketOAuth.selectWorkspace'));
    if (!submit) {
      throw new Error('expected the workspace selection button');
    }
    await act(async () => {
      (submit.props.onPress as () => void)();
      await Promise.resolve();
    });

    expect(root.findByType('AccessibleStatus').props.message).toBe(
      i18n.t('codeReviewer.bitbucketOAuth.selectFailed')
    );
  });

  it('reports a failed disconnect with the fallback copy', async () => {
    disconnectMock.mutateAsync.mockRejectedValueOnce(new Error('disconnect failed'));
    const root = await mountManagement(reconnectStatus());

    const disconnectButton = buttonWithLabel(root, i18n.t('integrations.disconnect'));
    if (!disconnectButton) {
      throw new Error('expected the disconnect button');
    }
    await act(async () => {
      (disconnectButton.props.onPress as () => void)();
      await Promise.resolve();
    });
    await act(async () => {
      confirmMock.requests[0]?.onConfirm();
      await Promise.resolve();
    });

    expect(root.findByType('AccessibleStatus').props.message).toBe(
      i18n.t('codeReviewer.bitbucketOAuth.disconnectFailed')
    );
  });

  it('retires a failure when the connection status changes', async () => {
    const view = await renderWithProviders(
      createElement(BitbucketOAuthManagement, {
        scope: 'org-1',
        status: selectionStatus(),
      })
    );
    mounted.push(view.unmount);
    const root = view.renderer.root;

    const refusal = Object.assign(new Error('Select an available workspace'), {
      name: 'TRPCClientError',
      data: { code: 'BAD_REQUEST', zodError: null },
    });
    selectMock.mutateAsync.mockRejectedValueOnce(refusal);
    const submit = buttonWithLabel(root, i18n.t('codeReviewer.bitbucketOAuth.selectWorkspace'));
    if (!submit) {
      throw new Error('expected the workspace selection button');
    }
    await act(async () => {
      (submit.props.onPress as () => void)();
      await Promise.resolve();
    });
    expect(root.findByType('AccessibleStatus').props.message).toBe('Select an available workspace');

    await act(async () => {
      view.renderer.update(
        createElement(BitbucketOAuthManagement, {
          scope: 'org-1',
          status: reconnectStatus(),
        })
      );
      await Promise.resolve();
    });
    // The connection state remounts the management surface, so read the root
    // from the mounted view again rather than the previous surface's root.
    expect(view.renderer.root.findByType('AccessibleStatus').props.message).toBeNull();
  });
});

describe('BitbucketOAuthSheet', () => {
  it('presents the management surface in the shared sheet', async () => {
    const root = await mountSheet(reconnectStatus());

    const sheet = root.findByType('Sheet');
    expect(sheet.props.visible).toBe(true);
    expect(sheet.props.dismissGestures).toBe(false);
    expect(root.findByType('SheetHeader').props.title).toBe(
      i18n.t('codeReviewer.bitbucketOAuth.title')
    );
    expect(texts(root)).toContain(i18n.t('codeReviewer.bitbucketOAuth.attentionTitle'));
  });
});
