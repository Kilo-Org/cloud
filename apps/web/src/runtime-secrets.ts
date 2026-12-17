import 'server-only';

import { serverSecretReadInstalled } from '@kilocode/web-shared/lib/server-secret';
import { installStsSecretRead } from '@kilocode/web-shared/lib/sts-secret-reader';
import { WEB_PRODUCTION_SECRET_NAMES } from './production-secret-names';

/** The Node request handler and Node proxy can run in separate Vercel functions. */
export function installWebRuntimeSecrets(): void {
  if (serverSecretReadInstalled()) return;
  installStsSecretRead(WEB_PRODUCTION_SECRET_NAMES, {
    // A policy grants the admin-actions feed webhook before the manager publishes it. The feed
    // treats an empty value as "channel not configured", so this window is a silent no-op rather
    // than a missing-secret failure on every `/admin` mutation. Without the Anthropic user profile
    // hash key, no profiles are created and the admin page shows a warning.
    // The two dedicated HMAC secrets are optional until provisioned: their signers fall back to
    // NEXTAUTH_SECRET while the bundle holds no value for them.
    optionalNames: [
      'ADMIN_ACTIONS_FEED_SLACK_WEBHOOK_URL',
      'ANTHROPIC_USER_PROFILE_HASH_KEY',
      'CLOUD_AGENT_STREAM_TICKET_SECRET',
      'CONTRIBUTOR_CHAMPION_TEAM_EMAILS',
      'USER_DATA_EXPORT_DISPATCH_SECRET',
    ],
  });
}
