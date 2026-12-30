import {
  bitbucketReadiness,
  bitbucketStatus,
  denial,
  findByType,
  membership,
  mountScreen,
  refetchMocks,
  resetHarness,
  router,
  status,
} from './platform-list-screen.test-helpers';
import { act } from '@/test/renderer';
import { beforeEach, describe, expect, it } from 'vitest';
import { i18n } from '@/i18n';

describe('platform-list-screen', () => {
  beforeEach(resetHarness);

  describe('PlatformListScreen organization access', () => {
    it('renders the no-access surface instead of the platform rows when the scope is denied', () => {
      status.error = denial;
      const renderer = mountScreen();
      const denied = findByType(renderer.root, 'ScopeAccessDeniedScreenMock')[0];

      expect(denied?.props.kind).toBe('denied');
      expect(denied?.props.title).toBe('Code Reviewer');
      expect(denied?.props.subtitle).toBe('Drain Labs');
      expect(findByType(renderer.root, 'ConfigureRowMock')).toHaveLength(0);

      act(() => {
        renderer.unmount();
      });
    });

    it('falls back to the generic organization subtitle when the membership list no longer names it', () => {
      status.error = denial;
      membership.organizations = [];
      const renderer = mountScreen();
      const denied = findByType(renderer.root, 'ScopeAccessDeniedScreenMock')[0];

      expect(denied?.props.subtitle).toBe('Organization');

      act(() => {
        renderer.unmount();
      });
    });

    it('re-reads the membership and every platform status on Retry', () => {
      status.error = { data: { code: 'NOT_FOUND', httpStatus: 404 } };
      const renderer = mountScreen();
      const denied = findByType(renderer.root, 'ScopeAccessDeniedScreenMock')[0];
      if (!denied) {
        throw new Error('the no-access surface did not render');
      }
      expect(denied.props.kind).toBe('not-found');

      act(() => {
        (denied.props.onRetry as () => void)();
      });

      expect(refetchMocks.list).toHaveBeenCalledTimes(1);
      expect(refetchMocks.github).toHaveBeenCalledTimes(1);
      expect(refetchMocks.gitlab).toHaveBeenCalledTimes(1);
      expect(refetchMocks.bitbucket).toHaveBeenCalledTimes(1);

      act(() => {
        renderer.unmount();
      });
    });

    it('keeps the platform rows when access resolves', () => {
      const renderer = mountScreen();

      expect(findByType(renderer.root, 'ScopeAccessDeniedScreenMock')).toHaveLength(0);
      expect(findByType(renderer.root, 'ConfigureRowMock').length).toBeGreaterThan(0);
      // The granted header is the product over the scope, like the denied one.
      const header = findByType(renderer.root, 'ScreenHeaderMock')[0];
      expect(header?.props.title).toBe('Code Reviewer');
      expect(header?.props.subtitle).toBe('Drain Labs');

      act(() => {
        renderer.unmount();
      });
    });

    const statusCases: (readonly [
      string,
      { data?: { connected: boolean }; error?: unknown },
      string,
    ])[] = [
      [
        'a paused query with no cached data',
        { data: undefined, error: undefined },
        'codeReviewer.platformList.checking',
      ],
      [
        'a background refetch failure with cached data',
        { data: { connected: true }, error: { data: { code: 'INTERNAL_SERVER_ERROR' } } },
        'common.connected',
      ],
      [
        'an initial-load error with no cached data',
        { data: undefined, error: { data: { code: 'INTERNAL_SERVER_ERROR' } } },
        'codeReviewer.platformList.statusUnavailable',
      ],
    ];
    it.each(statusCases)('shows the expected subtitle for %s', (_label, override, key) => {
      status.data = override.data;
      status.error = override.error;
      status.isFetching = false;

      const renderer = mountScreen();
      const github = findByType(renderer.root, 'ConfigureRowMock').find(
        candidate => candidate.props.title === 'GitHub'
      );

      expect(github?.props.subtitle).toBe(i18n.t(key));

      act(() => {
        renderer.unmount();
      });
    });

    it('hides org-only Bitbucket from the personal platform list', () => {
      const renderer = mountScreen('personal');
      const titles = findByType(renderer.root, 'ConfigureRowMock').map(row => row.props.title);

      expect(titles).toContain('GitHub');
      expect(titles).toContain('GitLab');
      expect(titles).not.toContain('Bitbucket');

      act(() => {
        renderer.unmount();
      });
    });
  });

  // The header paints Back from its own fallback rather than waiting for the
  // navigation container: a restored screen renders before its stack settles, so
  // a list opened without a settled parent still needs a way out.
  describe('PlatformListScreen back control', () => {
    it('offers Back from the Home tab when the list has no history behind it', () => {
      const renderer = mountScreen();
      const header = findByType(renderer.root, 'ScreenHeaderMock')[0];

      expect(header?.props.backFallback).toBe('/(app)/(tabs)/(0_home)');

      act(() => {
        renderer.unmount();
      });
    });
  });

  describe('PlatformListScreen double tap', () => {
    it('opens the platform overview once when its row is double tapped', () => {
      const renderer = mountScreen();
      const row = findByType(renderer.root, 'ConfigureRowMock').find(
        candidate => candidate.props.title === 'GitHub'
      );
      if (!row) {
        throw new Error('the GitHub row did not render');
      }

      act(() => {
        (row.props.onPress as () => void)();
        (row.props.onPress as () => void)();
      });

      expect(router.push).toHaveBeenCalledTimes(1);
      expect(router.push).toHaveBeenCalledWith('/(app)/code-reviewer/org-lost/github');

      act(() => {
        renderer.unmount();
      });
    });

    it('opens the review list once when its row is double tapped', () => {
      const renderer = mountScreen();
      const row = findByType(renderer.root, 'ConfigureRowMock').find(
        candidate => candidate.props.title === 'Recent reviews'
      );
      if (!row) {
        throw new Error('the reviews row did not render');
      }

      act(() => {
        (row.props.onPress as () => void)();
        (row.props.onPress as () => void)();
      });

      expect(router.push).toHaveBeenCalledTimes(1);
      expect(router.push).toHaveBeenCalledWith('/(app)/code-reviewer/org-lost/reviews');

      act(() => {
        renderer.unmount();
      });
    });
  });
});

describe('platform-list-screen.bitbucket-row', () => {
  beforeEach(resetHarness);

  // The Bitbucket row reads both the readiness and the integration status: the
  // readiness alone reports an OAuth connection as "Not connected".
  describe('PlatformListScreen Bitbucket row', () => {
    function bitbucketRow() {
      const renderer = mountScreen();
      const row = findByType(renderer.root, 'ConfigureRowMock').find(
        candidate => candidate.props.title === 'Bitbucket'
      );
      if (!row) {
        throw new Error('the Bitbucket row did not render');
      }
      return {
        subtitle: row.props.subtitle,
        unmount: () => {
          act(() => {
            renderer.unmount();
          });
        },
      };
    }

    it('reads a status failure as unavailable, not as not connected', () => {
      bitbucketStatus.data = undefined;
      bitbucketStatus.isPending = true;
      bitbucketStatus.isError = true;
      bitbucketStatus.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };

      const row = bitbucketRow();

      expect(row.subtitle).toBe(i18n.t('codeReviewer.platformList.statusUnavailable'));
      row.unmount();
    });

    it('re-reads the integration status together with the other reads on Retry', () => {
      // A denial on the status read denies the scope like the other reads' do.
      bitbucketStatus.isError = true;
      bitbucketStatus.error = denial;

      const renderer = mountScreen();
      const denied = findByType(renderer.root, 'ScopeAccessDeniedScreenMock')[0];
      if (!denied) {
        throw new Error('the no-access surface did not render');
      }
      bitbucketStatus.isError = false;
      bitbucketStatus.error = undefined;

      act(() => {
        (denied.props.onRetry as () => void)();
      });

      expect(refetchMocks.bitbucket).toHaveBeenCalledTimes(1);
      expect(refetchMocks.bitbucketStatus).toHaveBeenCalledTimes(1);

      act(() => {
        renderer.unmount();
      });
    });

    it('reports the row per connection state', () => {
      const cases: {
        tokenConnected: boolean;
        integrationStatus: Record<string, unknown> | undefined;
        subtitle: string;
      }[] = [
        {
          // The token integration answers from the readiness read alone.
          tokenConnected: true,
          integrationStatus: undefined,
          subtitle: i18n.t('common.connected'),
        },
        {
          tokenConnected: false,
          integrationStatus: {
            method: 'oauth',
            status: 'connected',
            workspace: { uuid: 'ws-uuid', slug: 'acme', displayName: 'Acme' },
          },
          subtitle: i18n.t('common.connected'),
        },
        {
          tokenConnected: false,
          integrationStatus: {
            method: 'oauth',
            status: 'workspace_selection_required',
            workspace: null,
          },
          subtitle: i18n.t('codeReviewer.platformList.needsAttention'),
        },
        {
          tokenConnected: false,
          integrationStatus: {
            method: 'oauth',
            status: 'reconnect_required',
            workspace: null,
          },
          subtitle: i18n.t('codeReviewer.platformList.needsAttention'),
        },
        {
          tokenConnected: false,
          integrationStatus: {
            method: 'workspace_access_token',
            status: 'not_connected',
          },
          subtitle: i18n.t('common.notConnected'),
        },
      ];
      for (const { tokenConnected, integrationStatus, subtitle } of cases) {
        // Each case sets both reads' answers; errors stay reset.
        status.error = undefined;
        bitbucketReadiness.connected = tokenConnected;
        bitbucketStatus.data = integrationStatus;

        const row = bitbucketRow();

        expect(row.subtitle).toBe(subtitle);
        row.unmount();
      }
    });
  });
});
