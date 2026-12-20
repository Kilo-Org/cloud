import { UTS_TICKET_SCOPE_MAPPING } from '@kilocode/uts-contracts';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { previewTargetSchema } from './shared/preview-target.js';
import { AGENT_SANDBOX_PROVIDERS } from './shared/sandbox-provider.js';

const previewCredentialSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('access_token'),
      sid: z.string().min(1),
      issuedAt: z.number().int().positive(),
      kid: z.string().min(1),
      exp: z.number().int().positive(),
      amr: z.array(z.string()).optional(),
      /** The Kilo organization the credential binds, when it binds one. */
      org: z.string().min(1).max(128).optional(),
      /** The WorkOS organization the credential signed through (`sso_org`). */
      sso_org: z.string().min(1).max(255).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('pat'),
      patId: z.string().min(1),
      exp: z.number().int().positive(),
      /** The WorkOS organization verified when this PAT was minted under SSO. */
      ssoOrg: z.string().min(1).max(255).optional(),
    })
    .strict(),
]);
export type PreviewCredential = z.infer<typeof previewCredentialSchema>;

/**
 * The claims an entry ticket carries. The parse keeps only the declared
 * fields, so declare a claim here before reading it.
 */
const streamTicketPayloadSchema = z.object({
  type: z.literal('stream_ticket'),
  exp: z.number(),
  iat: z.number().int().positive().optional(),
  aud: z.string().optional(),
  purpose: z.enum(['stream', 'preview']).optional(),
  userId: z.string().optional(),
  kiloSessionId: z.string().optional(),
  cloudAgentSessionId: z.string().optional(),
  sessionId: z.string().optional(),
  worktreeId: z.string().optional(),
  organizationId: z.string().optional(),
  port: z.number().optional(),
  nonce: z.string().optional(),
  utsGrantId: z.uuid().optional(),
  utsGrantIssuedAt: z.number().int().positive().optional(),
  utsGrantExpiresAt: z.number().int().positive().optional(),
  utsGrantKid: z.string().min(1).optional(),
  allocationGeneration: z.string().optional(),
  credential: previewCredentialSchema.optional(),
});

type StreamTicketPayload = z.infer<typeof streamTicketPayloadSchema>;

export const STREAM_TICKET_AUDIENCE = UTS_TICKET_SCOPE_MAPPING['cloud-agent-next:stream'].audience;
export const PREVIEW_TICKET_AUDIENCE =
  UTS_TICKET_SCOPE_MAPPING['cloud-agent-next:preview'].audience;
export const PREVIEW_SESSION_AUDIENCE = 'cloud-agent-preview-session';

/** The claims an entry ticket carries: who may open which target on which port. */
const previewEntryClaimsSchema = z.intersection(
  z.object({
    userId: z.string().min(1),
    port: z.number().int(),
    organizationId: z.string().optional(),
    allocationGeneration: z.string().min(1).optional(),
    credential: previewCredentialSchema.optional(),
  }),
  previewTargetSchema
);

export type PreviewEntryClaims = z.infer<typeof previewEntryClaimsSchema>;

/**
 * A minted preview cookie is bound to the exact allocation it was opened
 * against. The shared target is mutually exclusive, so a token cannot name both
 * a worktree and a session.
 */
const previewClaimsSchema = z.intersection(
  previewEntryClaimsSchema,
  z.object({
    provider: z.enum(AGENT_SANDBOX_PROVIDERS),
    logicalSandboxId: z.string().min(1),
    allocationRef: z.string().min(1),
  })
);

export type PreviewClaims = z.infer<typeof previewClaimsSchema>;

/** A preview token must expire; `jwt.verify` accepts a token without `exp`. */
const previewTokenPayloadSchema = z.intersection(
  previewClaimsSchema,
  z.object({ exp: z.number() })
);

export type SecretBinding = string | { get(): Promise<string> };

export async function resolveSecret(
  secret: SecretBinding | null | undefined
): Promise<string | null> {
  if (!secret) {
    return null;
  }
  if (typeof secret === 'string') {
    return secret;
  }

  try {
    return await secret.get();
  } catch {
    return null;
  }
}

/**
 * `jsonwebtoken` reports every verification failure as a `JsonWebTokenError`
 * whose message names the check that failed. Report each cause separately so
 * the Worker log counts a malformed ticket apart from a forged one.
 */
function streamTicketRejection(error: unknown): string {
  if (error instanceof jwt.TokenExpiredError) {
    return 'Ticket expired';
  }
  if (error instanceof jwt.NotBeforeError) {
    return 'Ticket not active';
  }
  // A token with a `typ: JWT` header and a payload that is not JSON makes the
  // decoder throw a SyntaxError before jsonwebtoken can classify it.
  if (error instanceof SyntaxError) {
    return 'Ticket malformed';
  }
  if (error instanceof jwt.JsonWebTokenError) {
    switch (error.message) {
      // A value that is not a usable JWT. `jwt signature is required` means the
      // ticket was clipped after the second dot: three parts, no signature.
      case 'jwt malformed':
      case 'invalid token':
      case 'jwt signature is required':
        return 'Ticket malformed';
      case 'invalid algorithm':
        return 'Invalid ticket algorithm';
      case 'invalid signature':
        return 'Invalid ticket signature';
      default:
        return 'Invalid ticket';
    }
  }
  return 'Ticket validation failed';
}

/** One secret, or several to try in order (dedicated first, legacy fallback last). */
export type VerificationSecrets =
  | string
  | null
  | undefined
  | readonly (string | null | undefined)[];

function verificationSecretList(secrets: VerificationSecrets): string[] {
  const list = Array.isArray(secrets) ? secrets : [secrets];
  return list.filter(
    (secret, index): secret is string =>
      typeof secret === 'string' && secret.length > 0 && list.indexOf(secret) === index
  );
}

export function validateStreamTicket(
  ticket: string | null,
  secret: VerificationSecrets,
  expectedAudience: string
): { success: true; payload: StreamTicketPayload } | { success: false; error: string } {
  if (!ticket) {
    return { success: false, error: 'Missing stream ticket' };
  }
  const secrets = verificationSecretList(secret);
  if (secrets.length === 0) {
    return { success: false, error: 'NEXTAUTH_SECRET is not configured on the worker' };
  }

  let firstError: string | undefined;
  let nonSignatureError: string | undefined;
  for (const candidate of secrets) {
    try {
      const verified: unknown = jwt.verify(ticket, candidate, {
        algorithms: ['HS256'],
      });

      const parsed = streamTicketPayloadSchema.safeParse(verified);
      if (!parsed.success) {
        return { success: false, error: 'Invalid ticket payload' };
      }

      if (parsed.data.aud !== expectedAudience) {
        return { success: false, error: 'Invalid ticket audience' };
      }

      return { success: true, payload: parsed.data };
    } catch (error) {
      const rejection = streamTicketRejection(error);
      firstError ??= rejection;
      if (rejection !== 'Invalid ticket signature') nonSignatureError ??= rejection;
    }
  }
  // A token signed with the legacy secret reports "expired", not the dedicated secret's
  // signature mismatch; a wrong-secret token reports the signature failure.
  const error = nonSignatureError ?? firstError ?? 'Ticket validation failed';
  return { success: false, error };
}

export const PREVIEW_SESSION_LIFETIME_SECONDS = 3600;

export function previewSessionExpirySeconds(
  claims: Pick<PreviewClaims, 'credential'>,
  nowSeconds = Math.floor(Date.now() / 1000)
): number {
  const defaultExp = nowSeconds + PREVIEW_SESSION_LIFETIME_SECONDS;
  return claims.credential !== undefined ? Math.min(defaultExp, claims.credential.exp) : defaultExp;
}

export function mintPreviewSessionToken(
  claims: PreviewClaims,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000)
): string {
  const exp = previewSessionExpirySeconds(claims, nowSeconds);
  return jwt.sign({ ...claims, type: 'preview_session', exp }, secret, {
    algorithm: 'HS256',
    noTimestamp: true,
    audience: PREVIEW_SESSION_AUDIENCE,
  });
}

export type PreviewTokenValidation =
  | { success: true; claims: PreviewClaims; expiresAt: number }
  | { success: false; error: string };

const INVALID_PREVIEW_CLAIMS = { success: false, error: 'Invalid preview claims' } as const;

/** The object strips every other field, so `aud`, `exp` and `type` never reach the claims. */
function previewClaimsFrom(payload: unknown): PreviewTokenValidation {
  const parsed = previewTokenPayloadSchema.safeParse(payload);
  if (!parsed.success) return INVALID_PREVIEW_CLAIMS;
  const { exp, ...claims } = parsed.data;
  return { success: true, claims, expiresAt: exp };
}

export type PreviewEntryTicketValidation =
  | { success: true; claims: PreviewEntryClaims; nonce: string; expiresAtMs: number }
  | { success: false; error: string };

/** The entry carries the single-use `nonce` and its expiry apart from the claims. */
const previewEntryTicketSchema = z.intersection(
  previewEntryClaimsSchema,
  z.object({ exp: z.number(), nonce: z.string().min(1) })
);

/** The 60-second entry ticket the web app mints (a `stream_ticket` with purpose `preview`). */
export function validatePreviewEntryTicket(
  ticket: string | null,
  secret: VerificationSecrets
): PreviewEntryTicketValidation {
  const validated = validateStreamTicket(ticket, secret, PREVIEW_TICKET_AUDIENCE);
  if (!validated.success) return validated;
  if (validated.payload.purpose !== 'preview') {
    return { success: false, error: 'Invalid ticket purpose' };
  }
  const parsed = previewEntryTicketSchema.safeParse(validated.payload);
  if (!parsed.success) return INVALID_PREVIEW_CLAIMS;
  const { exp, nonce, ...claims } = parsed.data;
  return { success: true, claims, nonce, expiresAtMs: exp * 1000 };
}

/** The host-bound session token the Worker sets as the preview cookie. */
export function validatePreviewSessionToken(
  token: string | null,
  secret: VerificationSecrets
): PreviewTokenValidation {
  if (!token) return { success: false, error: 'Missing preview session' };
  const secrets = verificationSecretList(secret);
  if (secrets.length === 0) {
    return { success: false, error: 'NEXTAUTH_SECRET is not configured on the worker' };
  }
  let expired = false;
  for (const candidate of secrets) {
    let payload: string | jwt.JwtPayload;
    try {
      payload = jwt.verify(token, candidate, {
        algorithms: ['HS256'],
        audience: PREVIEW_SESSION_AUDIENCE,
      });
    } catch (error) {
      if (error instanceof jwt.TokenExpiredError) expired = true;
      continue;
    }
    if (typeof payload === 'string' || payload.type !== 'preview_session') {
      return { success: false, error: 'Invalid preview session type' };
    }
    return previewClaimsFrom(payload);
  }
  return expired
    ? { success: false, error: 'Preview session expired' }
    : { success: false, error: 'Invalid preview session' };
}
