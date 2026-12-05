import { claimReportWindow } from '@kilocode/web-shared/lib/ai-gateway/report-window';
import { stsSecretReadFailureReason } from '@kilocode/web-shared/lib/sts-secret-read-failure';
import { SessionCheckUnavailableError } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';

/**
 * How long the browser-session signer this process last read successfully keeps answering while
 * the STS read fails. A failed read of the signer turns every browser-session check into a 503, so
 * a brief STS blip would otherwise sign nobody in and retry every page read. The grace is bounded
 * from that success and never extended by serving it, so a signer that stays unreadable fails
 * closed within this window.
 */
export const BROWSER_SESSION_SIGNER_GRACE_MS = 60_000;

/** The `Retry-After` of a browser session whose signer could not be read. */
export const BROWSER_SESSION_SIGNER_RETRY_AFTER_SECONDS = 60;

/**
 * The failure reasons a stalled or unreachable STS produces: the client's own `unavailable` and a
 * transport module that did not load. Anything the reader could not classify (`transport`), a
 * refusal, a missing secret or a misconfigured deployment must stop reading rather than replay a
 * value.
 */
const RETRYABLE_REASONS: Readonly<Record<string, true>> = {
  unavailable: true,
  load: true,
};

export type BrowserSessionSignerDiagnostic = {
  reason: string;
  served: 'last_good' | 'none';
  lastGoodAgeMs: number | null;
};

/**
 * Reads the browser-session signer, remembering the last value a read returned. A read that fails
 * with a retryable STS reason answers that value for at most `graceMs` after it was read and then
 * fails closed; before the first successful read, and for every other failure reason, it throws
 * `SessionCheckUnavailableError`. One structured line per reason and outcome per report window
 * names the cause and the cache state, never the secret.
 */
export function createBrowserSessionSigner(options: {
  read: () => Promise<string>;
  graceMs?: number;
  retryAfterSeconds?: number;
  now?: () => number;
}): () => Promise<string> {
  const graceMs = options.graceMs ?? BROWSER_SESSION_SIGNER_GRACE_MS;
  const retryAfterSeconds = options.retryAfterSeconds ?? BROWSER_SESSION_SIGNER_RETRY_AFTER_SECONDS;
  const now = options.now ?? Date.now;
  let lastGood: { secret: string; readAt: number } | null = null;

  return async () => {
    try {
      const secret = await options.read();
      lastGood = { secret, readAt: now() };
      return secret;
    } catch (error) {
      const at = now();
      const reason = stsSecretReadFailureReason(error);
      const lastGoodAgeMs = lastGood === null ? null : at - lastGood.readAt;
      const servable =
        lastGood !== null &&
        lastGoodAgeMs !== null &&
        lastGoodAgeMs < graceMs &&
        RETRYABLE_REASONS[reason] === true;
      reportUnavailable({ reason, served: servable ? 'last_good' : 'none', lastGoodAgeMs }, at);
      if (servable && lastGood !== null) return lastGood.secret;
      throw new SessionCheckUnavailableError(retryAfterSeconds);
    }
  };
}

function reportUnavailable(
  { reason, served, lastGoodAgeMs }: BrowserSessionSignerDiagnostic,
  at: number
): void {
  const key = `browser-session-signer:${reason}:${served}`;
  if (!claimReportWindow(key, at)) return;
  console.warn(
    JSON.stringify({
      event: 'browser_session_signer_unavailable',
      route: 'browser_session',
      reason,
      served,
      lastGoodAgeMs,
    })
  );
}
