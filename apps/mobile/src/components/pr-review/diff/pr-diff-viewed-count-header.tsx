// The header summary's own viewed-files subscription. Kept in a child so a
// toggle re-renders only this header and the affected rows, never the list
// that owns the FlashList item array and its renderItem.

import { PrDiffFileListHeader } from '@/components/pr-review/diff/pr-diff-file-list-header';
import { usePrReviewViewedFiles } from '@/lib/pr-review/diff/pr-review-file-list-state';
import { countViewedFiles } from '@/lib/pr-review/diff/viewed-files-store';
import { type DiffViewMode } from '@/lib/pr-review/diff/pr-diff-list-items';
import { type ViewedFilesRef } from '@/lib/pr-review/viewed-files';

export function PrDiffViewedCountHeader({
  owner,
  repo,
  number,
  viewRef,
  headSha,
  files,
  isTruncated,
  viewMode,
  onViewModeChange,
}: {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  readonly viewRef: ViewedFilesRef;
  readonly headSha: string;
  readonly files: readonly { readonly path: string }[];
  readonly isTruncated: boolean;
  readonly viewMode: DiffViewMode;
  readonly onViewModeChange: (mode: DiffViewMode) => void;
}) {
  const viewed = usePrReviewViewedFiles(viewRef, headSha);
  const viewedCount = countViewedFiles(files, viewed.isViewed);

  return (
    <PrDiffFileListHeader
      owner={owner}
      repo={repo}
      number={number}
      viewedCount={viewedCount}
      totalListed={files.length}
      isTruncated={isTruncated}
      viewMode={viewMode}
      onViewModeChange={onViewModeChange}
    />
  );
}
