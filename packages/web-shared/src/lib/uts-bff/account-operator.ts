import 'server-only';
import {
  AuthorityImportReceiptAnswerSchema,
  createUtsAccountOperator,
  UTS_ACCOUNT_IMPORT_SCOPE,
  UTS_AUTHORITY_IMPORT_RECEIPT_PATH,
  UTS_ENDPOINTS,
  UTS_INTERNAL_AUDIENCE,
  type AuthorityImportReceiptAnswer,
} from '@kilocode/uts-contracts';
import { stsServiceToken } from '@kilocode/web-shared/lib/sts-service-tokens';
import { createUtsBulkImportTransport } from './account-import-bulk-transport';
import { createUtsAuthorityHeartbeat } from './account-import-readiness';

export const utsAccountOperator = createUtsAccountOperator({
  mint: request => stsServiceToken('production', request),
});

export const sendUtsAuthorityHeartbeat = createUtsAuthorityHeartbeat(
  UTS_ENDPOINTS.production.issuer,
  request => stsServiceToken('production', request)
);

export const sendUtsBulkImport = createUtsBulkImportTransport({
  issuer: UTS_ENDPOINTS.production.issuer,
  mint: request => stsServiceToken('production', request),
});

export async function readUtsImportReceipt(subject: string): Promise<AuthorityImportReceiptAnswer> {
  const token = await stsServiceToken('production', {
    audience: UTS_INTERNAL_AUDIENCE,
    scope: UTS_ACCOUNT_IMPORT_SCOPE,
  });
  const response = await fetch(
    new URL(UTS_AUTHORITY_IMPORT_RECEIPT_PATH, UTS_ENDPOINTS.production.issuer),
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ subject }),
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
    }
  );
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Error('UTS import receipt unavailable');
  }
  const answer = AuthorityImportReceiptAnswerSchema.parse(await response.json());
  if (answer.kind === 'present' && answer.receipt.subject !== subject)
    throw new Error('UTS import receipt subject mismatch');
  return answer;
}
