import 'server-only';
import { STS_UTS_RECOVERY_CLEAR } from '@kilocode/sts-contracts';
import {
  ClearCredentialRecoveryAnswerSchema,
  ClearCredentialRecoveryRequestSchema,
  UTS_ENDPOINTS,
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
 * `X-Uts-Staff-Authorization`, minted from their live browser session after a passkey step-up,
 * which proves a named staff account approved.
 *
 * The body is the route's exact contract (`ClearCredentialRecoveryRequestSchema`): the account and
 * the app's own authority version for it. The operator's free-text reason stays in the Web admin
 * audit row; UTS records its own audit row naming the operator and the session.
 */
export type ClearUtsCredentialRecoveryResult =
  | { outcome: 'cleared'; answer: ClearCredentialRecoveryAnswer }
  | { outcome: 'refused'; error: string; httpStatus: number }
  | { outcome: 'retry_later'; error: string; retryAfterSeconds: number }
  | { outcome: 'unavailable' };

export type UtsCredentialRecoveryOperator = {
  clearCredentialRecovery(input: {
    subject: string;
    sourceVersion: number;
    staffAccessToken: string;
  }): Promise<ClearUtsCredentialRecoveryResult>;
};

const ErrorBodySchema = z.object({ error: z.string().regex(/^[a-z_]{1,64}$/) });
const CALL_TIMEOUT_MS = 8_000;
/** Clean refusals the operator can act on; every other status is a retryable unavailability. */
const REFUSAL_STATUSES = new Set([400, 401, 403, 404, 409]);
/** The wait a block's 60-second floor needs, when the refusal names no other. */
const DEFAULT_RETRY_SECONDS = 60;

function retryAfterSeconds(header: string | null): number {
  return header !== null && /^\d{1,6}$/.test(header) ? Number(header) : DEFAULT_RETRY_SECONDS;
}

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
      });
      if (!request.success) {
        return { outcome: 'refused', error: 'invalid_request', httpStatus: 400 };
      }
      let serviceToken: string;
      try {
        serviceToken = await mintServiceToken();
      } catch {
        return { outcome: 'unavailable' };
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
        return { outcome: 'unavailable' };
      }
      if (response.status === 200) {
        const answer = ClearCredentialRecoveryAnswerSchema.safeParse(
          await response.json().catch(() => null)
        );
        // A malformed or mismatched success proves nothing was confirmed for this account.
        if (!answer.success || answer.data.subject !== request.data.subject) {
          return { outcome: 'unavailable' };
        }
        return { outcome: 'cleared', answer: answer.data };
      }
      const retry = retryAfterSeconds(response.headers.get('retry-after'));
      if (response.status === 503) {
        const body = ErrorBodySchema.safeParse(await response.json().catch(() => null));
        return {
          outcome: 'retry_later',
          error: body.success ? body.data.error : 'temporarily_unavailable',
          retryAfterSeconds: retry,
        };
      }
      if (REFUSAL_STATUSES.has(response.status)) {
        const body = ErrorBodySchema.safeParse(await response.json().catch(() => null));
        return {
          outcome: 'refused',
          error: body.success ? body.data.error : 'refused',
          httpStatus: response.status,
        };
      }
      return { outcome: 'unavailable' };
    },
  };
}

/** The production operator: only the production `web` workload holds the STS grant. */
export const utsCredentialRecoveryOperator: UtsCredentialRecoveryOperator =
  createUtsCredentialRecoveryOperator({
    mintServiceToken: () => stsServiceToken('production', STS_UTS_RECOVERY_CLEAR),
  });
