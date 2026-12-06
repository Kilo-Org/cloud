import { createUtsAccountImportCron } from '@/lib/uts-account-import-cron';
import {
  utsAccountImportDrain,
  webAccountCopyEnabled,
} from '@kilocode/web-shared/lib/uts-bff/account-import-config';
import {
  utsAccountOperator,
  utsImportAuthorityReady,
  webMirrorAccountOperator,
} from '@kilocode/web-shared/lib/uts-bff/account-operator';

export const maxDuration = 300;

export const GET = createUtsAccountImportCron({
  config: () => utsAccountImportDrain(process.env),
  send: (snapshot, deadline) => {
    const operator = webAccountCopyEnabled() ? webMirrorAccountOperator() : utsAccountOperator;
    return (
      operator?.deliverAccountImport(snapshot, deadline) ??
      Promise.resolve({ result: { outcome: 'unavailable' }, status: null, retryAfterMs: 0 })
    );
  },
  authorityReady: utsImportAuthorityReady,
});
