import {
  RUNTIME_CREDENTIAL_PROXY_AUDIENCE,
  STS_UTS_RUNTIME_HANDLE_ISSUE,
  STS_UTS_RUNTIME_HANDLE_VERIFY,
} from '@kilocode/sts-contracts/service-names';
import { z } from 'zod';
import { SandboxResourceIdSchema, SandboxSessionKeySchema } from './sandbox';

export const UTS_RUNTIME_HANDLE_PATH = '/internal/runtime-handles';
export const UTS_RUNTIME_HANDLE_VERIFY_PATH = '/internal/runtime-handles/verify';
export const UTS_RUNTIME_HANDLE_ISSUE_SCOPE = STS_UTS_RUNTIME_HANDLE_ISSUE.scope;
export const UTS_RUNTIME_HANDLE_VERIFY_SCOPE = STS_UTS_RUNTIME_HANDLE_VERIFY.scope;
export const UTS_RUNTIME_HANDLE_AUDIENCE = RUNTIME_CREDENTIAL_PROXY_AUDIENCE;
export const UTS_RUNTIME_HANDLE_TYP = 'uts-runtime-handle';
export const UTS_RUNTIME_HANDLE_ALG = 'UTS-opaque';

const Id = z.string().min(1).max(256);
const Epoch = z.number().int().positive();
const Value = z.string().min(1).max(4096);

export const RuntimeHandleControlFenceSchema = z.strictObject({
  plane: z.literal('control'),
  providerInstanceId: Id,
  wrapperInstanceId: Id,
  connectionId: Id,
  connectionOrdinal: z.number().int().nonnegative(),
});

export const RuntimeHandleFenceSchema = z.discriminatedUnion('plane', [
  z.strictObject({
    plane: z.literal('legacy'),
    instanceGeneration: z.number().int().nonnegative(),
  }),
  RuntimeHandleControlFenceSchema,
]);

export const RuntimeHandleBindingSchema = z.strictObject({
  grantId: z.uuid(),
  sessionId: SandboxResourceIdSchema,
  /**
   * The sandbox grant's reserved session key, `<sessionId>:<generation>` with this binding's own
   * `sessionId`. UTS issues a handle only for the grant with exactly this key, authorization and
   * allocation; without it, or with another session's key, none matches.
   */
  sandboxSessionKey: SandboxSessionKeySchema.optional(),
  authorizationId: SandboxResourceIdSchema,
  allocationId: SandboxResourceIdSchema,
  kiloSessionId: Id,
  nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  mode: z.enum(['direct', 'contained']),
  fence: RuntimeHandleFenceSchema,
  iat: Epoch,
  exp: Epoch,
});
export type RuntimeHandleBinding = z.infer<typeof RuntimeHandleBindingSchema>;

export const RuntimeHandleIssueSchema = z.strictObject({
  binding: RuntimeHandleBindingSchema,
  previous: Value.optional(),
});

export const RuntimeHandleClaimsSchema = RuntimeHandleBindingSchema.extend({
  aud: z.literal(UTS_RUNTIME_HANDLE_AUDIENCE),
  userId: Id,
  orgId: z.uuid().optional(),
});

export const RuntimeHandleIssueResultSchema = z.strictObject({ credential: Value });
/**
 * Verifies a runtime handle credential.
 *
 * When `expiryOnly` is omitted, verification is full: the stored handle secret and its canonical
 * projection must match, and UTS enforces handle expiry, sandbox-grant expiry and active status,
 * an active non-revoked subject account, and—for organization handles—active membership, the SSO
 * policy, and authority-fence checks.
 */
export const RuntimeHandleVerifySchema = z.strictObject({
  credential: Value,
  /**
   * When set to `true`, verifies only that `credential` matches a stored runtime-handle row and
   * its canonical projection, while still returning the full `RuntimeHandleClaims` payload.
   *
   * This bypasses every liveness and authorization check: handle expiry, sandbox-grant expiry and
   * active status, account active status and subject revocation cut-off, organization membership,
   * organization SSO requirement, and authority-fence checks.
   *
   * Security invariant: `expiryOnly: true` is strictly for expiry diagnosis (such as
   * distinguishing a genuinely issued expired handle from an unknown or forged value via `exp`)
   * and must never be used for authentication, authorization, or access decisions.
   */
  expiryOnly: z.literal(true).optional(),
});
export type RuntimeHandleClaims = z.infer<typeof RuntimeHandleClaimsSchema>;

/**
 * Whether a verified runtime-handle claim matches an expected control-plane fence.
 * The expected fence may omit `connectionOrdinal` for legacy local fences, in which
 * case matching keeps the previous identity-only behavior; when present it must match.
 */
export function runtimeHandleClaimsMatchControlFence(
  claims: Pick<RuntimeHandleClaims, 'allocationId' | 'fence'>,
  fence: {
    allocationId: string;
    providerInstanceId: string;
    wrapperInstanceId: string;
    connectionId: string;
    connectionOrdinal?: number;
  }
): boolean {
  if (claims.allocationId !== fence.allocationId) return false;
  const issued = claims.fence;
  return (
    issued.plane === 'control' &&
    issued.connectionId === fence.connectionId &&
    issued.providerInstanceId === fence.providerInstanceId &&
    issued.wrapperInstanceId === fence.wrapperInstanceId &&
    (fence.connectionOrdinal === undefined || issued.connectionOrdinal === fence.connectionOrdinal)
  );
}
