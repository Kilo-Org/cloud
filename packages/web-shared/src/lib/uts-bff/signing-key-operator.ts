import 'server-only';
import { STS_UTS_KEYS_REVOKE_KID } from '@kilocode/sts-contracts';
import {
  RevokeKidAnswerSchema,
  RevokeKidRequestSchema,
  UTS_ENDPOINTS,
  UTS_KEYS_REVOKE_KID_PATH,
  UTS_KEYS_STAFF_TOKEN_HEADER,
  type RevokeKidAnswer,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import { stsServiceToken } from '@kilocode/web-shared/lib/sts-service-tokens';

/**
 * The Web caller of the UTS emergency signing-key removal (`POST /internal/keys/revoke-kid`,
 * design 5.7). Neither credential alone can remove a production key: this call carries the
 * `web` workload's STS service token for `uts:keys.revoke-kid` in `Authorization`, which proves
 * the admin console asked, and the approving operator's own UTS access token for the same scope
 * in `X-Uts-Staff-Authorization`, minted from their live browser session after a passkey step-up,
 * which proves a named staff account approved.
 *
 * The request body is the route's exact contract (`RevokeKidRequestSchema`): only the `kid`.
 * The operator's free-text reason stays in the Web admin audit row; UTS records its own audit
 * row naming the operator's account and session from the staff token.
 */
export type RevokeUtsSigningKeyResult =
  | { outcome: 'revoked'; answer: RevokeKidAnswer }
  | { outcome: 'refused'; error: string; httpStatus: number }
  | { outcome: 'unavailable' };

export type UtsSigningKeyOperator = {
  revokeKid(input: { kid: string; staffAccessToken: string }): Promise<RevokeUtsSigningKeyResult>;
};

const ErrorBodySchema = z.object({ error: z.string().regex(/^[a-z_]{1,64}$/) });
const CALL_TIMEOUT_MS = 8_000;
/** Clean refusals the operator can act on; every other status is a retryable unavailability. */
const REFUSAL_STATUSES = new Set([400, 401, 403, 404]);

export function createUtsSigningKeyOperator({
  issuer = UTS_ENDPOINTS.production.issuer,
  mintServiceToken,
  fetchImpl = fetch,
}: {
  issuer?: string;
  mintServiceToken: () => Promise<string>;
  fetchImpl?: typeof fetch;
}): UtsSigningKeyOperator {
  return {
    async revokeKid(input) {
      const request = RevokeKidRequestSchema.safeParse({ kid: input.kid });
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
        response = await fetchImpl(`${issuer}${UTS_KEYS_REVOKE_KID_PATH}`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${serviceToken}`,
            [UTS_KEYS_STAFF_TOKEN_HEADER]: `Bearer ${input.staffAccessToken}`,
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
        const answer = RevokeKidAnswerSchema.safeParse(await response.json().catch(() => null));
        // A malformed or mismatched success proves nothing was confirmed for this key.
        if (!answer.success || answer.data.kid !== request.data.kid) {
          return { outcome: 'unavailable' };
        }
        return { outcome: 'revoked', answer: answer.data };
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
export const utsSigningKeyOperator: UtsSigningKeyOperator = createUtsSigningKeyOperator({
  mintServiceToken: () => stsServiceToken('production', STS_UTS_KEYS_REVOKE_KID),
});
