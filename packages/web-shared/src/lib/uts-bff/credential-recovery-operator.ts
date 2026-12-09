import 'server-only';
import { STS_UTS_RECOVERY_CLEAR } from '@kilocode/sts-contracts';
import {
  ClearCredentialRecoveryAnswerSchema,
  ClearCredentialRecoveryRefusalSchema,
  ClearCredentialRecoveryRequestSchema,
  UTS_ENDPOINTS,
  UTS_RECOVERY_CLEAR_BLOCK_TOO_RECENT,
  UTS_RECOVERY_CLEAR_PATH,
  UTS_RECOVERY_STAFF_TOKEN_HEADER,
  type ClearCredentialRecoveryAnswer,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import { stsServiceToken } from '@kilocode/web-shared/lib/sts-service-tokens';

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

const ErrorBodySchema = z.object({ error: z.string().regex(/^[a-z_]{1,64}$/) });
const CALL_TIMEOUT_MS = 8_000;
/** Clean refusals the operator can act on; every other status is a retryable unavailability. */
const REFUSAL_STATUSES = new Set([400, 401, 403, 404, 409]);
/** The wait a block's 60-second floor needs, when the refusal names no other. */
const DEFAULT_RETRY_SECONDS = 60;

export function createUtsCredentialRecoveryOperator({
  issuer = UTS_ENDPOINTS.production.issuer,
  mintServiceToken,
  fetchImpl = fetch,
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
      let serviceToken: string;
      try {
        serviceToken = await mintServiceToken();
      } catch {
        return { outcome: 'unavailable', error: 'mint' };
      }
      let response: Response;
      try {
        response = await fetchImpl(`${issuer}${UTS_RECOVERY_CLEAR_PATH}`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${serviceToken}`,
            [UTS_RECOVERY_STAFF_TOKEN_HEADER]: `Bearer ${input.staffAccessToken}`,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: JSON.stringify(request.data),
          cache: 'no-store',
          redirect: 'error',
          signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
        });
      } catch {
        return { outcome: 'unavailable', error: 'transport' };
      }
      if (response.status === 200) {
        const answer = ClearCredentialRecoveryAnswerSchema.safeParse(
          await response.json().catch(() => null)
        );
        // A malformed or mismatched success proves nothing was confirmed for this account.
        if (!answer.success || answer.data.subject !== request.data.subject) {
          return { outcome: 'unavailable', error: 'unconfirmed' };
        }
        return { outcome: 'cleared', answer: answer.data };
      }
      const body = ErrorBodySchema.safeParse(await response.json().catch(() => null));
      const error = body.success ? body.data.error : 'refused';
      if (response.status === 503) {
        // A store failure or a failed feed publish: a retry is safe, but it is never the floor.
        return { outcome: 'unavailable', error };
      }
      if (REFUSAL_STATUSES.has(response.status)) {
        if (error === UTS_RECOVERY_CLEAR_BLOCK_TOO_RECENT) {
          const retry = ClearCredentialRecoveryRefusalSchema.safeParse(
            body.success ? body.data : {}
          );
          return {
            outcome: 'block_too_recent',
            retryAfterSeconds: retry.success
              ? (retry.data.retry_after_seconds ?? DEFAULT_RETRY_SECONDS)
              : DEFAULT_RETRY_SECONDS,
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
