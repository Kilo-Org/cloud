import { createUtsAccountImportCron } from '@/lib/uts-account-import-cron';
import {
  utsAccountOperator,
  utsImportAuthorityReady,
  webMirrorAccountOperator,
} from '@kilocode/web-shared/lib/uts-bff/account-operator';
import {
  utsAccountImportConfig,
  webAccountCopyEnabled,
} from '@kilocode/web-shared/lib/uts-bff/account-import-config';

export const maxDuration = 300;

export const GET = createUtsAccountImportCron({
  config: () => utsAccountImportConfig(process.env),
  send: (snapshot, deadline) => {
    const operator = webAccountCopyEnabled() ? webMirrorAccountOperator() : utsAccountOperator;
    return (
      operator?.deliverAccountImport(snapshot, deadline) ??
      Promise.resolve({ result: { outcome: 'unavailable' }, status: null, retryAfterMs: 0 })
    );
  },
  authorityReady: utsImportAuthorityReady,
});
