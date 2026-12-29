import { type RepositoryExcludedBaseBranchesInput } from '@kilocode/app-shared/code-review';

import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { RepositorySkippedBranchesSheet } from '@/components/code-reviewer/repository-skipped-branches-sheet';
import { GitBranch } from '@/components/ui/icons';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import {
  findRepositoryExcludedBranches,
  mergeRepositoryExcludedBranches,
} from '@/lib/code-reviewer-branch-exclusions';
import { formatNumber } from '@/lib/format';

/** One selected repository the skipped-branches section can edit. */
type SkippedBranchRepository = Readonly<{
  id: number | string;
  fullName: string;
}>;

/**
 * Per-repository skipped base branches section. Every selected repository gets
 * a row summarising how many branches are skipped there; tapping it opens the
 * native sheet that edits that repository's list. Saving replaces only that
 * repository's entry in `repositoryExcludedBaseBranches`, leaving the global
 * `excludedBaseBranches` list untouched.
 */
export function RepositorySkippedBranches({
  repositories,
  exclusions,
  disabled,
  onSave,
}: Readonly<{
  repositories: readonly SkippedBranchRepository[];
  exclusions: readonly RepositoryExcludedBaseBranchesInput[];
  disabled: boolean;
  onSave: (next: RepositoryExcludedBaseBranchesInput[]) => Promise<void>;
}>) {
  const { t } = useTranslation();
  const [openRepository, setOpenRepository] = useState<SkippedBranchRepository | null>(null);

  const exclusionsById = useMemo(() => {
    const map = new Map<number | string, RepositoryExcludedBaseBranchesInput>();
    for (const entry of exclusions) {
      if (!map.has(entry.repositoryId)) {
        map.set(entry.repositoryId, entry);
      }
    }
    return map;
  }, [exclusions]);

  if (repositories.length === 0) {
    return null;
  }

  const openBranches = openRepository
    ? (findRepositoryExcludedBranches(exclusions, openRepository.id)?.branches ?? [])
    : [];

  return (
    <>
      <Section label={t('codeReviewer.repoSkippedBranches.title')} className="mt-6">
        <Text variant="muted" className="text-xs">
          {t('codeReviewer.repoSkippedBranches.description')}
        </Text>
        <RowGroup>
          {repositories.map(repository => {
            const branches = exclusionsById.get(repository.id)?.branches ?? [];
            const count = branches.length;
            const subtitle =
              count === 0
                ? t('codeReviewer.repoSkippedBranches.noSkippedBranches')
                : t('codeReviewer.repoSkippedBranches.branchCount', {
                    count,
                    displayCount: formatNumber(count, i18n.language),
                  });
            return (
              <RowFrame
                key={JSON.stringify(repository.id)}
                icon={GitBranch}
                title={repository.fullName}
                subtitle={{ text: subtitle, numberOfLines: 1 }}
                trailing={{ kind: 'chevron' }}
                disabled={disabled}
                accessibilityLabel={repository.fullName}
                accessibilityHint={t('codeReviewer.repoSkippedBranches.rowChangeHint')}
                onPress={() => {
                  setOpenRepository(repository);
                }}
              />
            );
          })}
        </RowGroup>
      </Section>
      {openRepository ? (
        <RepositorySkippedBranchesSheet
          key={`${JSON.stringify(openRepository.id)}:${openRepository.fullName}`}
          repositoryFullName={openRepository.fullName}
          branches={openBranches}
          repositoryEntryCount={exclusions.length}
          onClose={() => {
            setOpenRepository(null);
          }}
          onSave={nextBranches => {
            const next = mergeRepositoryExcludedBranches(exclusions, {
              repositoryId: openRepository.id,
              repoFullName: openRepository.fullName,
              branches: nextBranches,
            });
            return onSave(next);
          }}
        />
      ) : null}
    </>
  );
}
