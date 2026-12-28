import {
  audienceOfScope,
  resourceOriginOf,
  SESSION_INGEST_DIFF_SCOPE,
} from '@kilocode/uts-contracts';

import { SESSION_INGEST_WS_URL } from '@/lib/config';
import { mobileAccessToken } from './uts-session';
import { mobileUtsConfig } from './uts-config';
import { MobileUtsError } from './uts-error';

const SESSION_INGEST_AUDIENCE = audienceOfScope(SESSION_INGEST_DIFF_SCOPE);

/**
 * The HTTP origin a configured websocket URL names. The build configures the Session Ingest
 * origin as the websocket base it already connects to (`/api/user/web`), and the resource
 * indicator is that origin over http, so the upgrade and the read name one service.
 */
function httpOriginOf(value: string): string | null {
  try {
    const http = value.replace(/^wss:\/\//, 'https://').replace(/^ws:\/\//, 'http://');
    return new URL(http).origin;
  } catch {
    return null;
  }
}

/**
 * The credential the app sends to `GET /api/session/:id/diff`: its own
 * `session-ingest:sessions.diff` token, for the exact Session Ingest origin the selected
 * environment registers. An environment that registers none, or a configured origin that is not
 * that one, gets a typed refusal instead of a token for a service this build is not registered
 * with.
 */
export async function mobileSessionIngestDiffCredential(
  epoch: number
): Promise<{ origin: string; token: string }> {
  const origin = resourceOriginOf(mobileUtsConfig().environment, SESSION_INGEST_AUDIENCE);
  if (origin === null || httpOriginOf(SESSION_INGEST_WS_URL) !== origin) {
    throw new MobileUtsError('resource_not_available');
  }
  return { origin, token: await mobileAccessToken(SESSION_INGEST_DIFF_SCOPE, origin, epoch) };
}
