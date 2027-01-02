import jwt from 'jsonwebtoken';
import { z } from 'zod';
import {
  CONTROL_LOG_GRANT_AUDIENCE,
  CONTROL_LOG_GRANT_SECONDS,
  SANDBOX_TRANSFER_GRANT_AUDIENCE,
  SANDBOX_TRANSFER_GRANT_SECONDS,
  controlLogIdentitySchema,
  sandboxTransferScopeSchema,
  sandboxTransferScopes,
  type ControlLogIdentity,
  type SandboxTransferScope,
} from '../shared/control-diagnostics.js';

const maximumAuthorizationLength = 4096;

const transferGrantSchema = z
  .object({
    type: z.literal('sandbox_transfer'),
    aud: z.literal(SANDBOX_TRANSFER_GRANT_AUDIENCE),
    identity: controlLogIdentitySchema,
    scopes: z.array(sandboxTransferScopeSchema).min(1).max(sandboxTransferScopes.length),
    iat: z.number().int().nonnegative(),
    exp: z.number().int().nonnegative(),
  })
  .strict();

const legacyGrantSchema = z
  .object({
    type: z.literal('control_log_upload'),
    aud: z.literal(CONTROL_LOG_GRANT_AUDIENCE),
    identity: controlLogIdentitySchema,
    iat: z.number().int().nonnegative(),
    exp: z.number().int().nonnegative(),
  })
  .strict();

const grantSchema = z.union([transferGrantSchema, legacyGrantSchema]);

type VerifiedGrant = z.infer<typeof grantSchema>;

export type SandboxTransferGrant = {
  identity: ControlLogIdentity;
  scopes: readonly SandboxTransferScope[];
  expiresAt: number;
};

export type MintedSandboxTransferGrant = {
  grant: string;
  expiresAt: number;
};

export function mintSandboxTransferGrant(
  identity: ControlLogIdentity,
  scopes: readonly SandboxTransferScope[],
  secret: string
): MintedSandboxTransferGrant {
  const grant = jwt.sign(
    {
      type: 'sandbox_transfer',
      identity: controlLogIdentitySchema.parse(identity),
      scopes: z
        .array(sandboxTransferScopeSchema)
        .min(1)
        .max(sandboxTransferScopes.length)
        .parse(scopes),
    },
    secret,
    {
      algorithm: 'HS384',
      audience: SANDBOX_TRANSFER_GRANT_AUDIENCE,
      expiresIn: SANDBOX_TRANSFER_GRANT_SECONDS,
    }
  );
  const decoded = jwt.decode(grant) as { exp?: unknown } | null;
  const expiresAt =
    typeof decoded?.exp === 'number'
      ? decoded.exp * 1000
      : Date.now() + SANDBOX_TRANSFER_GRANT_SECONDS * 1000;
  return { grant, expiresAt };
}

function verifyGrant(
  authorization: string | null,
  secret: string | null
): VerifiedGrant | undefined {
  if (!secret || !authorization || authorization.length > maximumAuthorizationLength)
    return undefined;
  const match = /^Bearer (\S+)$/.exec(authorization);
  if (!match) return undefined;
  try {
    const parsed = grantSchema.safeParse(
      jwt.verify(match[1], secret, { algorithms: ['HS384', 'HS256'] })
    );
    if (!parsed.success) return undefined;
    const { iat, exp } = parsed.data;
    const maximumLifetime =
      parsed.data.type === 'sandbox_transfer'
        ? SANDBOX_TRANSFER_GRANT_SECONDS
        : CONTROL_LOG_GRANT_SECONDS;
    if (exp <= iat || exp - iat > maximumLifetime || iat > Date.now() / 1000 + 30) {
      return undefined;
    }
    return parsed.data;
  } catch {
    return undefined;
  }
}

function toTransferGrant(grant: VerifiedGrant): SandboxTransferGrant | undefined {
  if (grant.type !== 'sandbox_transfer') return undefined;
  return { identity: grant.identity, scopes: grant.scopes, expiresAt: grant.exp * 1000 };
}

export function validateSandboxTransferGrant(
  authorization: string | null,
  secret: string | null
): SandboxTransferGrant | undefined {
  const grant = verifyGrant(authorization, secret);
  return grant ? toTransferGrant(grant) : undefined;
}

/**
 * Validates a transfer grant, or a legacy control log grant when explicitly
 * opted in, in a single verification pass.
 */
export function validateSandboxTransferAuthorization(
  authorization: string | null,
  secret: string | null,
  options: { allowLegacyControlLogGrant?: boolean } = {}
): SandboxTransferGrant | undefined {
  const grant = verifyGrant(authorization, secret);
  if (!grant) return undefined;
  if (grant.type === 'sandbox_transfer') return toTransferGrant(grant);
  if (!options.allowLegacyControlLogGrant) return undefined;
  return { identity: grant.identity, scopes: ['logs'], expiresAt: grant.exp * 1000 };
}

/**
 * Grants minted before the transfer channel existed. Log routes accept them
 * until older wrapper releases age out; artifact routes never do.
 */
export function mintControlLogUploadGrant(identity: ControlLogIdentity, secret: string): string {
  return jwt.sign(
    { type: 'control_log_upload', identity: controlLogIdentitySchema.parse(identity) },
    secret,
    {
      algorithm: 'HS384',
      audience: CONTROL_LOG_GRANT_AUDIENCE,
      expiresIn: CONTROL_LOG_GRANT_SECONDS,
    }
  );
}

export function validateControlLogUploadGrant(
  authorization: string | null,
  secret: string | null
): ControlLogIdentity | undefined {
  const grant = verifyGrant(authorization, secret);
  return grant?.type === 'control_log_upload' ? grant.identity : undefined;
}
