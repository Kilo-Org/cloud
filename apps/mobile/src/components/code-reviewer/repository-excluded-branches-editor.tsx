import { type RepositoryExcludedBaseBranchesInput } from '@kilocode/app-shared/code-review';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { GitBranch } from '@/components/ui/icons';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import {
  repositoryExcludedBranchesForRepository,
  upsertRepositoryExcludedBranches,
} from '@/lib/code-reviewer-excluded-branches';
import { useReviewConfigCacheReader } from '@/lib/hooks/use-code-reviewer';
import { type ReviewerPlatform } from '@/lib/code-reviewer-config';

import {
  RepositoryExcludedBranchesSheet,
  type RepositoryExcludedBranchesTarget,
} from './repository-excluded-branches-sheet';

const EMPTY_REPOSITORY_EXCLUDED_BASE_BRANCHES: RepositoryExcludedBaseBranchesInput[] = [];

/**
 * The selected repositories' per-repository skipped-branches entry points.
 * Every selected repository gets its own row so the existing repository toggle
 * and model override controls stay untouched.
 */
export function RepositoryExcludedBranchesSection({
  repositories,
  entries,
  disabled = false,
  onOpen,
}: Readonly<{
  repositories: readonly RepositoryExcludedBranchesTarget[];
  entries: readonly RepositoryExcludedBaseBranchesInput[];
  disabled?: boolean;
  onOpen: (repository: RepositoryExcludedBranchesTarget) => void;
}>) {
  const { t } = useTranslation();

  if (repositories.length === 0) {
    return null;
  }

  return (
    <Section label={t('codeReviewer.repoExcludedBranches.title')} className="mt-6">
      <Text variant="muted" className="text-xs">
        {t('codeReviewer.repoExcludedBranches.description')}
      </Text>
      <RowGroup>
        {repositories.map(repo => {
          const branches = repositoryExcludedBranchesForRepository(entries, repo.id);
          return (
            <RowFrame
              key={JSON.stringify(repo.id)}
              icon={GitBranch}
              title={repo.fullName}
              subtitle={{
                text: t('codeReviewer.excludedBranches.count', {
                  count: branches.length,
                  displayCount: branches.length,
                }),
              }}
              trailing={{ kind: 'chevron' }}
              disabled={disabled}
              accessibilityLabel={t('codeReviewer.repoExcludedBranches.open', {
                repository: repo.fullName,
              })}
              onPress={() => {
                onOpen(repo);
              }}
            />
          );
        })}
      </RowGroup>
    </Section>
  );
}

/**
 * The connected repository settings surface: draws one row per selected
 * repository and opens that repository's sheet. Saving patches only
 * `repositoryExcludedBaseBranches`, preserving the owner-wide list.
 */
export function RepositoryExcludedBranchesEditor({
  scope,
  platform,
  repositories,
  entries,
  save,
}: Readonly<{
  scope: string;
  platform: ReviewerPlatform;
  repositories: readonly RepositoryExcludedBranchesTarget[];
  entries?: readonly RepositoryExcludedBaseBranchesInput[];
  save: Readonly<{
    isPending: boolean;
    mutate: (patch: {
      repositoryExcludedBaseBranches: RepositoryExcludedBaseBranchesInput[];
    }) => void;
  }>;
}>) {
  const [openRepository, setOpenRepository] = useState<RepositoryExcludedBranchesTarget | null>(
    null
  );
  const [saveError, setSaveError] = useState<'limit' | null>(null);
  const readEntries = useReviewConfigCacheReader(scope, platform);
  const currentEntries = entries ?? EMPTY_REPOSITORY_EXCLUDED_BASE_BRANCHES;

  return (
    <>
      <RepositoryExcludedBranchesSection
        repositories={repositories}
        entries={currentEntries}
        disabled={save.isPending}
        onOpen={repository => {
          setSaveError(null);
          setOpenRepository(repository);
        }}
      />
      {openRepository !== null && (
        <RepositoryExcludedBranchesSheet
          key={JSON.stringify(openRepository.id)}
          visible
          repository={openRepository}
          branches={repositoryExcludedBranchesForRepository(currentEntries, openRepository.id)}
          disabled={save.isPending}
          saving={save.isPending}
          saveError={saveError}
          onSave={branches => {
            const result = upsertRepositoryExcludedBranches(
              readEntries()?.repositoryExcludedBaseBranches ?? currentEntries,
              {
                repositoryId: openRepository.id,
                repoFullName: openRepository.fullName,
                branches,
              }
            );
            if (result.limitReached) {
              setSaveError('limit');
              return;
            }
            setSaveError(null);
            save.mutate({
              repositoryExcludedBaseBranches: result.entries,
            });
            setOpenRepository(null);
          }}
          onClose={() => {
            setSaveError(null);
            setOpenRepository(null);
          }}
        />
      )}
    </>
  );
}
