import 'server-only';
import { createUtsAccountOperator, UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import { stsServiceToken } from '@kilocode/web-shared/lib/sts-service-tokens';
import { createUtsBulkImportTransport } from './account-import-bulk-transport';
import { createUtsAuthorityHeartbeat, createUtsImportReadiness } from './account-import-readiness';

export const utsAccountOperator = createUtsAccountOperator({
  mint: request => stsServiceToken('production', request),
});

export const utsImportAuthorityReady = createUtsImportReadiness(
  UTS_ENDPOINTS.production.issuer,
  request => stsServiceToken('production', request)
);

export const sendUtsAuthorityHeartbeat = createUtsAuthorityHeartbeat(
  UTS_ENDPOINTS.production.issuer,
  request => stsServiceToken('production', request)
);

export const sendUtsBulkImport = createUtsBulkImportTransport({
  issuer: UTS_ENDPOINTS.production.issuer,
  mint: request => stsServiceToken('production', request),
});
