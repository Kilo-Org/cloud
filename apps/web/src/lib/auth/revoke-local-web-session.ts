import { db } from '@kilocode/web-shared/lib/drizzle';
import { revokeStepUpProofsForSession } from '@kilocode/web-shared/lib/admin/step-up-store';
import { bumpBrowserSessionReadEpoch } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { revokeWebSessionById } from '@kilocode/web-shared/lib/web-session-revocation';
import { safeDbErrorLog } from './safe-db-error-log';

/** A revoked legacy session id stays refused for 30 days, past any legacy JWT lifetime. */
const WEB_SESSION_REVOCATION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Revoke this session and its step-up proofs atomically before a caller clears its cookies. */
export async function revokeLocalWebSession(
  userId: string,
  webSessionId: string
): Promise<boolean> {
  try {
    await db.transaction(async tx => {
      await revokeWebSessionById(
        userId,
        webSessionId,
        new Date(Date.now() + WEB_SESSION_REVOCATION_TTL_MS),
        tx
      );
      await revokeStepUpProofsForSession(userId, webSessionId, 'session_revoked', tx);
    });
  } catch (error) {
    const { errorName, code } = safeDbErrorLog(error);
    console.error(
      JSON.stringify({
        event: 'revoke_local_web_session_failed',
        errorName,
        ...(code !== null ? { code } : {}),
      })
    );
    return false;
  }
  bumpBrowserSessionReadEpoch();
  return true;
}
