import 'server-only';

import { serverSecretReadInstalled } from '@kilocode/web-shared/lib/server-secret';
import { installStsSecretRead } from '@kilocode/web-shared/lib/sts-secret-reader';
import {
  WEB_CUSTOM_STAGING_SECRET_NAMES,
  WEB_PRODUCTION_SECRET_NAMES,
} from './production-secret-names';

/** The Node request handler and Node proxy can run in separate Vercel functions. */
export function installWebRuntimeSecrets(): void {
  if (serverSecretReadInstalled()) return;
  installStsSecretRead(WEB_PRODUCTION_SECRET_NAMES, {
    customStagingNames: WEB_CUSTOM_STAGING_SECRET_NAMES,
  });
}
