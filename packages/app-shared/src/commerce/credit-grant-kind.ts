/** The grant line's type on a ledger row, keyed for the row to localize. */
export const CREDIT_GRANT_KINDS = ['purchase', 'pass', 'grant'] as const;

export type CreditGrantKind = (typeof CREDIT_GRANT_KINDS)[number];

/**
 * Classifies a grant's recorded channel into its display kind. A recorded
 * source decides first, and only a grant with no source (or an unrecognized
 * one) falls back to its free flag.
 */
export function creditGrantKind(grant: {
  creditSource: string | null;
  isFree: boolean;
}): CreditGrantKind {
  switch (grant.creditSource) {
    case 'stripe':
    case 'google_play':
    case 'apple': {
      return 'purchase';
    }
    case 'pass': {
      return 'pass';
    }
    case 'admin': {
      return 'grant';
    }
    case null: {
      return grant.isFree ? 'grant' : 'purchase';
    }
    default: {
      return grant.isFree ? 'grant' : 'purchase';
    }
  }
}
