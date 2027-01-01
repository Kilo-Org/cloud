/* eslint-disable max-lines -- The gate renders the connect, wrong-instance and org-only states, each with its own copy, for two providers with different browser hand-offs. */
import { useQuery } from '@tanstack/react-query';
import { useSegments } from 'expo-router';
import { GitMerge, PlugZap, RefreshCcw, ShieldAlert } from '@/components/ui/icons';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { EmptyState, StateAction } from '@/components/empty-state';

import { PrReviewContextLine } from '@/components/pr-review/pr-review-context-line';
import { PrReviewGateActionGroup } from '@/components/pr-review/pr-review-gate-action-group';
import { PrReviewGateHeader } from '@/components/pr-review/pr-review-gate-header';
import { PrReviewGateItemLine } from '@/components/pr-review/pr-review-gate-item-line';
import { PrReviewGateLoading } from '@/components/pr-review/pr-review-gate-loading';
import { PrReviewGateSurface } from '@/components/pr-review/pr-review-gate-surface';
import { OrgOnlyDescription } from '@/components/pr-review/pr-review-org-only-description';
import { QueryError } from '@/components/query-error';
import { Text } from '@/components/ui/text';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { appShellHandoffUrl } from '@/lib/app-shell-handoff';
import { PERSONAL_SCOPE } from '@/lib/code-reviewer-config';
import {
  organizationBitbucketReadinessQueryOptions,
  organizationGitLabStatusQueryOptions,
  personalGitLabStatusQueryOptions,
  providerStatusOrganizationId,
} from '@/lib/hooks/provider-status-query';
import { useOrganizationsList } from '@/lib/hooks/use-organizations-list';
import { useReviewerPermission } from '@/lib/hooks/use-reviewer-permission';
import { useSinglePushRoute } from '@/lib/hooks/use-single-push-route';
import { bitbucketConnectHref } from '@/lib/bitbucket-connect-navigation';
import { useOrganization } from '@/lib/organization-context';
import { launchConnectGateBrowser } from '@/lib/pr-review/connect-gate-platform';
import {
  PR_REVIEW_GATE_ICON_TILE_CLASS,
  usePrReviewGateIconColor,
} from '@/lib/pr-review/pr-review-gate-illustration';
import {
  gitlabInstanceMismatch,
  selectPrReviewConnectAction,
  selectPrReviewGateView,
} from '@/lib/pr-review/pr-review-connect-gate-view';
import {
  type ProviderPrPlatform,
  type ProviderPrRef,
  ResolvedGitLabInstanceProvider,
  useProviderPrScopeOrNull,
} from '@/lib/pr-review/provider-pr-ref';
import { useTRPC } from '@/lib/trpc';

/**
 * The pasted MR URL's origin, when the deep link carried one and it is worth
 * naming: only a self-managed GitLab host differs from the gitlab.com default
 * the reader assumes. Bitbucket Cloud has one host. The hint is display only —
 * the server re-derives the authoritative instance.
 */
function useInstanceHint(platform: ProviderPrPlatform): string | undefined {
  const scope = useProviderPrScopeOrNull();
  const instanceHint =
    platform === 'gitlab' && scope?.ref.platform === 'gitlab' && scope.ref.instanceHint
      ? scope.ref.instanceHint.replace(/\/+$/, '')
      : undefined;
  return instanceHint !== undefined && instanceHint !== 'https://gitlab.com'
    ? instanceHint
    : undefined;
}

/**
 * GitLab / Bitbucket arm. The status query is the s4 integration status the
 * connect flow updates; a Bitbucket personal scope disables it entirely
 * because there is nothing to check — the selector renders the terminal
 * org-only explanation for that case.
 */
export function ProviderConnectGate({
  platform,
  organizationId: selectedOrganizationId,
  prRef,
  children,
}: Readonly<{
  platform: Exclude<ProviderPrPlatform, 'github'>;
  organizationId: string | null;
  /** The PR/MR the route opened; see `PrReviewGateItemLine`. */
  prRef?: ProviderPrRef;
  children: ReactNode;
}>) {
  const trpc = useTRPC();
  const organizationId = providerStatusOrganizationId(selectedOrganizationId);
  const pushOnce = useSinglePushRoute();
  // The current route segments: an arm must not tear down a presented sheet
  // (see `PrReviewGateSurface`).
  const segments = useSegments();
  const iconColor = usePrReviewGateIconColor();
  const { t } = useTranslation();
  const scope = useProviderPrScopeOrNull();
  // Display-normalized: the hint is worth naming only when it is not the
  // gitlab.com default the reader assumes.
  const instanceHint = useInstanceHint(platform);
  // Decision input: the raw hint the query hands the server, which keeps the
  // gitlab.com origin. Dropping it here would let a gitlab.com link pass a
  // self-managed connection, which the server then refuses as not-found.
  const requestedInstanceHint =
    scope?.ref.platform === 'gitlab' ? scope.ref.instanceHint : undefined;
  // The org-only arm sends a personal reader to the account switch above. That
  // switch is the context line's, and it exists only when the reader has a
  // membership — so the memberships answer decides which copy is true. One
  // cache entry serves this and the context line; nothing refetches.
  const memberships = useOrganizationsList();
  // The connect CTA opens the web integration page, which refuses some
  // organization roles for some providers (see `selectPrReviewConnectAction`).
  // Read the caller's role the way the code-reviewer screens do, from the same
  // cached memberships answer.
  const permission = useReviewerPermission(organizationId ?? PERSONAL_SCOPE);
  // Whether the stored account selection has been restored. Until it has, the
  // `organizationId` prop is null even for a reader whose organization is being
  // restored, so the gate must not answer for the personal scope yet.
  const organization = useOrganization();
  // The restore reports a failure through `error` without ever reporting
  // `isLoaded`, so its failure is the other settled signal — otherwise the gate
  // would wait for a selection that will never arrive. Derive this from the
  // canonical provider on every render: an account switch clears the previous
  // selection and reports the new one as unrestored, and the gate must wait for
  // it rather than keep rendering the previous account's resolved scope.
  const organizationSelectionLoaded = organization.isLoaded || organization.error !== null;

  // The providers — and the two GitLab scopes, whose payloads now differ by
  // the personal reconnect marker — answer with different status shapes, so
  // each arm subscribes to its own query and only one is enabled per mount: a
  // union of two queryOptions types is not assignable to one useQuery.
  const personalGitlabStatus = useQuery({
    ...personalGitLabStatusQueryOptions(trpc),
    enabled: platform === 'gitlab' && organizationId === null && organizationSelectionLoaded,
  });
  const organizationGitlabStatus = useQuery({
    ...organizationGitLabStatusQueryOptions(trpc, organizationId ?? ''),
    enabled: platform === 'gitlab' && organizationId !== null,
  });
  // Bitbucket Cloud is organization-context only (s4): with no organization
  // selected there is no endpoint to ask, so the query stays disabled and the
  // gate renders the org-only explanation.
  const bitbucketStatus = useQuery({
    ...organizationBitbucketReadinessQueryOptions(trpc, organizationId ?? ''),
    enabled: platform === 'bitbucket' && organizationId !== null,
  });
  const gitlabStatus = organizationId !== null ? organizationGitlabStatus : personalGitlabStatus;
  const status = platform === 'gitlab' ? gitlabStatus : bitbucketStatus;
  // Only a live, settled GitLab status read names the authoritative instance.
  // Every other state publishes null so a cached URL from a previous scope never
  // survives an organization restore, disconnect, or failed read.
  const gitlabStatusData = gitlabStatus.data;
  const resolvedInstanceUrl =
    platform === 'gitlab' &&
    organizationSelectionLoaded &&
    !gitlabStatus.isError &&
    gitlabStatusData?.connected === true
      ? (gitlabStatusData.integration?.instanceUrl ?? null)
      : null;

  const [connecting, setConnecting] = useState(false);
  const connectAbort = useRef<AbortController | null>(null);
  useEffect(() => () => connectAbort.current?.abort(), []);

  const handleConnect = async () => {
    // A retry supersedes the attempt still waiting: abort it first, so its late
    // report cannot speak for this one.
    connectAbort.current?.abort();
    const controller = new AbortController();
    connectAbort.current = controller;
    setConnecting(true);
    try {
      // GitLab's OAuth callback lands on the web, so its connection stays a
      // hand-off: mint the shell integration page's single-use URL and re-check
      // the status on return. Bitbucket's token is pasted in the app's sheet.
      await launchConnectGateBrowser(
        await appShellHandoffUrl({
          page: 'integration',
          platform: 'gitlab',
          ...(organizationId ? { organizationId } : {}),
        }),
        {
          signal: controller.signal,
          onOpenFailure: () => void announcingToast.error(t('authErrors.couldNotOpenBrowser')),
          onReturn: () => {
            // Detached on purpose: the browser closing is the user's edge, so the
            // CTA returns to idle as soon as it happens. A status read that stays
            // pending (the default `networkMode: 'online'` never settles while the
            // online manager reports offline) must not keep Connect disabled — the
            // read's own states carry the outcome, and a real failure renders the
            // retryable QueryError below.
            void status.refetch().catch(() => undefined);
            return Promise.resolve();
          },
        }
      );
    } catch {
      // A mint that failed never reached the browser, so nothing else reported
      // it. `launchConnectGateBrowser` reports a failed launch through
      // `onOpenFailure`; the status read's own states carry the rest.
      if (!controller.signal.aborted) {
        void announcingToast.error(t('authErrors.couldNotOpenBrowser'));
      }
    } finally {
      if (!controller.signal.aborted) {
        setConnecting(false);
      }
    }
  };

  const openBitbucketConnect = () => {
    if (organizationId === null) {
      return;
    }
    // The connect sheet changes the same status this gate reads, so its
    // invalidation is what closes the gate; nothing else has to run on return.
    pushOnce(bitbucketConnectHref(organizationId));
  };

  // A GitLab connection serves exactly one instance, and the status read names
  // it. When the opened merge request lives on another host the server refuses
  // every read as not-found (its own origin guard), so `connected` alone is not
  // the answer — the mismatch decides the gate.
  const instanceMismatch =
    platform === 'gitlab'
      ? gitlabInstanceMismatch({
          instanceHint: requestedInstanceHint,
          connectedInstanceUrl: gitlabStatus.data?.integration?.instanceUrl,
        })
      : null;

  const view = selectPrReviewGateView({
    platform,
    isError: status.isError,
    isLoading: status.isPending,
    connected: status.data?.connected === true,
    // Both GitLab scopes distinguish an existing connection that needs
    // re-authorizing from a first-time connect: the personal and the
    // organization status reads each report the marker for their own row.
    reconnectRequired:
      platform === 'gitlab' ? gitlabStatus.data?.reconnectRequired === true : false,
    instanceMismatch: instanceMismatch !== null,
    organizationId,
    // The layout hands this gate `useOrganization()`'s value, so the two agree
    // on when the stored selection has landed. Reading it here too keeps the
    // gate from asking the personal scope for an organization reader's first
    // answer.
    organizationSelectionLoaded,
  });

  // The arms render into the keeper below instead of replacing the review
  // subtree: a status change that arrives while a comment sheet is presented
  // must not unmount the Stack that owns it.
  function renderArm(): ReactNode {
    if (view === 'org-only') {
      // Only claim there is nowhere to go once the memberships answer says so;
      // until it lands, keep the guidance the common case with an organization
      // can act on. A failed read is neither case: the context line already
      // reports it with a retry, and neither wording is true, so the gate adds
      // no second description over an account line it cannot vouch for.
      return (
        <View className="flex-1 bg-background">
          <PrReviewGateHeader />
          <EmptyState
            icon={ShieldAlert}
            iconContainerClassName={PR_REVIEW_GATE_ICON_TILE_CLASS}
            iconColor={iconColor}
            title={t('agentChat.newSession.bitbucketOrganizationsOnly')}
            description={
              <>
                <PrReviewGateItemLine prRef={prRef} />
                {/* The switcher stays above this arm's explanation: its copy tells
                  the reader to switch "the account above", so the control has to
                  be the line they read first. */}
                <PrReviewContextLine />
                <OrgOnlyDescription
                  membershipsError={memberships.isError}
                  organizationCount={memberships.data?.length}
                />
              </>
            }
          />
        </View>
      );
    }

    if (view === 'error') {
      return (
        <View className="flex-1 bg-background">
          <PrReviewGateHeader />
          <QueryError
            variant="server"
            title={
              platform === 'gitlab'
                ? t('prReview.connect.checkFailedTitleGitLab')
                : t('prReview.connect.checkFailedTitleBitbucket')
            }
            message={t('prReview.connect.providerCheckFailedMessage')}
            onRetry={() => {
              void status.refetch();
            }}
            isRetrying={status.isFetching}
          />
        </View>
      );
    }

    if (view === 'loading') {
      return <PrReviewGateLoading />;
    }

    if (view === 'connect' || view === 'reconnect' || view === 'instance-mismatch') {
      const reconnect = view === 'reconnect';
      // The mismatch arm lists in `instance-mismatch`: the connection is live,
      // on another instance than the opened merge request, so no read can
      // succeed and nothing about the item is being claimed.
      const mismatch = view === 'instance-mismatch' ? instanceMismatch : null;
      // The mismatch CTA opens the integration page for an owner that already has
      // a GitLab row, so it answers to the same role rule as a re-authorization.
      const action = selectPrReviewConnectAction({
        platform,
        view: view === 'instance-mismatch' ? 'reconnect' : view,
        organizationId,
        canManageOrganizationBilling: permission.status === 'ready' ? permission.canEdit : null,
      });
      // Reused translated copy: the title above already names the expired
      // provider connection, so the description carries only the re-check
      // instruction and never restates the title. One key serves both the
      // provider gate and the mid-session notice, so the two surfaces cannot
      // drift apart.
      //
      // The first-time connect description is the benefit alone, never a second
      // "Connect your … account": the title and the CTA already say that, and the
      // context line above names the scope. GitHub and Bitbucket review pull
      // requests, so both arms share one key; GitLab names merge requests.
      const connectTitle =
        platform === 'gitlab' ? t('common.connectGitlab') : t('common.connectBitbucket');
      const connectDescription =
        platform === 'gitlab'
          ? t('prReview.connect.gitlabDescription')
          : t('common.prReviewSubtitle');
      const reconnectTitle =
        platform === 'gitlab'
          ? t('prReview.reconnectNotice.gitlabTitle')
          : t('prReview.reconnectNotice.bitbucketTitle');
      // The expired-connection arm's CTA names the reconnection, the way the
      // GitHub revoked gate's button and title both say "Reconnect GitHub": the
      // reader already authorized this provider once, so the action is not a
      // first-time connect.
      const reconnectActionTitle =
        platform === 'gitlab'
          ? t('prReview.connect.reconnectTitleGitLab')
          : t('prReview.connect.reconnectTitleBitbucket');
      let title = reconnect ? reconnectTitle : connectTitle;
      let description = connectDescription;
      if (reconnect) {
        // The title above already names the expired provider connection, so the
        // description carries only the re-check instruction and never restates
        // the title. One key serves both the provider gate and the mid-session
        // notice, so the two surfaces cannot drift apart.
        description = t('prReview.reconnectNotice.message');
      }
      if (mismatch) {
        // The mismatch description names both hosts, because they are the whole
        // difference the reader has to act on and both are the account's own
        // data: the status read that supplied one belongs to the same reader.
        title = t('prReview.connect.gitlabInstanceMismatchTitle');
        description = t('prReview.connect.gitlabInstanceMismatchDescription', {
          connected: mismatch.connectedHost,
          requested: mismatch.requestedHost,
        });
      }
      if (action === 'organization-admin-only' && mismatch === null) {
        // The reader cannot complete the integration page's action from this
        // role, so the state names the roles that can and carries no action.
        //
        // Every organization GitLab connect asks the integration page for a
        // billing role, a first connect included, so the two GitLab outcomes word
        // the roles differently: an expired connection keeps the reconnection
        // wording under its expiry title, while a first connect carries no title
        // claiming an expired connection and names the roles that can connect
        // instead. An absent Bitbucket connection cannot make the connect call
        // its title no longer offers, so that title states the absence instead.
        if (platform === 'gitlab') {
          description = reconnect
            ? t('prReview.connect.reconnectAdminOnlyDescription')
            : t('prReview.connect.adminOnlyConnectDescription');
        } else {
          title = t('prReview.connect.bitbucketNotConnectedTitle');
          description = t('prReview.connect.bitbucketAdminOnlyDescription');
        }
      }
      return (
        <View className="flex-1 bg-background">
          <PrReviewGateHeader />
          <EmptyState
            icon={reconnect || mismatch ? ShieldAlert : PlugZap}
            iconContainerClassName={PR_REVIEW_GATE_ICON_TILE_CLASS}
            iconColor={iconColor}
            title={title}
            description={
              <>
                <PrReviewGateItemLine prRef={prRef} />
                <Text variant="muted" className="text-center">
                  {description}
                </Text>
                {/* An organization member who cannot complete the action still
                  needs to know whose action it is, under the explanation of
                  why the connection does not fit. */}
                {action === 'organization-admin-only' && mismatch !== null ? (
                  <Text variant="muted" className="text-center">
                    {t('prReview.connect.reconnectAdminOnlyDescription')}
                  </Text>
                ) : null}
              </>
            }
            action={
              // The mismatch copy already names the requested host, so the
              // caption keeps naming only the scope.
              <PrReviewGateActionGroup instanceHint={mismatch === null ? instanceHint : undefined}>
                {action === 'connect' ? (
                  <StateAction
                    label={reconnect ? reconnectActionTitle : connectTitle}
                    // A first connect carries the provider's mark, as the Code
                    // Reviewer connect actions do; only a reconnection refreshes.
                    icon={reconnect ? RefreshCcw : GitMerge}
                    loading={connecting}
                    disabled={connecting}
                    onPress={() => {
                      if (platform === 'bitbucket') {
                        openBitbucketConnect();
                        return;
                      }
                      void handleConnect();
                    }}
                  />
                ) : null}
              </PrReviewGateActionGroup>
            }
          />
        </View>
      );
    }

    return null;
  }

  return (
    <PrReviewGateSurface arm={renderArm()} segments={segments}>
      <ResolvedGitLabInstanceProvider value={resolvedInstanceUrl}>
        {children}
      </ResolvedGitLabInstanceProvider>
    </PrReviewGateSurface>
  );
}
