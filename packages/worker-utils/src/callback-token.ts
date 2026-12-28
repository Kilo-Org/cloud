import { callerLabel, observeInternalAuth } from './internal-auth-observation';

type Version = 'v1' | 'v2';
const CALLBACK_TOKEN_HEX_PATTERN = /^(?:[0-9a-f]{64}|v2\.[0-9a-f]{96})$/;

/** Wire contract for code-review status callback authentication. */
export const CALLBACK_TOKEN_HEADER = 'X-Callback-Token';
export const CODE_REVIEW_ATTEMPT_PROOF_HEADER = 'X-Code-Review-Attempt-Proof';
export const CODE_REVIEW_STATUS_CALLBACK_SCOPE = 'code-review-status-callback';
export const CODE_REVIEW_ATTEMPT_PROOF_SCOPE = 'code-review-attempt-proof';

export type CallbackTokenParams = {
  secret: string | null | undefined;
  scope: string;
  resourceParts: readonly string[];
};

export type VerifyCallbackTokenParams = CallbackTokenParams & {
  token: string | null | undefined;
  /**
   * Reports each acceptance for the item-9 counter (design section 9.4); the token's `scope` is the
   * route label. Omit to write nothing.
   */
  observation?: { receiver: string; caller?: string | null };
};

function encodeResourceParts(resourceParts: readonly string[]): string {
  return resourceParts.map(part => `${part.length}:${part}`).join('');
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

function equalLengthStringsMatch(expected: string, actual: string): boolean {
  if (expected.length !== actual.length) {
    return false;
  }

  let mismatch = 0;
  for (let index = 0; index < expected.length; index += 1) {
    mismatch |= expected.charCodeAt(index) ^ actual.charCodeAt(index);
  }

  return mismatch === 0;
}

function hasCallbackTokenSecret(secret: string | null | undefined): secret is string {
  return typeof secret === 'string' && secret.trim().length > 0;
}

// Step 2 writer flip: emit v2. (HMAC-SHA-384); verifiers still accept legacy v1 during drain.
export const deriveCallbackToken = mint.bind(null, 'v2');
export const deriveCallbackTokenV2 = mint.bind(null, 'v2');

async function mint(version: Version, params: CallbackTokenParams): Promise<string> {
  const secret = params.secret;
  if (!hasCallbackTokenSecret(secret)) {
    throw new Error('Callback token secret must be configured and non-empty');
  }

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: version === 'v2' ? 'SHA-384' : 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode(
      `callback:${version}:${params.scope}:${encodeResourceParts(params.resourceParts)}`
    )
  );

  const tag = bytesToHex(new Uint8Array(signature));
  return version === 'v2' ? `v2.${tag}` : tag;
}

export async function verifyCallbackToken(params: VerifyCallbackTokenParams): Promise<boolean> {
  if (typeof params.token !== 'string' || !CALLBACK_TOKEN_HEX_PATTERN.test(params.token)) {
    return false;
  }
  if (!hasCallbackTokenSecret(params.secret)) {
    return false;
  }

  const version: Version = params.token.startsWith('v2.') ? 'v2' : 'v1';
  const expectedToken = await mint(version, params);
  if (!equalLengthStringsMatch(expectedToken, params.token)) return false;
  if (version === 'v1') {
    try {
      console.info(
        JSON.stringify({
          event: 'callback_token_v1_verified',
          scope: params.scope,
          ...(params.observation === undefined ? {} : { receiver: params.observation.receiver }),
        })
      );
    } catch {
      // Telemetry is non-authoritative and must never turn a valid token into a refusal.
    }
  }
  if (params.observation !== undefined) {
    observeInternalAuth(
      params.observation.receiver,
      params.scope,
      'legacy_shared_secret',
      callerLabel(params.observation.caller)
    );
  }
  return true;
}
