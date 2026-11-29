import { request } from 'node:https';
import { Readable } from 'node:stream';
import { MIGRATION_PROXY_GITHUB_MINT_PROOF } from '@kilocode/sts-contracts';

const { appId, installationId, repositoryId, assertionLifetimeSeconds } =
  MIGRATION_PROXY_GITHUB_MINT_PROOF;
const MINT_URL = `https://api.github.com/app/installations/${installationId}/access_tokens`;
const MINT_BODY = JSON.stringify({
  repository_ids: [repositoryId],
  permissions: { contents: 'read' },
});
const GITHUB_IAT_BACKDATE_SECONDS = 60;
const CLOCK_SKEW_SECONDS = 5;
const MAX_REPLY_BYTES = 32 * 1024;
const MAX_TOKEN_LENGTH = 2048;
const MAX_EXPIRY_MS = (3600 + CLOCK_SKEW_SECONDS) * 1000;

export const MINT_PROOF_AUTHORIZATION_MAX_LENGTH = 4096;
export const MINT_PROOF_TIMEOUT_MS = 10_000;

type MintProofRequest = {
  method: 'POST';
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
};

type MintProofUpstream = { status: number; body: ReadableStream<Uint8Array> | null };

export type MintProofPost = (url: string, init: MintProofRequest) => Promise<MintProofUpstream>;

// A single HTTPS request, with no fetch-level retry or redirect handling.
export const postMintProof: MintProofPost = (url, { method, headers, body, signal }) => {
  const { promise, resolve, reject } = Promise.withResolvers<MintProofUpstream>();
  const outgoing = request(
    url,
    {
      method,
      headers: { ...headers, 'content-length': Buffer.byteLength(body) },
      signal,
      agent: false,
    },
    incoming => {
      const status = incoming.statusCode ?? 0;
      if (status !== 201) {
        incoming.destroy();
        resolve({ status, body: null });
        return;
      }
      resolve({
        status,
        body: Readable.toWeb(incoming, {
          strategy: new ByteLengthQueuingStrategy({ highWaterMark: MAX_REPLY_BYTES }),
        }),
      });
    }
  );
  outgoing.once('error', reject);
  outgoing.end(body);
  return promise;
};

function parseJwtPart(part: string): unknown {
  return JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/')));
}

// This is a shape and lifetime check. GitHub verifies the signature and App/installation binding.
export function isMintProofAssertion(
  authorization: string | null,
  now: number
): authorization is string {
  if (authorization === null || authorization.length > MINT_PROOF_AUTHORIZATION_MAX_LENGTH) {
    return false;
  }
  const jwt = /^Bearer ([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+$/.exec(authorization);
  if (jwt === null) return false;
  try {
    const header = parseJwtPart(jwt[1]);
    const claims = parseJwtPart(jwt[2]);
    if (
      typeof header !== 'object' ||
      header === null ||
      !('alg' in header) ||
      header.alg !== 'RS256' ||
      !('typ' in header) ||
      header.typ !== 'JWT' ||
      Object.keys(header).length !== 2 ||
      typeof claims !== 'object' ||
      claims === null ||
      !('iss' in claims) ||
      claims.iss !== appId ||
      !('iat' in claims) ||
      !('exp' in claims) ||
      Object.keys(claims).length !== 3
    ) {
      return false;
    }
    const { iat, exp } = claims;
    const nowSeconds = Math.floor(now / 1000);
    return (
      typeof iat === 'number' &&
      Number.isSafeInteger(iat) &&
      iat <= nowSeconds &&
      typeof exp === 'number' &&
      Number.isSafeInteger(exp) &&
      exp > nowSeconds &&
      exp <= nowSeconds + assertionLifetimeSeconds + CLOCK_SKEW_SECONDS &&
      exp - iat <= GITHUB_IAT_BACKDATE_SECONDS + assertionLifetimeSeconds
    );
  } catch {
    return false;
  }
}

async function readReply(body: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';
  let complete = false;
  try {
    signal.throwIfAborted();
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) {
        complete = true;
        signal.throwIfAborted();
        return JSON.parse(text + decoder.decode());
      }
      bytes += chunk.value.byteLength;
      if (bytes > MAX_REPLY_BYTES) throw new Error('mint_reply_too_large');
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    if (!complete) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

type MintProofReply = { token: string; expires_at: string };

function checkedReply(value: unknown, now: number): MintProofReply | null {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('repository_selection' in value) ||
    value.repository_selection !== 'selected' ||
    !('repositories' in value) ||
    !Array.isArray(value.repositories) ||
    value.repositories.length !== 1
  ) {
    return null;
  }
  const repository: unknown = value.repositories[0];
  if (
    typeof repository !== 'object' ||
    repository === null ||
    !('id' in repository) ||
    repository.id !== repositoryId ||
    !('full_name' in repository) ||
    repository.full_name !== 'Kilo-Org/cloud' ||
    !('permissions' in value) ||
    typeof value.permissions !== 'object' ||
    value.permissions === null ||
    !('contents' in value.permissions) ||
    value.permissions.contents !== 'read' ||
    ('metadata' in value.permissions && value.permissions.metadata !== 'read') ||
    Object.keys(value.permissions).some(key => key !== 'contents' && key !== 'metadata') ||
    !('token' in value) ||
    !('expires_at' in value)
  ) {
    return null;
  }
  const { token, expires_at } = value;
  if (
    typeof token !== 'string' ||
    token.length > MAX_TOKEN_LENGTH ||
    !/^[A-Za-z0-9._~+/-]+=*$/.test(token) ||
    typeof expires_at !== 'string' ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(expires_at)
  ) {
    return null;
  }
  const expiresAt = Date.parse(expires_at);
  if (!(expiresAt > now && expiresAt <= now + MAX_EXPIRY_MS)) return null;
  if (new Date(expiresAt).toISOString().slice(0, 19) !== expires_at.slice(0, 19)) return null;
  return { token, expires_at };
}

export async function mintForProof(
  post: MintProofPost,
  authorization: string,
  signal: AbortSignal,
  now: () => number
): Promise<MintProofReply | null> {
  signal.throwIfAborted();
  const response = await post(MINT_URL, {
    method: 'POST',
    headers: {
      authorization,
      accept: 'application/vnd.github+json',
      'content-type': 'application/json',
      'user-agent': 'kilo-github-relay (migration-proxy-mint-proof)',
      'x-github-api-version': '2022-11-28',
    },
    body: MINT_BODY,
    signal,
  });
  if (response.status !== 201 || response.body === null) {
    void response.body?.cancel().catch(() => undefined);
    return null;
  }
  return checkedReply(await readReply(response.body, signal), now());
}
