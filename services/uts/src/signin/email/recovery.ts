import { UtsOAuthProviderSchema } from '@kilocode/uts-contracts';
import { Buffer } from 'node:buffer';
import { z } from 'zod';
import { base64url, sha256 } from '../../token/credentials';
import { openContinuation, sealContinuation } from '../continuation-seal';
import { uniqueCookie } from '../cookies';
import { ssoReturnPath } from '../device/continuation';

const PURPOSE = 'kilo-uts-mailbox-recovery-v1';
const PREFIX = '__Host-uts_recovery_';
const LIFETIME_SECONDS = 600;
const Hash = z.base64url().length(43);
const Claims = z.strictObject({
  accountId: z.string().min(1).max(256),
  provider: UtsOAuthProviderSchema,
  subject: z.string().min(1).max(1024),
  observedAt: z.iso.datetime(),
  stateHash: Hash,
  binderHash: Hash,
  returnToHash: Hash,
});

type Claims = z.infer<typeof Claims>;

function cookie(selector: string, value: string, age: number) {
  return `${PREFIX}${selector}=${value}; Path=/; Max-Age=${age}; Secure; HttpOnly; SameSite=Lax`;
}

const hash = async (value: string) => base64url(await sha256(value));
const returnHash = (value: string) => hash(ssoReturnPath(value));
const expires = (claims: Claims) => Date.parse(claims.observedAt) + LIFETIME_SECONDS * 1000;

export async function issueMailboxRecovery(
  key: Uint8Array,
  input: Omit<Claims, 'stateHash' | 'binderHash' | 'returnToHash'> & {
    stateHash: Uint8Array;
    binderHash: Uint8Array;
    returnTo: string;
  }
) {
  const { returnTo, stateHash, binderHash, ...identity } = input;
  const claims = Claims.safeParse({
    ...identity,
    stateHash: base64url(stateHash),
    binderHash: base64url(binderHash),
    returnToHash: await returnHash(returnTo),
  });
  if (!claims.success) return null;
  const sealed = await sealContinuation(key, PURPOSE, JSON.stringify(claims.data));
  if (sealed.length > 3800) return null;
  const selector = await hash(sealed);
  return { selector, cookie: cookie(selector, sealed, LIFETIME_SECONDS) };
}

export async function openMailboxRecovery(key: Uint8Array, sealed: string) {
  if (sealed.length > 3800 || !/^[A-Za-z0-9_-]+$/.test(sealed)) return null;
  const plain = await openContinuation(key, PURPOSE, sealed);
  if (plain === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(plain);
  } catch {
    return null;
  }
  const claims = Claims.safeParse(value);
  const now = Date.now();
  if (!claims.success || Date.parse(claims.data.observedAt) > now || expires(claims.data) <= now)
    return null;
  return claims.data;
}

export type RecoveryTransfer = {
  sealed: string;
  expiresAt: Date;
  provider: Claims['provider'];
  stateHash: Uint8Array;
  binderHash: Uint8Array;
};

export type RecoveryRead =
  | { kind: 'ordinary' }
  | { kind: 'invalid' }
  | { kind: 'bound'; selector: string; clearCookie: string; transfer: RecoveryTransfer };

export async function readMailboxRecovery(
  request: Request,
  values: readonly unknown[],
  key: Uint8Array,
  returnTo: string
): Promise<RecoveryRead> {
  if (values.length === 0) return { kind: 'ordinary' };
  const selector = Hash.safeParse(values[0]);
  if (values.length !== 1 || !selector.success) return { kind: 'invalid' };
  const sealed = uniqueCookie(request.headers.get('Cookie'), `${PREFIX}${selector.data}`);
  if (sealed === null || sealed.length > 3800 || (await hash(sealed)) !== selector.data)
    return { kind: 'invalid' };
  const claims = await openMailboxRecovery(key, sealed);
  if (!claims || (await returnHash(returnTo)) !== claims.returnToHash) return { kind: 'invalid' };
  return {
    kind: 'bound',
    selector: selector.data,
    clearCookie: cookie(selector.data, '', 0),
    transfer: {
      sealed,
      expiresAt: new Date(expires(claims)),
      provider: claims.provider,
      stateHash: Buffer.from(claims.stateHash, 'base64url'),
      binderHash: Buffer.from(claims.binderHash, 'base64url'),
    },
  };
}
