// Shared status helpers for PR file rows.

import { File, FileMinus, FilePlus } from '@/components/ui/icons';
import { i18n } from '@/i18n';
import { canonicalPrReviewFileStatus } from '@/lib/pr-review/diff/pr-review-file-types';

export function fileStatusLabel(status: string): string {
  switch (canonicalPrReviewFileStatus(status)) {
    case 'added': {
      return i18n.t('common.added');
    }
    case 'removed': {
      return i18n.t('common.deleted');
    }
    case 'modified': {
      return i18n.t('prReview.fileStatus.modified');
    }
    case 'renamed': {
      return i18n.t('prReview.fileStatus.renamed');
    }
    case 'copied': {
      return i18n.t('prReview.fileStatus.copied');
    }
    case 'changed': {
      return i18n.t('prReview.fileStatus.changed');
    }
    default: {
      return status;
    }
  }
}

export function fileStatusIcon(status: string) {
  switch (canonicalPrReviewFileStatus(status)) {
    case 'added': {
      return FilePlus;
    }
    case 'removed': {
      return FileMinus;
    }
    default: {
      return File;
    }
  }
}
