import 'server-only';
import { STS_UTS_RECOVERY_CLEAR } from '@kilocode/sts-contracts';
import {
  ClearCredentialRecoveryAnswerSchema,
  ClearCredentialRecoveryRefusalSchema,
  ClearCredentialRecoveryRequestSchema,
  UTS_RECOVERY_CLEAR_BLOCK_FLOOR_SECONDS,
  UTS_RECOVERY_CLEAR_BLOCK_TOO_RECENT,
  UTS_RECOVERY_CLEAR_PATH,
  type ClearCredentialRecoveryAnswer,
} from '@kilocode/uts-contracts';
import { stsServiceToken } from '@kilocode/web-shared/lib/sts-service-tokens';
import { classifyAuthorityRefusal, utsAuthorityErrorCode } from './authority-error';
import { postUtsStaffRequest } from './uts-staff-post';
import { readBoundedAuthorityJson } from './web-authority-transport';

/**
 * The Web caller of the UTS credential-recovery clear (`POST /internal/recovery/clear`, 0051).
 * Neither credential alone can clear a quarantine: this call carries the `web` workload's STS
 * service token for `uts:recovery.clear` in `Authorization`, which proves the admin console asked,
 * and the approving operator's own UTS access token for the same scope in
 * `X-Uts-Staff-Authorization`, minted from their live browser session, which the Web guard bound
 * to the exact account with a target-bound passkey step-up, and which proves a named staff account
 * approved.
 *
 * The body is the route's exact contract (`ClearCredentialRecoveryRequestSchema`): the account and
 * the app's own authority version for it. The operator's free-text reason stays in the Web admin
 * audit row; UTS records its own audit row naming the operator and the session.
 */
export type ClearUtsCredentialRecoveryResult =
  | { outcome: 'cleared'; answer: ClearCredentialRecoveryAnswer }
  | { outcome: 'refused'; error: string; httpStatus: number }
  /** The block's 60-second floor: refuse cleanly with the wait, never an outage. */
  | { outcome: 'block_too_recent'; retryAfterSeconds: number }
  /** No answer proved a write (mint, transport, 5xx, malformed), or the feed publish failed. */
  | { outcome: 'unavailable'; error: string };

export type UtsCredentialRecoveryOperator = {
  clearCredentialRecovery(input: {
    subject: string;
    sourceVersion: number;
    /** The receipt key, stable across this call's retries; the caller mints it once. */
    operationId: string;
    staffAccessToken: string;
  }): Promise<ClearUtsCredentialRecoveryResult>;
};

/** Clean refusals the operator can act on; every other status is a retryable unavailability. */
const REFUSAL_STATUSES = new Set([400, 401, 403, 404, 409]);
export function createUtsCredentialRecoveryOperator({
  issuer,
  mintServiceToken,
  fetchImpl,
}: {
  issuer?: string;
  mintServiceToken: () => Promise<string>;
  fetchImpl?: typeof fetch;
}): UtsCredentialRecoveryOperator {
  return {
    async clearCredentialRecovery(input) {
      const request = ClearCredentialRecoveryRequestSchema.safeParse({
        subject: input.subject,
        source_version: input.sourceVersion,
        operation_id: input.operationId,
      });
      if (!request.success) {
        return { outcome: 'refused', error: 'invalid_request', httpStatus: 400 };
      }
      const posted = await postUtsStaffRequest({
        issuer,
        path: UTS_RECOVERY_CLEAR_PATH,
        staffAccessToken: input.staffAccessToken,
        body: request.data,
        mintServiceToken,
        fetchImpl,
      });
      if (posted.kind === 'mint_failed') {
        return { outcome: 'unavailable', error: 'mint' };
      }
      if (posted.kind === 'transport_failed') {
        return { outcome: 'unavailable', error: 'transport' };
      }
      const { response } = posted;
      if (response.status === 200) {
        const answer = ClearCredentialRecoveryAnswerSchema.safeParse(
          await readBoundedAuthorityJson(response)
        );
        // A malformed or mismatched success proves nothing was confirmed for this account.
        if (!answer.success || answer.data.subject !== request.data.subject) {
          return { outcome: 'unavailable', error: 'unconfirmed' };
        }
        return { outcome: 'cleared', answer: answer.data };
      }
      // Parse the raw refusal: the strict refusal schema carries `retry_after_seconds`, which a
      // narrower error schema would strip before it could read the floor.
      const raw: unknown = await readBoundedAuthorityJson(response);
      const refusal = classifyAuthorityRefusal(response.status, REFUSAL_STATUSES, raw);
      const error = refusal.refused ? refusal.error : (utsAuthorityErrorCode(raw) ?? 'refused');
      if (response.status === 503) {
        // A store failure or a failed feed publish: a retry is safe, but it is never the floor.
        return { outcome: 'unavailable', error };
      }
      if (refusal.refused) {
        if (error === UTS_RECOVERY_CLEAR_BLOCK_TOO_RECENT) {
          const retry = ClearCredentialRecoveryRefusalSchema.safeParse(raw);
          return {
            outcome: 'block_too_recent',
            retryAfterSeconds: retry.success
              ? (retry.data.retry_after_seconds ?? UTS_RECOVERY_CLEAR_BLOCK_FLOOR_SECONDS)
              : UTS_RECOVERY_CLEAR_BLOCK_FLOOR_SECONDS,
          };
        }
        return { outcome: 'refused', error, httpStatus: response.status };
      }
      return { outcome: 'unavailable', error };
    },
  };
}

/** The production operator: only the production `web` workload holds the STS grant. */
export const utsCredentialRecoveryOperator: UtsCredentialRecoveryOperator =
  createUtsCredentialRecoveryOperator({
    mintServiceToken: () => stsServiceToken('production', STS_UTS_RECOVERY_CLEAR),
  });
