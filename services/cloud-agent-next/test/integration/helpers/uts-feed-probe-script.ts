/**
 * The probe `FeedReader` the integration suite binds as `UTS_FEED` and `UTS_FEED_DOWN`.
 *
 * It signs a real revocation feed with WebCrypto at call time, so a verifier reads a real signed
 * head, key set and list across a real service binding, and it admits only the legacy tokenless
 * call, as the feed Worker's dual-accept gate does before any token is verified. A test therefore
 * sees the arguments the caller actually supplied: an argument it did not supply is refused.
 */
export const UTS_FEED_PROBE_SCRIPT = `
import { WorkerEntrypoint } from 'cloudflare:workers';

const UNAVAILABLE = { status: 'unavailable', retryAfterSeconds: 5 };
const encoder = new TextEncoder();

function base64url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function base64urlText(text) {
  return base64url(encoder.encode(text));
}

const tokenPair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
const feedPair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
const tokenX = (await crypto.subtle.exportKey('jwk', tokenPair.publicKey)).x;
const feedX = (await crypto.subtle.exportKey('jwk', feedPair.publicKey)).x;
const feedKid = 'uts-feed-0-' + feedX;
const jwks = {
  keys: [
    { kty: 'OKP', crv: 'Ed25519', x: tokenX, kid: 'uts-token-00-' + tokenX, alg: 'EdDSA', use: 'sig' },
    { kty: 'OKP', crv: 'Ed25519', x: feedX, kid: feedKid, alg: 'EdDSA', use: 'sig' },
  ],
};
const keyAges = { newest: 0, oldest: 0 };
const listBytes = encoder.encode(
  JSON.stringify({
    revoked_before: {},
    revoked_sids: [],
    revoked_kids: [],
    revoked_pat_ids: [],
    blocked_accounts: [],
  })
);
const listHash = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', listBytes)));

/** A fresh head, so a verifier of a probe feed never rejects an answer as too old. */
async function signHead() {
  const header = { alg: 'EdDSA', typ: 'kilo-feed-head+jwt', kid: feedKid };
  const payload = { iat: Math.floor(Date.now() / 1000), list_hash: listHash };
  const input = base64urlText(JSON.stringify(header)) + '.' + base64urlText(JSON.stringify(payload));
  const signature = await crypto.subtle.sign(
    'Ed25519',
    feedPair.privateKey,
    encoder.encode(input)
  );
  return input + '.' + base64url(new Uint8Array(signature));
}

const calls = { head: 0, list: 0, bootstrap: 0, jwks: 0 };

export class FeedReader extends WorkerEntrypoint {
  /** The probe gate: only an omitted auth argument is admitted, the legacy path. */
  #admitted(auth) {
    return auth === undefined;
  }

  #unavailable() {
    return this.ctx.props.unavailable === true;
  }

  /** The admitted reads so far, so a test can tell a refresh from a held answer. */
  async calls() {
    return { ...calls };
  }

  async head(options, auth) {
    if (!this.#admitted(auth)) return { status: 'refused' };
    if (this.#unavailable()) return UNAVAILABLE;
    calls.head++;
    const head = await signHead();
    // The inline list rides beside the head only for a caller that names a different held list,
    // as the feed Worker answers it.
    const held = typeof options === 'object' && options !== null ? options.heldListHash : undefined;
    return held === listHash
      ? { status: 'ok', head }
      : { status: 'ok', head, list: listBytes.slice() };
  }

  async list(hash, auth) {
    if (!this.#admitted(auth)) return { status: 'refused' };
    if (this.#unavailable()) return UNAVAILABLE;
    calls.list++;
    return hash === listHash ? { status: 'ok', list: listBytes.slice() } : { status: 'not_found' };
  }

  async bootstrap(options, auth) {
    if (!this.#admitted(auth)) return { status: 'refused' };
    if (this.#unavailable()) return UNAVAILABLE;
    calls.bootstrap++;
    return {
      status: 'ok',
      jwks,
      keyAges,
      head: await signHead(),
      list: listBytes.slice(),
    };
  }

  async jwks(options, auth) {
    if (!this.#admitted(auth)) return { status: 'refused' };
    if (this.#unavailable()) return UNAVAILABLE;
    calls.jwks++;
    return { status: 'ok', jwks, keyAges };
  }
}
`;
