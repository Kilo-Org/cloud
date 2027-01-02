import { timingSafeEqual } from '@kilocode/encryption';
import { cloudAgentSandboxIdSchema } from '@kilocode/session-ingest-contracts';
import jwt from 'jsonwebtoken';
import { z } from 'zod';

const CREDENTIAL_BYTES = 32;
const PRESENTED_CREDENTIAL_MAX_CHARS = 256;
const encoder = new TextEncoder();
const LAUNCH_AUDIENCE = 'cloud-agent-control-wrapper-launch';
export const CREDENTIAL_HEX_SCHEMA = z.string().regex(/^[a-f0-9]{64}$/);

type SignedCredential = { type: string; aud: string };

export function createSignedCredentialCodec<TCredential extends SignedCredential>(
  schema: z.ZodType<TCredential>,
  type: TCredential['type'],
  audience: TCredential['aud'],
  maxChars = 2048
) {
  const mint = (claims: Omit<TCredential, 'type' | 'aud'>, signingInput: string): string =>
    jwt.sign(schema.parse({ ...claims, type, aud: audience }), signingInput, {
      algorithm: 'HS384',
      noTimestamp: true,
    });
  const parseBearer = (authorization: string | null): string | null => {
    if (!authorization || authorization.length > maxChars + 7) return null;
    const match = /^Bearer (\S+)$/.exec(authorization);
    return match?.[1] && match[1].length <= maxChars ? match[1] : null;
  };
  const verify = (encoded: string, signingInput: string): TCredential | null => {
    if (encoded.length === 0 || encoded.length > maxChars) return null;
    try {
      const parsed = schema.safeParse(
        jwt.verify(encoded, signingInput, { algorithms: ['HS384', 'HS256'], audience })
      );
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  };
  return { mint, parseBearer, verify };
}

const launchCredentialSchema = z
  .object({
    type: z.literal('control_wrapper_launch'),
    aud: z.literal(LAUNCH_AUDIENCE),
    sandboxId: cloudAgentSandboxIdSchema,
    allocationId: z.uuid(),
    credential: CREDENTIAL_HEX_SCHEMA,
  })
  .strict();

const launchCredentialCodec = createSignedCredentialCodec(
  launchCredentialSchema,
  'control_wrapper_launch',
  LAUNCH_AUDIENCE
);

export const mintSandboxLaunchCredential = launchCredentialCodec.mint;
export const parseSandboxLaunchBearer = launchCredentialCodec.parseBearer;
export const verifySandboxLaunchCredential = launchCredentialCodec.verify;

export function generateSandboxCredential(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(CREDENTIAL_BYTES));
  return bytesToHex(bytes);
}

export async function hashSandboxCredential(credential: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(credential));
  return bytesToHex(new Uint8Array(digest));
}

export async function sandboxCredentialMatchesHash(
  credential: string,
  expectedHash: string
): Promise<boolean> {
  if (credential.length === 0 || credential.length > PRESENTED_CREDENTIAL_MAX_CHARS) {
    return false;
  }
  const presentedHash = await hashSandboxCredential(credential);
  return timingSafeEqual(presentedHash, expectedHash);
}

export function parseBearerCredential(authorization: string | null): string | null {
  if (authorization === null) return null;
  const match = /^Bearer\s+(\S+)$/.exec(authorization);
  if (!match) return null;
  const credential = match[1];
  if (!credential || credential.length > PRESENTED_CREDENTIAL_MAX_CHARS) return null;
  return credential;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}
