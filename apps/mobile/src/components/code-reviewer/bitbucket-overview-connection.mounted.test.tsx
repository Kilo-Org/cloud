// An organization connected through Bitbucket OAuth gets one read-only card on
// the reviewer overview: the web page ran the consent, so this surface offers
// no connect action and no editable rows. The shared mounted harness lives in
// bitbucket-overview.test-helpers.ts. The token-connection surface lives in
// bitbucket-overview.mounted.test.tsx.

import { act, type TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { i18n } from '@/i18n';
import {
  config,
  makeConfig,
  queryError,
  readiness,
  renderScreen,
  resetHarness,
  status,
  unmountMountedRenderers,
} from './bitbucket-overview.test-helpers';

beforeEach(resetHarness);

afterEach(() => {
  unmountMountedRenderers();
});

/** The OAuth connected shape; a case changes the fields its state differs in. */
function oauthStatus(over: Record<string, unknown> = {}) {
  return {
    method: 'oauth',
    status: 'connected',
    integrationId: 'oauth-1',
    integrationStatus: 'active',
    recoveryAction: null,
    workspace: { uuid: 'ws-uuid', slug: 'acme', displayName: 'Acme Ltd' },
    authorizingNickname: 'acme-authorizer',
    invalidatedAt: null,
    invalidationReason: null,
    expiresAt: null,
    lastValidatedAt: null,
    repositoryCache: { status: 'available', repositories: [], syncedAt: null },
    canManage: true,
    ...over,
  };
}

function texts(renderer: TestRenderer.ReactTestRenderer): string[] {
  return renderer.root
    .findAllByType('Text')
    .map(node => node.props.children)
    .filter((child): child is string => typeof child === 'string');
}

describe('BitbucketOverview OAuth connection', () => {
  it('renders the managed-on-web card without a Connect action or rows', async () => {
    // The readiness read reports the OAuth organization as not connected; the
    // status read is what names the connection.
    readiness.connected = false;
    readiness.integrationId = null;
    status.data = oauthStatus();

    const renderer = await renderScreen();

    // The card states the connection itself at row-title size — the workspace
    // the authorization granted — over the muted line that says where it is
    // managed. The header already names the platform and the organization, so
    // neither line repeats them and no organization is interpolated.
    const expected = i18n.t('codeReviewer.bitbucketConnect.managedOnWebShort');
    expect(texts(renderer)).toContain(expected);
    expect(texts(renderer)).toContain('Acme Ltd');
    const statusLine = renderer.root
      .findAllByType('Text')
      .find(node => node.props.children === 'Acme Ltd');
    expect(statusLine?.props.className).toBe('text-sm font-medium');
    const footnote = renderer.root
      .findAllByType('Text')
      .find(node => node.props.children === expected);
    // The footnote is the muted body variant, not a hand-sized caption.
    expect(footnote?.props.variant).toBe('muted');
    expect(footnote?.props.className).toBeUndefined();
    expect(texts(renderer)).not.toContain(
      i18n.t('codeReviewer.bitbucketConnect.managedOnWeb', { organization: 'Acme Robotics' })
    );
    expect(texts(renderer).some(text => text.includes('{{'))).toBe(false);
    expect(renderer.root.findAllByType('Switch')).toHaveLength(0);
    expect(renderer.root.findAllByType('ConfigureRow')).toHaveLength(0);
    expect(renderer.root.findAllByType('Button')).toHaveLength(0);
  });

  it('names the connection "Connected" when the authorization named no workspace', async () => {
    readiness.connected = false;
    readiness.integrationId = null;
    status.data = oauthStatus({ workspace: null });

    const renderer = await renderScreen();

    expect(texts(renderer)).toContain(i18n.t('common.connected'));
    expect(texts(renderer)).toContain(i18n.t('codeReviewer.bitbucketConnect.managedOnWebShort'));
  });

  it('opens the native OAuth attention sheet instead of a managed-on-web note', async () => {
    readiness.connected = false;
    readiness.integrationId = null;
    status.data = oauthStatus({
      status: 'workspace_selection_required',
      workspace: null,
      availableWorkspaces: [],
      canSelectWorkspace: true,
    });

    const renderer = await renderScreen();

    expect(texts(renderer)).toContain(i18n.t('codeReviewer.platformList.needsAttention'));
    expect(texts(renderer)).toContain(
      i18n.t('codeReviewer.bitbucketOAuth.attentionOverviewDescription')
    );
    expect(texts(renderer)).not.toContain(
      i18n.t('codeReviewer.bitbucketConnect.managedOnWebShort')
    );
    expect(texts(renderer).some(text => text.includes('{{'))).toBe(false);
    expect(renderer.root.findAllByType('ConfigureRow')).toHaveLength(0);

    const [button] = renderer.root.findAllByType('Button');
    expect(button).toBeDefined();
    expect(renderer.root.findByType('BitbucketOAuthSheet').props.visible).toBe(false);
    expect(renderer.root.findByType('BitbucketOAuthSheet').props.status).toEqual(
      expect.objectContaining({ status: 'workspace_selection_required' })
    );

    await act(async () => {
      if (!button) {
        throw new Error('expected the workspace selection button');
      }
      (button.props.onPress as () => void)();
      await Promise.resolve();
    });

    expect(renderer.root.findByType('BitbucketOAuthSheet').props.visible).toBe(true);

    readiness.connected = false;
    readiness.integrationId = null;
    status.data = oauthStatus({ status: 'reconnect_required', workspace: null });

    const secondRenderer = await renderScreen();

    expect(texts(secondRenderer)).toContain(i18n.t('codeReviewer.platformList.needsAttention'));
    expect(texts(secondRenderer)).toContain(
      i18n.t('codeReviewer.bitbucketOAuth.attentionOverviewDescription')
    );
    expect(secondRenderer.root.findAllByType('ConfigureRow')).toHaveLength(0);
    expect(secondRenderer.root.findByType('BitbucketOAuthSheet').props.status).toEqual(
      expect.objectContaining({ status: 'reconnect_required' })
    );
  });

  it('still paints the editable surface for a token connection', async () => {
    config.data = makeConfig();

    const renderer = await renderScreen();

    expect(renderer.root.findAllByType('Switch')).toHaveLength(1);
  });

  it('paints the QueryError when the readiness read failed with no data', async () => {
    readiness.connected = false;
    status.data = undefined;
    status.isPending = true;
    status.isError = true;
    status.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };

    await renderScreen();

    expect(queryError.variants).toEqual(['server']);
    expect(queryError.retries).toHaveLength(1);
  });
});
