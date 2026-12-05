import { claimReportWindow } from '@kilocode/web-shared/lib/ai-gateway/report-window';
import {
  stsSecretReadFailureReason,
  type StsSecretReadFailureReason,
} from '@kilocode/web-shared/lib/sts-secret-read-failure';
import { SessionCheckUnavailableError } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';

/** The `Retry-After` of a browser session whose signer could not be read. */
export const BROWSER_SESSION_SIGNER_RETRY_AFTER_SECONDS = 60;

/**
 * Reads the browser-session signer and answers an unavailable session, never a session, while the
 * read fails. It holds no copy of the value: `@kilocode/secrets-client` already keeps serving its
 * last good bundle within its own hard stale deadline, and a copy here would outlive that deadline
 * and answer a rotated key with a 401 sign-out instead of a retryable 503.
 *
 * Every failure emits one structured line per reason per report window with the sanitized reason
 * of the read and never the secret, a read name or the error's text.
 */
export function createBrowserSessionSigner(options: {
  read: () => Promise<string>;
  retryAfterSeconds?: number;
  now?: () => number;
}): () => Promise<string> {
  const retryAfterSeconds = options.retryAfterSeconds ?? BROWSER_SESSION_SIGNER_RETRY_AFTER_SECONDS;
  const now = options.now ?? Date.now;
  return async () => {
    try {
      return await options.read();
    } catch (error) {
      reportUnavailable(stsSecretReadFailureReason(error), now());
      throw new SessionCheckUnavailableError(retryAfterSeconds);
    }
  };
}

function reportUnavailable(reason: StsSecretReadFailureReason, at: number): void {
  if (!claimReportWindow(`browser-session-signer:${reason}`, at)) return;
  console.warn(
    JSON.stringify({
      event: 'browser_session_signer_unavailable',
      route: 'browser_session',
      reason,
    })
  );
}
