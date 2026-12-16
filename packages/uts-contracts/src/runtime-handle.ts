import {
  STS_UTS_RUNTIME_HANDLE_ISSUE,
  STS_UTS_RUNTIME_HANDLE_VERIFY,
} from '@kilocode/sts-contracts/service-names';
import { z } from 'zod';
import { SandboxSessionKeySchema } from './sandbox';

export const UTS_RUNTIME_HANDLE_PATH = '/internal/runtime-handles';
export const UTS_RUNTIME_HANDLE_VERIFY_PATH = '/internal/runtime-handles/verify';
export const UTS_RUNTIME_HANDLE_ISSUE_SCOPE = STS_UTS_RUNTIME_HANDLE_ISSUE.scope;
export const UTS_RUNTIME_HANDLE_VERIFY_SCOPE = STS_UTS_RUNTIME_HANDLE_VERIFY.scope;
export const UTS_RUNTIME_HANDLE_AUDIENCE = 'cloud-agent-next:runtime-credential-proxy';

const Id = z.string().min(1).max(256);
const Epoch = z.number().int().positive();
const Value = z.string().min(1).max(4096);

export const RuntimeHandleFenceSchema = z.discriminatedUnion('plane', [
  z.strictObject({
    plane: z.literal('legacy'),
    instanceGeneration: z.number().int().nonnegative(),
  }),
  z.strictObject({
    plane: z.literal('control'),
    providerInstanceId: Id,
    wrapperInstanceId: Id,
    connectionId: Id,
    connectionOrdinal: z.number().int().nonnegative(),
  }),
]);

export const RuntimeHandleBindingSchema = z.strictObject({
  grantId: z.uuid(),
  sessionId: Id,
  /**
   * The sandbox grant's reserved session key, `<sessionId>:<generation>` with this binding's own
   * `sessionId`. UTS issues a handle only for the grant with exactly this key, authorization and
   * allocation; without it, or with another session's key, none matches.
   */
  sandboxSessionKey: SandboxSessionKeySchema.optional(),
  authorizationId: z.uuid(),
  allocationId: Id,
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
export const RuntimeHandleVerifySchema = z.strictObject({
  credential: Value,
  expiryOnly: z.literal(true).optional(),
});
export type RuntimeHandleClaims = z.infer<typeof RuntimeHandleClaimsSchema>;
