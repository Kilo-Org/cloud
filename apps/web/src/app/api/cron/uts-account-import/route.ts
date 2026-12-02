import { createUtsAccountImportCron } from '@/lib/uts-account-import-cron';
import {
  sendUtsBulkImport,
  utsAccountOperator,
} from '@kilocode/web-shared/lib/uts-bff/account-operator';
import { utsAccountImportConfig } from '@kilocode/web-shared/lib/uts-bff/account-import-config';
import { renewWebAuthorityReadiness } from '@kilocode/web-shared/lib/uts-bff/web-authority-readiness';

export const maxDuration = 60;

export const GET = createUtsAccountImportCron({
  config: () => utsAccountImportConfig(process.env),
  send: utsAccountOperator.deliverAccountImport,
  sendBulk: sendUtsBulkImport,
  authorityReady: renewWebAuthorityReadiness,
});
