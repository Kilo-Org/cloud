import 'server-only';

import { serverSecretReadInstalled } from '@kilocode/web-shared/lib/server-secret';
import { installSelectedSecretRead } from '@kilocode/web-shared/lib/sts-secret-reader';
import {
  WEB_CUSTOM_STAGING_SECRET_NAMES,
  WEB_PRODUCTION_SECRET_NAMES,
} from './production-secret-names';

/** The Node request handler and Node proxy can run in separate Vercel functions. */
export function installWebRuntimeSecrets(): void {
  if (serverSecretReadInstalled()) return;
  installSelectedSecretRead(WEB_PRODUCTION_SECRET_NAMES, {
    customStagingNames: WEB_CUSTOM_STAGING_SECRET_NAMES,
  });
}
