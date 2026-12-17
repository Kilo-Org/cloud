import 'server-only';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';

export const AFTER_SIGN_IN_ATTRIBUTION_PROOF_COOKIE = 'kilo-after-sign-in-attribution-proof';
export const AFTER_SIGN_IN_ATTRIBUTION_PROOF_TTL_SECONDS = 10 * 60;
const AFTER_SIGN_IN_PATH = '/users/after-sign-in';
const MAX_TOKEN_LENGTH = 2048;

type ProofPayload = {
  v: 1;
  u: string;
  t: string;
  e: number;
};

type ProofScope = {
  userId: string | null;
};

const proofScope = new AsyncLocalStorage<ProofScope>();

export function runWithAfterSignInAttributionProofScope<T>(handler: () => Promise<T>): Promise<T> {
  return proofScope.run({ userId: null }, handler);
}

export function claimAfterSignInAttributionProofUser(userId: string): void {
  const scope = proofScope.getStore();
  if (scope !== undefined && scope.userId === null) {
    scope.userId = userId;
  }
}

export function claimedAfterSignInAttributionProofUser(): string | null {
  return proofScope.getStore()?.userId ?? null;
}

/**
 * Canonicalizes the only destination an attribution proof may authorize: the
 * exact `/users/after-sign-in` path with its query parameters in a stable order.
 * Any other path, or any added/removed/changed parameter, produces a different
 * canonical target.
 */
export function canonicalAfterSignInAttributionTarget(input: string | URL): string | null {
  let pathname: string;
  let searchParams: URLSearchParams;
  if (input instanceof URL) {
    pathname = input.pathname;
    searchParams = input.searchParams;
  } else {
    const hashIndex = input.indexOf('#');
    const withoutFragment = hashIndex === -1 ? input : input.slice(0, hashIndex);
    if (withoutFragment.startsWith('/')) {
      if (withoutFragment.startsWith('//')) return null;
      const queryIndex = withoutFragment.indexOf('?');
      pathname = queryIndex === -1 ? withoutFragment : withoutFragment.slice(0, queryIndex);
      searchParams = new URLSearchParams(
        queryIndex === -1 ? '' : withoutFragment.slice(queryIndex + 1)
      );
    } else {
      let url: URL;
      try {
        url = new URL(input);
      } catch {
        return null;
      }
      pathname = url.pathname;
      searchParams = url.searchParams;
    }
  }
  if (pathname !== AFTER_SIGN_IN_PATH) return null;
  const entries = [...searchParams.entries()].sort(
    ([leftKey, leftValue], [rightKey, rightValue]) => {
      if (leftKey !== rightKey) return leftKey < rightKey ? -1 : 1;
      if (leftValue !== rightValue) return leftValue < rightValue ? -1 : 1;
      return 0;
    }
  );
  const params = new URLSearchParams();
  for (const [key, value] of entries) {
    params.append(key, value);
  }
  const query = params.toString();
  return query ? `${pathname}?${query}` : pathname;
}

function targetDigest(target: string): string {
  return createHash('sha256').update(target).digest('base64url');
}

function signature(encodedPayload: string, secret: string): Buffer {
  return createHmac('sha256', secret).update(encodedPayload).digest();
}

export function signAfterSignInAttributionProof(params: {
  userId: string;
  target: string | URL;
  secret: string;
  now?: number;
}): string | null {
  if (!params.userId || !params.secret) return null;
  const canonicalTarget = canonicalAfterSignInAttributionTarget(params.target);
  if (canonicalTarget === null) return null;
  const nowSeconds = Math.floor((params.now ?? Date.now()) / 1000);
  const payload: ProofPayload = {
    v: 1,
    u: params.userId,
    t: targetDigest(canonicalTarget),
    e: nowSeconds + AFTER_SIGN_IN_ATTRIBUTION_PROOF_TTL_SECONDS,
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${encodedPayload}.${signature(encodedPayload, params.secret).toString('base64url')}`;
}

export function verifyAfterSignInAttributionProof(params: {
  token: string | null | undefined;
  userId: string;
  requestUrl: string | URL;
  secret: string;
  now?: number;
}): boolean {
  try {
    const { token, userId, secret } = params;
    if (!token || !userId || !secret || token.length > MAX_TOKEN_LENGTH) return false;
    const segments = token.split('.');
    if (segments.length !== 2) return false;
    const [encodedPayload, encodedSignature] = segments;
    if (!encodedPayload || !encodedSignature) return false;
    const providedSignature = Buffer.from(encodedSignature, 'base64url');
    const expectedSignature = signature(encodedPayload, secret);
    if (
      providedSignature.length !== expectedSignature.length ||
      !timingSafeEqual(providedSignature, expectedSignature)
    ) {
      return false;
    }
    const payload = JSON.parse(
      Buffer.from(encodedPayload, 'base64url').toString('utf8')
    ) as Partial<ProofPayload> | null;
    if (
      payload === null ||
      typeof payload !== 'object' ||
      payload.v !== 1 ||
      typeof payload.u !== 'string' ||
      typeof payload.t !== 'string' ||
      typeof payload.e !== 'number' ||
      !Number.isInteger(payload.e)
    ) {
      return false;
    }
    if (payload.u !== userId) return false;
    const nowSeconds = Math.floor((params.now ?? Date.now()) / 1000);
    if (payload.e <= nowSeconds) return false;
    const canonicalTarget = canonicalAfterSignInAttributionTarget(params.requestUrl);
    if (canonicalTarget === null) return false;
    return payload.t === targetDigest(canonicalTarget);
  } catch {
    return false;
  }
}

export async function signCurrentAfterSignInAttributionProof(params: {
  userId: string;
  target: string | URL;
  now?: number;
}): Promise<string | null> {
  try {
    const secret = await readNextAuthSecret();
    return signAfterSignInAttributionProof({ ...params, secret });
  } catch {
    return null;
  }
}

export async function verifyAfterSignInAttributionProofForRequest(params: {
  token: string | null | undefined;
  userId: string;
  requestUrl: string | URL;
  now?: number;
}): Promise<boolean> {
  try {
    const secret = await readNextAuthSecret();
    return verifyAfterSignInAttributionProof({ ...params, secret });
  } catch {
    return false;
  }
}

function serializeProofCookie(value: string, maxAge: number, secure: boolean): string {
  return [
    `${AFTER_SIGN_IN_ATTRIBUTION_PROOF_COOKIE}=${value}`,
    'Path=/',
    `Max-Age=${maxAge}`,
    'HttpOnly',
    'SameSite=Lax',
    ...(secure ? ['Secure'] : []),
  ].join('; ');
}

export async function createAfterSignInAttributionProofCookie(params: {
  userId: string;
  destination: string | URL;
  secure: boolean;
  now?: number;
}): Promise<string | null> {
  if (canonicalAfterSignInAttributionTarget(params.destination) === null) return null;
  const token = await signCurrentAfterSignInAttributionProof({
    userId: params.userId,
    target: params.destination,
    now: params.now,
  });
  if (token === null) return null;
  return serializeProofCookie(token, AFTER_SIGN_IN_ATTRIBUTION_PROOF_TTL_SECONDS, params.secure);
}

export function clearAfterSignInAttributionProofCookie(secure: boolean): string {
  return serializeProofCookie('', 0, secure);
}
