import 'server-only';

import { serverSecretReadInstalled } from '@kilocode/web-shared/lib/server-secret';
import { installSelectedSecretRead } from '@kilocode/web-shared/lib/sts-secret-reader';

/** The Node request handler and Node proxy can run in separate Vercel functions. */
export function installWebRuntimeSecrets(): void {
  if (serverSecretReadInstalled()) return;
  installSelectedSecretRead([
    'CLOUD_AGENT_DISPATCH_HEALTH_SECRET',
    'CODE_REVIEW_HEALTH_SECRET',
    'MODELS_HEALTH_SECRET',
    'UPTIME_PROBE_SECRET',
  ]);
}
