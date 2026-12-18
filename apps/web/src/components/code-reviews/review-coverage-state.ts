export type ReviewCoverageStatus =
  | 'loading'
  | 'error'
  | 'not-connected'
  | 'no-repositories'
  | 'off'
  | 'no-selection'
  | 'active';

export type ReviewCoverageBadgeVariant = 'secondary' | 'warning' | 'destructive' | 'new';

export type ReviewCoverageBadge = {
  label: string;
  variant: ReviewCoverageBadgeVariant;
};

export type ReviewCoverageStateInput = {
  integrationInstalled: boolean;
  isLoadingRepositories: boolean;
  hasRepositoryError: boolean;
  isEnabled: boolean;
  repositorySelectionMode: 'all' | 'selected';
  accessibleRepositoryCount: number;
  selectedRepositoryCount: number;
  platformLabel: string;
  pullRequestLabel: string;
};

export type ReviewCoverageState = {
  status: ReviewCoverageStatus;
  badge: ReviewCoverageBadge;
  enableDescription: string;
  repositoriesHelper: string;
  coverageSummary: string;
  hasActiveCoverage: boolean;
};

/**
 * Derives user-facing copy for the difference between configured repository
 * scope and active automatic review coverage. Active coverage requires a
 * connected integration, repository access, Code Reviewer enabled, and at
 * least one covered repository.
 */
export function resolveReviewCoverageState(input: ReviewCoverageStateInput): ReviewCoverageState {
  const {
    integrationInstalled,
    isLoadingRepositories,
    hasRepositoryError,
    isEnabled,
    repositorySelectionMode,
    platformLabel,
    pullRequestLabel,
  } = input;
  const accessibleRepositoryCount = Math.max(0, input.accessibleRepositoryCount);
  const selectedRepositoryCount = Math.max(0, input.selectedRepositoryCount);
  const baseDescription = `Automatically review ${pullRequestLabel} when they are opened or updated.`;

  if (isLoadingRepositories) {
    return {
      status: 'loading',
      badge: { label: 'Loading', variant: 'secondary' },
      enableDescription: `${baseDescription} Checking repository access to determine automatic review coverage.`,
      repositoriesHelper: 'Loading repositories...',
      coverageSummary: 'Checking repository access to determine automatic review coverage...',
      hasActiveCoverage: false,
    };
  }

  if (hasRepositoryError) {
    return {
      status: 'error',
      badge: { label: 'Unavailable', variant: 'destructive' },
      enableDescription: `${baseDescription} Repository access could not be loaded, so automatic review coverage is unavailable.`,
      repositoriesHelper:
        'Could not load repositories. Retry to check which repositories automatic reviews can cover.',
      coverageSummary: 'Coverage unavailable — repositories could not be loaded.',
      hasActiveCoverage: false,
    };
  }

  if (!integrationInstalled) {
    return {
      status: 'not-connected',
      badge: { label: 'Not connected', variant: 'warning' },
      enableDescription: `${baseDescription} ${platformLabel} is not connected, so no repositories are covered by automatic reviews yet.`,
      repositoriesHelper: `${platformLabel} integration is not connected. Connect ${platformLabel} in Integrations to configure repository selection.`,
      coverageSummary: `Not connected — connect ${platformLabel} before automatic reviews can run.`,
      hasActiveCoverage: false,
    };
  }

  if (accessibleRepositoryCount === 0) {
    return {
      status: 'no-repositories',
      badge: { label: 'No repositories', variant: 'warning' },
      enableDescription: `${baseDescription} No accessible repositories were found, so no repositories are covered by automatic reviews yet.`,
      repositoriesHelper: `No repositories found. Make sure the ${platformLabel} integration has access to your repositories.`,
      coverageSummary:
        'No accessible repositories — automatic reviews will not run until a repository is available.',
      hasActiveCoverage: false,
    };
  }

  if (repositorySelectionMode === 'selected') {
    if (!isEnabled) {
      if (selectedRepositoryCount === 0) {
        return {
          status: 'off',
          badge: { label: 'Off', variant: 'secondary' },
          enableDescription: `${baseDescription} Code Reviewer is off, and no repositories are selected yet; you can still update and save these settings before enabling it.`,
          repositoriesHelper:
            'No repositories are selected yet. Select repositories to cover them once Code Reviewer is enabled.',
          coverageSummary:
            'Zero repositories are currently covered. Configured scope: only selected repositories (0 selected); automatic reviews start after selecting repositories and enabling Code Reviewer.',
          hasActiveCoverage: false,
        };
      }
      return {
        status: 'off',
        badge: { label: 'Off', variant: 'secondary' },
        enableDescription: `${baseDescription} Code Reviewer is off; you can still update and save these settings before enabling it. Once enabled, automatic reviews will cover ${selectedRepositoryCount} of ${accessibleRepositoryCount} selected repositories.`,
        repositoriesHelper: `Configured to cover ${selectedRepositoryCount} of ${accessibleRepositoryCount} selected repositories once Code Reviewer is enabled. Turn off a repository to exclude it from automatic reviews.`,
        coverageSummary: `Configured scope: ${selectedRepositoryCount} of ${accessibleRepositoryCount} selected repositories. Automatic reviews start when Code Reviewer is enabled.`,
        hasActiveCoverage: false,
      };
    }

    if (selectedRepositoryCount === 0) {
      return {
        status: 'no-selection',
        badge: { label: 'No repositories selected', variant: 'warning' },
        enableDescription: `${baseDescription} No repositories are selected, so no repositories are covered by automatic reviews yet.`,
        repositoriesHelper:
          'No repositories are selected, so automatic reviews currently cover zero repositories. Select at least one repository below.',
        coverageSummary:
          'Zero repositories are currently covered for automatic reviews. Select at least one repository to start automatic reviews.',
        hasActiveCoverage: false,
      };
    }

    return {
      status: 'active',
      badge: { label: 'Active', variant: 'new' },
      enableDescription: `${baseDescription} Automatic reviews cover ${selectedRepositoryCount} of ${accessibleRepositoryCount} selected repositories.`,
      repositoriesHelper: `Automatic reviews cover ${selectedRepositoryCount} of ${accessibleRepositoryCount} selected repositories. Turn off a repository to stop automatic reviews for it; its per-repository settings stay below.`,
      coverageSummary: `Automatic reviews cover ${selectedRepositoryCount} of ${accessibleRepositoryCount} selected repositories.`,
      hasActiveCoverage: true,
    };
  }

  if (!isEnabled) {
    return {
      status: 'off',
      badge: { label: 'Off', variant: 'secondary' },
      enableDescription: `${baseDescription} Code Reviewer is off; you can still update and save these settings before enabling it. Once enabled, automatic reviews will cover all ${accessibleRepositoryCount} accessible repositories.`,
      repositoriesHelper: `Configured to cover all ${accessibleRepositoryCount} accessible repositories once Code Reviewer is enabled.`,
      coverageSummary: `Configured scope: all ${accessibleRepositoryCount} accessible repositories. Automatic reviews start when Code Reviewer is enabled.`,
      hasActiveCoverage: false,
    };
  }

  return {
    status: 'active',
    badge: { label: 'Active', variant: 'new' },
    enableDescription: `${baseDescription} Automatic reviews cover all accessible repositories (${accessibleRepositoryCount}).`,
    repositoriesHelper: `Every repository the ${platformLabel} integration can access is reviewed automatically (${accessibleRepositoryCount} accessible).`,
    coverageSummary: `Automatic reviews cover all accessible repositories (${accessibleRepositoryCount}).`,
    hasActiveCoverage: true,
  };
}
