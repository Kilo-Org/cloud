/* eslint-disable max-lines -- The repository picker, provider cards, branch row, and locked stacked-target presentation share one section component. */
import { Fragment, type ReactElement } from 'react';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { CODE_REVIEW_PLATFORM_CAPABILITIES } from '@kilocode/app-shared/code-review';

import { Text } from '@/components/ui/text';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { FormFieldLabel } from '@/components/ui/form-field-label';
import { FolderGit2, Lock } from '@/components/ui/icons';
import { QueryError } from '@/components/query-error';
import { RepoSelector } from '@/components/agents/repo-selector';
import { RepositoryBranchSelector } from '@/components/agents/repository-branch-selector';
import { StackedOnChip } from '@/components/agents/stacked-on-chip';
import { CollapsibleSection } from '@/components/security-agent/collapsible-section';
import {
  setConnectCtaCollapsed,
  useCollapsedConnectCtas,
} from '@/lib/hooks/use-collapsed-connect-ctas-preference';
import {
  RepositoryActionRow,
  RepositoryPartialNotice,
  RepositoryRefreshButton,
  RepositoryUnavailableCard,
} from '@/components/agents/repository-card-actions';
import { connectCardOffer, PROVIDER_COPY } from '@/components/agents/repository-provider-copy';
import { FIELD_TRIGGER_BODY_CLASS, FIELD_TRIGGER_FRAME_CLASS } from '@/lib/a11y/tap-target';
import { useOrgBoundary } from '@/lib/hooks/use-organization-queries';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { findRepositoryBySelectionKey, parseRepositorySelectionKey } from '@/lib/repo-key';
import { cn } from '@/lib/utils';
import { type StackedWorkspaceStatus } from './new-session-prefill';
import {
  type NewSessionRepository,
  type RepositoryGroup,
  type RepositoryPlatform,
} from './new-session-repository-state';

export type StackedRepositorySelection = {
  repository: string;
  branch: string;
  prNumber: number | null;
  status: StackedWorkspaceStatus;
  errorMessage?: string | null;
  onRetry?: () => void;
  onRemove: () => void;
};

type NewSessionRepositorySectionProps = {
  disabled: boolean;
  isRetrying: boolean;
  onChange: (fullName: string) => void;
  onConnect: (platform: RepositoryPlatform) => void;
  /**
   * The provider whose connect flow is running, or null. That provider's own
   * open control shows the busy state, so the network round trip at the start of
   * the flow never reads as an inert tap.
   */
  connectingProvider?: RepositoryPlatform | null;
  onRefreshRepos: () => void;
  repositories: NewSessionRepository[];
  /** Recently used rows for the picker's "Recently used" section. */
  recents: NewSessionRepository[];
  groups: RepositoryGroup[];
  value: string;
  /**
   * The route's organization scope; `undefined` is a personal session. The
   * branch query and the picker's Bitbucket note read it from here, so both
   * match the rows this section was given.
   */
  organizationId: string | undefined;
  /**
   * The Continue clone entry reuses the repository picker but submits through
   * the clone path, which has no `upstreamBranch` field: a branch row there
   * would show a choice the submit silently drops, so it is not rendered.
   */
  isCloneEntry: boolean;
  /**
   * Whether the repository region's final height is known. The provider cards
   * wait for it; the picker above them is a fixed-height control and always
   * paints, and the branch selector mounts in its hidden state so its branch
   * query starts in parallel. The form gates the rows below this section on
   * the same signal, so the cards and those rows enter in one commit: a card's
   * height depends on the persisted collapse list and on whether a repository
   * is selected, and painting it first would push every row under it down after
   * the form had settled.
   */
  settled: boolean;
  /**
   * An active stacked target locks the repository to the parent workspace and
   * replaces the picker, branch row and provider cards with a removable chip.
   */
  stacked?: StackedRepositorySelection | null;
};

function resolveSelectedRepository({
  value,
  repositories,
  groups,
  settled,
  organizationId,
}: {
  value: string;
  repositories: readonly NewSessionRepository[];
  groups: readonly RepositoryGroup[];
  settled: boolean;
  organizationId: string | undefined;
}): NewSessionRepository | null {
  const selected = findRepositoryBySelectionKey(repositories, value) ?? null;
  if (selected !== null || settled) {
    return selected;
  }
  const parsed = parseRepositorySelectionKey(value);
  if (parsed === null) {
    return null;
  }
  if (
    CODE_REVIEW_PLATFORM_CAPABILITIES[parsed.platform].scopes === 'org' &&
    organizationId === undefined
  ) {
    return null;
  }
  const providerGroup = groups.find(group => group.key === parsed.platform);
  if (providerGroup?.status !== 'loading') {
    return null;
  }
  return { platform: parsed.platform, fullName: parsed.fullName, isPrivate: false };
}

/**
 * Provider-aware repository section. One group per provider renders its own
 * empty/error state independently, and the picker trigger always renders,
 * listing every repository plus the Recently used rows. A provider's expanded
 * connect prompt renders only before a repository is selected. Afterwards,
 * compact actions keep other providers reachable without contradicting the
 * completed selection or requiring it to be cleared.
 */
export function NewSessionRepositorySection({
  disabled,
  isRetrying,
  onChange,
  onConnect,
  connectingProvider = null,
  onRefreshRepos,
  repositories,
  recents,
  groups,
  value,
  organizationId,
  isCloneEntry,
  settled,
  stacked = null,
}: Readonly<NewSessionRepositorySectionProps>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const { collapsedCtas } = useCollapsedConnectCtas();
  // The organization provider is mounted app-wide, so the route's scope resolves
  // its membership here instead of through a prop. `role` is what decides
  // whether a Bitbucket card can offer its connect action at all.
  const { role } = useOrgBoundary(organizationId);

  if (stacked !== null) {
    const showRetry = stacked.status === 'error' || stacked.status === 'unpushed';
    return (
      <View className="gap-2">
        <FormFieldLabel label={t('common.repository')} />
        <StackedOnChip
          branch={stacked.branch}
          prNumber={stacked.prNumber}
          status={stacked.status}
          onRemove={() => {
            stacked.onRemove();
          }}
        />
        <View
          accessible
          accessibilityLabel={t('agentChat.newSession.stackedRepositoryAccessibility', {
            repository: stacked.repository,
          })}
          className={FIELD_TRIGGER_FRAME_CLASS}
          testID="new-session-stacked-repository"
        >
          <View className={cn(FIELD_TRIGGER_BODY_CLASS, 'justify-between')}>
            <View className="min-w-0 flex-1 flex-row items-center gap-2">
              <FolderGit2 size={16} color={colors.mutedForeground} />
              <Text className="min-w-0 flex-1 text-base text-foreground" numberOfLines={1}>
                {stacked.repository}
              </Text>
            </View>
            <Lock size={14} color={colors.mutedForeground} />
          </View>
        </View>
        {stacked.status === 'loading' ? (
          <Text variant="muted">{t('agentChat.newSession.stackedPreflightLoading')}</Text>
        ) : null}
        {stacked.status === 'unpushed' ? (
          <Text className="text-sm text-warn">
            {t('agentChat.newSession.stackedPreflightUnpushed', { branch: stacked.branch })}
          </Text>
        ) : null}
        {stacked.status === 'error' ? (
          <Text className="text-sm text-destructive">
            {stacked.errorMessage ?? t('agentChat.newSession.stackedPreflightError')}
          </Text>
        ) : null}
        {showRetry && stacked.onRetry !== undefined ? (
          <Button
            variant="secondary"
            size="sm"
            className="self-start rounded-full px-3"
            onPress={() => {
              stacked.onRetry?.();
            }}
            accessibilityLabel={t('common.retry')}
          >
            <Text>{t('common.retry')}</Text>
          </Button>
        ) : null}
        {stacked.status !== 'loading' ? (
          <Text variant="caption">{t('agentChat.newSession.stackedRepositoryLocked')}</Text>
        ) : null}
      </View>
    );
  }

  const hasRepos = repositories.length > 0;
  const anyLoading = groups.some(group => group.status === 'loading');

  // The picker reports `platform:fullName`; resolve it to the row so the branch
  // selector queries (and keys) the full repository identity. The prefill seeds
  // the same platform-qualified key, so no bare-fullName fallback is needed —
  // one would bind a same-named row on another provider.
  const selectedRepository = resolveSelectedRepository({
    value,
    repositories,
    groups,
    settled,
    organizationId,
  });

  return (
    <View className="gap-2">
      <FormFieldLabel label={t('common.repository')} />

      {/*
        The picker renders unconditionally. Its trigger always reserves its
        height and already covers loading ("Loading…"), empty ("Select
        repository") and disabled states, so gating it off (the old
        `hasRepos || anyLoading`) could leave the `Repository` heading as the
        section's only child — a blank void above Start session — while a
        provider query was paused (`isLoading === false`, no data) or a
        connect card was waiting on the persisted-collapse read. The web panel
        renders its repository trigger unconditionally too.
      */}
      <RepoSelector
        value={value}
        repositories={repositories}
        recents={recents}
        isLoading={!hasRepos && anyLoading}
        organizationId={organizationId ?? null}
        onChange={onChange}
        disabled={disabled}
      />

      {!isCloneEntry ? (
        <RepositoryBranchSelector
          repository={selectedRepository}
          organizationId={organizationId}
          disabled={disabled}
          visible={settled}
        />
      ) : null}

      {settled
        ? groups.map(group => (
            <Fragment key={group.key}>
              {group.notice === 'partial' ? (
                <RepositoryPartialNotice
                  platform={group.key}
                  onRefreshRepos={onRefreshRepos}
                  isRetrying={isRetrying}
                />
              ) : null}
              {renderGroupCard(group)}
            </Fragment>
          ))
        : null}
    </View>
  );

  function renderGroupCard(group: RepositoryGroup): ReactElement | null {
    const platform = group.key;
    switch (group.status) {
      case 'connect': {
        // `rowsUnlisted` separates a first connect from a connected workspace
        // whose answer still asks for a selection or fresh credentials.
        const needsReconnect = group.rowsUnlisted === true;
        const offer = connectCardOffer(platform, role, needsReconnect);
        return selectedRepository === null ? (
          renderConnectCard(platform, needsReconnect)
        ) : (
          <View className="mt-3 gap-2">
            {/* This row has no header, so its first-connect note names the provider
                itself; the reconnect note is provider neutral, so this row states
                that name on the line above instead. */}
            {offer.compactContextKey ? (
              <Text variant="muted">{t(offer.compactContextKey)}</Text>
            ) : null}
            {offer.compactNoteKey ? <Text variant="muted">{t(offer.compactNoteKey)}</Text> : null}
            {offer.offersAction ? renderConnectActions(platform) : renderRefreshOnly()}
          </View>
        );
      }
      case 'connected-empty': {
        return renderConnectedEmptyCard(platform);
      }
      case 'unavailable': {
        return (
          <RepositoryUnavailableCard
            platform={platform}
            onConnect={onConnect}
            isConnecting={connectingProvider === platform}
            onRefreshRepos={onRefreshRepos}
            isRetrying={isRetrying}
          />
        );
      }
      case 'error': {
        return (
          <View className="mt-3">
            <QueryError
              placement="top"
              variant="server"
              title={t(PROVIDER_COPY[platform].errorTitle)}
              message={t('organization.boundary.loadErrorMessage')}
              onRetry={onRefreshRepos}
              // The error row's action is the same provider-list refresh the
              // connect and connected-empty cards offer, so it carries the same
              // name instead of the generic "Retry".
              retryLabel={t('agentChat.newSession.refreshRepositories')}
              isRetrying={isRetrying}
            />
          </View>
        );
      }
      case 'loading': {
        return null;
      }
      case 'repos': {
        return null;
      }
      default: {
        return null;
      }
    }
  }

  function renderConnectCard(
    platform: RepositoryPlatform,
    needsReconnect: boolean
  ): ReactElement | null {
    const copy = PROVIDER_COPY[platform];
    const offer = connectCardOffer(platform, role, needsReconnect);
    // The reconnect header names a step the reader cannot take, so it shows
    // only where the card keeps the ask note instead of the action.
    const title =
      needsReconnect && !offer.offersAction
        ? t('prReview.connect.reconnectTitleBitbucket')
        : t(copy.connectTitle);
    return (
      <CollapsibleSection
        className="mt-3"
        // The body is plain copy and buttons that belong to the header, so it
        // sits on the header's own surface under a hairline: on the page, the
        // copy read as apart from the filled header bar. It brings no surface of
        // its own, so nothing is nested, and it takes the header row's gutter.
        bodyOnSurface
        contentClassName="gap-3 px-4"
        titleClassName="font-semibold"
        title={title}
        // The card stacks under the repository picker in a scrolling column,
        // and the picker's height settles asynchronously (repos load, the
        // selection changes), while the branch row mounts above the card once a
        // repository is chosen. An animated layout here interpolates the card's
        // frame against a sibling that has already snapped, so it paints over
        // the row above it — the picker's bottom edge or the branch row.
        animateLayout={false}
        expanded={!collapsedCtas.includes(platform)}
        onToggle={() => {
          setConnectCtaCollapsed(platform, !collapsedCtas.includes(platform));
        }}
      >
        <View className="gap-1">
          {copy.connectDescription ? (
            <Text variant="muted">{t(copy.connectDescription)}</Text>
          ) : null}
          {offer.noteKey ? <Text variant="muted">{t(offer.noteKey)}</Text> : null}
        </View>
        {offer.offersAction ? renderConnectActions(platform) : renderRefreshOnly()}
      </CollapsibleSection>
    );
  }

  /**
   * The refresh a connect card keeps when it offers no connect action. The
   * action row owns the same control, so a member who cannot connect still has
   * the provider list's one way to ask again after someone else connects it.
   */
  function renderRefreshOnly(): ReactElement {
    return (
      <View className="flex-row justify-end">
        <RepositoryRefreshButton onRefreshRepos={onRefreshRepos} isRetrying={isRetrying} />
      </View>
    );
  }

  /**
   * The provider's connect action. Callers render it only when
   * `connectCardOffer` offers it: a Bitbucket member without organization
   * billing authority is refused by the server, so the card states that
   * restriction instead of showing a tap that can only fail.
   */
  function renderConnectActions(platform: RepositoryPlatform): ReactElement {
    const copy = PROVIDER_COPY[platform];
    return (
      <RepositoryActionRow
        platform={platform}
        labelKey={selectedRepository === null ? copy.openLabel : copy.connectTitle}
        onConnect={onConnect}
        isConnecting={connectingProvider === platform}
        onRefreshRepos={onRefreshRepos}
        isRetrying={isRetrying}
      />
    );
  }

  function renderConnectedEmptyCard(platform: RepositoryPlatform): ReactElement | null {
    const copy = PROVIDER_COPY[platform];
    return (
      <Card className="mt-3">
        <View className="gap-1">
          <Text className="text-sm font-semibold text-foreground">{t(copy.connectedTitle)}</Text>
          <Text variant="muted">{t(copy.emptyDescription)}</Text>
        </View>
        <View className="flex-row gap-2">
          <RepositoryRefreshButton onRefreshRepos={onRefreshRepos} isRetrying={isRetrying} />
        </View>
      </Card>
    );
  }
}
