import { fromMicrodollars } from '@kilocode/app-shared/utils';
import {
  TOPUP_AMOUNT_QUERY_STRING_KEY,
  TOPUP_STATUS_PENDING,
  TOPUP_STATUS_QUERY_STRING_KEY,
  TOPUP_TRANSACTION_QUERY_STRING_KEY,
} from '@kilocode/web-shared/lib/organizations/constants';
import type { TopUpTransactionSummary } from './session-lookup';

export function getRedirectUrl(
  txn: TopUpTransactionSummary | undefined,
  returnUrl: string | null
): string {
  if (returnUrl) {
    return returnUrl;
  }

  if (!txn) {
    return `/credits?${TOPUP_STATUS_QUERY_STRING_KEY}=${TOPUP_STATUS_PENDING}`;
  }
  const transactionId = encodeURIComponent(txn.id);
  if (!txn.organizationId) {
    return `/credits?${TOPUP_TRANSACTION_QUERY_STRING_KEY}=${transactionId}`;
  }
  const amount = encodeURIComponent(fromMicrodollars(txn.amountMicrodollars).toString());
  return `/organizations/${txn.organizationId}?${TOPUP_AMOUNT_QUERY_STRING_KEY}=${amount}&${TOPUP_TRANSACTION_QUERY_STRING_KEY}=${transactionId}`;
}
