/**
 * Pure presentation model for Code Reviewer coverage.
 *
 * Connection state (integration connected and repositories loaded), enablement,
 * and repository scope are independent dimensions. Settings copy must never
 * claim repositories are reviewed automatically unless all three line up.
 */

export type ReviewConnectionState = 'loading' | 'error' | 'disconnected' | 'connected';
export type ReviewScopeMode = 'all' | 'selected';
export type ReviewCoverageBadgeVariant = 'new' | 'secondary' | 'warning';

export type ReviewCoverageInput = {
  connection: ReviewConnectionState;
  isEnabled: boolean;
  /** Saved scope currently in effect. Draft scope edits apply only after saving. */
  scopeMode: ReviewScopeMode;
  accessibleRepositoryCount: number;
  /** Saved selection currently in effect, limited to accessible repositories. */
  selectedRepositoryCount: number;
  /** Draft scope shown in the picker. Defaults to the saved scope. */
  draftScopeMode?: ReviewScopeMode;
  /** Draft selection shown in the picker, limited to accessible repositories. */
  draftSelectedRepositoryCount?: number;
  hasUnsavedScopeChanges: boolean;
  platformLabel: string;
  prLabel: string;
};

export type ReviewCoverageState = {
  badgeLabel: string;
  badgeVariant: ReviewCoverageBadgeVariant;
  enablementDescription: string;
  reviewScopeDescription: string;
  repositoriesSummary: string;
  emptySelectionAlert: { title: string; description: string } | null;
  reviewsActive: boolean;
};

function repositoryNoun(count: number) {
  return count === 1 ? 'repository' : 'repositories';
}

function pluralVerb(count: number) {
  return count === 1 ? 'is' : 'are';
}

export function getReviewCoverageState(input: ReviewCoverageInput): ReviewCoverageState {
  const {
    connection,
    isEnabled,
    scopeMode,
    accessibleRepositoryCount,
    selectedRepositoryCount,
    draftScopeMode = scopeMode,
    draftSelectedRepositoryCount = selectedRepositoryCount,
    hasUnsavedScopeChanges,
    platformLabel,
    prLabel,
  } = input;

  const connected = connection === 'connected';
  const hasAccessibleRepositories = accessibleRepositoryCount > 0;
  const hasSelectedRepositories = selectedRepositoryCount > 0;
  const hasConfiguredCoverage =
    hasAccessibleRepositories && (scopeMode === 'all' || hasSelectedRepositories);
  const reviewsActive = connected && isEnabled && hasConfiguredCoverage;

  let badgeLabel: string;
  let badgeVariant: ReviewCoverageBadgeVariant;
  if (connection === 'loading') {
    badgeLabel = 'Checking connection';
    badgeVariant = 'secondary';
  } else if (connection === 'error') {
    badgeLabel = 'Status unavailable';
    badgeVariant = 'warning';
  } else if (connection === 'disconnected') {
    badgeLabel = 'Not connected';
    badgeVariant = 'warning';
  } else if (!hasAccessibleRepositories) {
    badgeLabel = 'No repositories';
    badgeVariant = 'warning';
  } else if (scopeMode === 'selected' && !hasSelectedRepositories) {
    badgeLabel = 'No repositories selected';
    badgeVariant = 'warning';
  } else if (!isEnabled) {
    badgeLabel = 'Off';
    badgeVariant = 'secondary';
  } else {
    badgeLabel = 'Active';
    badgeVariant = 'new';
  }

  let enablementDescription: string;
  if (connection === 'loading') {
    enablementDescription = `Checking whether ${platformLabel} is connected. Automatic reviews start only after the connection and repository scope are confirmed.`;
  } else if (connection === 'error') {
    enablementDescription = `Repository status could not be loaded, so review coverage cannot be confirmed until ${platformLabel} repositories can be checked.`;
  } else if (!connected) {
    enablementDescription = `${platformLabel} is not connected, so ${prLabel} are not reviewed automatically yet. Connect ${platformLabel} in Integrations, then choose a repository scope.`;
  } else if (!hasAccessibleRepositories) {
    enablementDescription = `No repositories are accessible to the ${platformLabel} integration, so no ${prLabel} are reviewed yet. Grant repository access, then refresh the list.`;
  } else if (scopeMode === 'selected' && !hasSelectedRepositories) {
    enablementDescription = `No repositories are selected, so no ${prLabel} are reviewed yet. Choose at least one repository below.`;
  } else if (!isEnabled) {
    enablementDescription = `Code Reviewer is off. Once enabled, it will automatically review ${prLabel} in the configured scope when they are opened or updated.`;
  } else {
    enablementDescription = `Automatically review ${prLabel} when they are opened or updated.`;
  }
  if (reviewsActive && hasUnsavedScopeChanges) {
    enablementDescription = `${enablementDescription} Save your pending repository scope changes to apply them.`;
  }

  let reviewScopeDescription: string;
  if (connection === 'loading') {
    reviewScopeDescription = `Choose which ${platformLabel} repositories will be in scope once the repository status is confirmed.`;
  } else if (connection === 'error') {
    reviewScopeDescription = `Choose which ${platformLabel} repositories will be in scope once repository status can be loaded.`;
  } else if (!connected) {
    reviewScopeDescription = `Choose which ${platformLabel} repositories will be in scope once the integration is connected.`;
  } else if (!isEnabled) {
    reviewScopeDescription =
      'Choose which repositories are configured for automatic reviews. This scope takes effect when Code Reviewer is enabled.';
  } else {
    reviewScopeDescription =
      'Choose which repositories are in scope for automatic reviews. Changes apply after you save.';
  }

  let repositoriesSummary: string;
  if (connection === 'loading') {
    repositoriesSummary = 'Repository list is loading. Review coverage cannot be confirmed yet.';
  } else if (connection === 'error') {
    repositoriesSummary =
      'Repository list could not be loaded. Review coverage cannot be confirmed until it loads.';
  } else if (!connected) {
    repositoriesSummary =
      scopeMode === 'all'
        ? `${platformLabel} is not connected, so no repositories are currently configured for automatic reviews.`
        : `${platformLabel} is not connected. Your saved repository selection is kept, but automatic reviews will not run until it is connected.`;
  } else if (!hasAccessibleRepositories) {
    repositoriesSummary = `No repositories are accessible to the ${platformLabel} integration, so nothing is reviewed yet.`;
  } else if (scopeMode === 'all') {
    const accessibleRepositories =
      accessibleRepositoryCount === 1
        ? '1 accessible repository'
        : `All ${accessibleRepositoryCount} accessible repositories`;
    if (!isEnabled) {
      repositoriesSummary = `${accessibleRepositories} ${pluralVerb(accessibleRepositoryCount)} configured for automatic reviews, but Code Reviewer is off. Enable it above to start reviewing.`;
    } else {
      repositoriesSummary = `${accessibleRepositories} ${pluralVerb(accessibleRepositoryCount)} reviewed automatically.`;
    }
  } else if (!hasSelectedRepositories) {
    repositoriesSummary = 'No repositories are selected, so nothing is reviewed yet.';
  } else if (!isEnabled) {
    repositoriesSummary = `${selectedRepositoryCount} selected ${repositoryNoun(selectedRepositoryCount)} ${pluralVerb(selectedRepositoryCount)} configured for automatic reviews, but Code Reviewer is off. Enable it above to start reviewing.`;
  } else {
    repositoriesSummary = `${selectedRepositoryCount} selected ${repositoryNoun(selectedRepositoryCount)} ${pluralVerb(selectedRepositoryCount)} reviewed automatically. Turn off a repository to stop automatic reviews for it. Its per-repository settings stay below.`;
  }
  if (reviewsActive && hasUnsavedScopeChanges) {
    repositoriesSummary = `${repositoriesSummary} Save your unsaved scope changes to apply them.`;
  }

  const emptySelectionAlert =
    connected &&
    hasAccessibleRepositories &&
    draftScopeMode === 'selected' &&
    draftSelectedRepositoryCount === 0
      ? {
          title: 'No repositories selected',
          description: `Select at least one ${platformLabel} repository below to review repositories in the selected scope.`,
        }
      : null;

  return {
    badgeLabel,
    badgeVariant,
    enablementDescription,
    reviewScopeDescription,
    repositoriesSummary,
    emptySelectionAlert,
    reviewsActive,
  };
}
