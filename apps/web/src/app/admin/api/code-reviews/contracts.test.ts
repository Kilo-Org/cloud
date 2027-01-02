import { CODE_REVIEW_TERMINAL_REASONS } from '@kilocode/db/schema-types';
import {
  CODE_REVIEW_TERMINAL_REASON_LABELS,
  UNLABELLED_CODE_REVIEW_TERMINAL_REASONS,
} from './contracts';

describe('CODE_REVIEW_TERMINAL_REASON_LABELS', () => {
  it('partitions the canonical terminal reasons with no omissions or overlaps', () => {
    const canonical = new Set<string>(CODE_REVIEW_TERMINAL_REASONS);
    const labelled = Object.keys(CODE_REVIEW_TERMINAL_REASON_LABELS).filter(reason =>
      canonical.has(reason)
    );

    expect(new Set([...labelled, ...UNLABELLED_CODE_REVIEW_TERMINAL_REASONS])).toEqual(canonical);

    const overlaps = UNLABELLED_CODE_REVIEW_TERMINAL_REASONS.filter(reason =>
      Object.prototype.hasOwnProperty.call(CODE_REVIEW_TERMINAL_REASON_LABELS, reason)
    );
    expect(overlaps).toEqual([]);
  });
});
