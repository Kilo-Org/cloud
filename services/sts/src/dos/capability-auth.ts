import { base64urlToBytes, bytesToBase64url } from '@kilocode/worker-utils/base64url';
import { z } from 'zod';

/**
 * Internal Durable Object RPC capability authentication.
 *
 * Any Worker in the same Cloudflare account can bind these Durable Objects directly with
 * `script_name: "sts"`, bypassing every HTTP/broker identity check. Each STS-internal RPC
 * call therefore carries a short-lived HMAC token keyed by STS's own Worker secret
 * `STS_DO_CAPABILITY_KEY` (a plain Worker secret, never stored in an Infisical bundle, so no
 * workload can read it): `base64url(HMAC-SHA256(key, "sts-do-v1\n<Class>\n<method>\n` +
 * `<objectName>\n<floor(nowMs/30000)>"))`. The token binds the object class, the method and
 * the object's own name, so a token minted for one object or method never verifies for
 * another, and it lives at most three 30-second buckets.
 *
 * A secret write ships a new Worker version, but callers and object instances can run
 * different versions for minutes, so a key change is zero-downtime only through the staged
 * steps in the STS README ("Internal Durable Objects"). Each verdict below is chosen so
 * that every adjacent pair of those steps stays compatible:
 * - No key configured (pre-provisioning): every call answers `legacy/unconfigured`, with or
 *   without a token, so deploying this code before the secret exists changes nothing.
 * - A key (current or previous) or mode that is present but malformed fails closed: every
 *   call answers `refused` and minting throws, so a mistyped secret can never silently
 *   disable the check the operator meant to turn on.
 * - Key configured, token absent: `refused` by default (`enforce`). A caller still on the
 *   pre-key version sends no token, so first provisioning sets
 *   `STS_DO_CAPABILITY_MODE=dual-accept`, which answers `legacy/absent` (plus the
 *   `sts.do_rpc.capability_legacy` warning) for an absent token only, until every isolate
 *   runs a keyed version.
 * - Key configured, token present but invalid: always `refused`, even during dual-accept.
 * - `STS_DO_CAPABILITY_KEY_PREVIOUS` is verify-only: new tokens are only ever minted under
 *   the current key. A rotation first stages the new key as the previous key, so every
 *   object accepts it before any caller mints under it, then swaps both values in one
 *   version.
 */

export type DoCapabilityEnv = {
  STS_DO_CAPABILITY_KEY?: string;
  STS_DO_CAPABILITY_KEY_PREVIOUS?: string;
  STS_DO_CAPABILITY_MODE?: string;
};

export type DoCapabilityVerdict =
  | { mode: 'verified' }
  | { mode: 'legacy'; reason: 'absent' | 'unconfigured' }
  | { mode: 'refused' };

export const DO_CAPABILITY_BUCKET_MS = 30_000;

/** A configured key: opaque secret text; its UTF-8 bytes are the HMAC key. */
const CapabilityKeySchema = z.string().min(32).max(512);
/** One presented token: exactly one base64url HMAC-SHA256 (32 bytes, unpadded). */
const PresentedCapabilitySchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

const TEXT_ENCODER = new TextEncoder();

/** Imported HMAC keys by secret text; rotation keeps at most the current and previous. */
const importedKeys = new Map<string, Promise<CryptoKey>>();
let warnedInvalidKey = false;

type CapabilityConfig =
  | { kind: 'unconfigured' }
  | { kind: 'malformed' }
  | { kind: 'configured'; current: string | null; secrets: string[]; enforce: boolean };

function capabilityConfig(env: DoCapabilityEnv): CapabilityConfig {
  const mode = env.STS_DO_CAPABILITY_MODE;
  if (mode !== undefined && mode !== '' && mode !== 'enforce' && mode !== 'dual-accept') {
    return { kind: 'malformed' };
  }
  const secrets: string[] = [];
  let current: string | null = null;
  for (const [index, raw] of [
    env.STS_DO_CAPABILITY_KEY,
    env.STS_DO_CAPABILITY_KEY_PREVIOUS,
  ].entries()) {
    if (raw === undefined || raw === '') continue;
    const parsed = CapabilityKeySchema.safeParse(raw);
    // Present but unusable is a failed provisioning, never the pre-provisioning state:
    // refusing (and refusing to mint) makes the breakage loud instead of unauthenticated.
    if (!parsed.success) return { kind: 'malformed' };
    secrets.push(parsed.data);
    if (index === 0) current = parsed.data;
  }
  if (secrets.length === 0) return { kind: 'unconfigured' };
  return { kind: 'configured', current, secrets, enforce: mode !== 'dual-accept' };
}

function logMalformedConfig(): void {
  if (!warnedInvalidKey) {
    warnedInvalidKey = true;
    console.error('sts: DO capability key or mode is set but unusable; refusing every call', {
      event: 'sts.do_rpc.capability_key_invalid',
    });
  }
}

function importCapabilityKey(secret: string): Promise<CryptoKey> {
  let imported = importedKeys.get(secret);
  if (imported === undefined) {
    if (importedKeys.size >= 4) importedKeys.clear();
    imported = crypto.subtle.importKey(
      'raw',
      TEXT_ENCODER.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    importedKeys.set(secret, imported);
  }
  return imported;
}

async function capabilityMac(
  secret: string,
  doClass: string,
  method: string,
  objectName: string,
  bucket: number
): Promise<Uint8Array> {
  const key = await importCapabilityKey(secret);
  const mac = await crypto.subtle.sign(
    'HMAC',
    key,
    TEXT_ENCODER.encode(`sts-do-v1\n${doClass}\n${method}\n${objectName}\n${bucket}`)
  );
  return new Uint8Array(mac);
}

/**
 * The capability token one internal RPC call carries, or `undefined` when no key is
 * configured on the caller's env yet (the call then runs the pre-rollout legacy path).
 * A malformed configured key or mode throws: minting nothing would let the call run
 * unauthenticated exactly when the operator believes it is authenticated.
 */
export async function mintDoCapability(
  env: DoCapabilityEnv,
  doClass: string,
  method: string,
  objectName: string,
  nowMs: number = Date.now()
): Promise<string | undefined> {
  const config = capabilityConfig(env);
  if (config.kind === 'malformed') {
    logMalformedConfig();
    throw new Error('sts do capability key is malformed');
  }
  if (config.kind === 'unconfigured' || config.current === null) return undefined;
  const bucket = Math.floor(nowMs / DO_CAPABILITY_BUCKET_MS);
  return bytesToBase64url(await capabilityMac(config.current, doClass, method, objectName, bucket));
}

/** Verifies one presented capability token at a Durable Object's public RPC boundary. */
export async function verifyDoCapability(
  env: DoCapabilityEnv,
  doClass: string,
  method: string,
  objectName: string,
  presented: unknown,
  nowMs: number = Date.now()
): Promise<DoCapabilityVerdict> {
  const config = capabilityConfig(env);
  if (config.kind === 'malformed') {
    logMalformedConfig();
    return { mode: 'refused' };
  }
  const secrets = config.kind === 'configured' ? config.secrets : [];
  if (secrets.length === 0) {
    if (presented !== undefined) {
      console.warn('sts: do rpc carried a capability token but no key is configured yet', {
        event: 'sts.do_rpc.capability_unconfigured_with_token',
        doClass,
        method,
        objectName,
      });
    }
    return { mode: 'legacy', reason: 'unconfigured' };
  }
  if (presented === undefined) {
    if (config.kind === 'configured' && config.enforce) {
      console.warn('sts: do rpc capability refused (no token while enforcing)', {
        event: 'sts.do_rpc.capability_refused',
        doClass,
        method,
        objectName,
      });
      return { mode: 'refused' };
    }
    console.warn('sts: do rpc without a capability token (dual-accept legacy call)', {
      event: 'sts.do_rpc.capability_legacy',
      doClass,
      method,
      objectName,
    });
    return { mode: 'legacy', reason: 'absent' };
  }
  const parsed = PresentedCapabilitySchema.safeParse(presented);
  if (parsed.success) {
    const presentedBytes = new Uint8Array(base64urlToBytes(parsed.data));
    const bucket = Math.floor(nowMs / DO_CAPABILITY_BUCKET_MS);
    for (const secret of secrets) {
      for (const candidate of [bucket - 1, bucket, bucket + 1]) {
        const expected = await capabilityMac(secret, doClass, method, objectName, candidate);
        if (
          expected.byteLength === presentedBytes.byteLength &&
          crypto.subtle.timingSafeEqual(expected, presentedBytes)
        ) {
          return { mode: 'verified' };
        }
      }
    }
  }
  console.warn('sts: do rpc capability refused', {
    event: 'sts.do_rpc.capability_refused',
    doClass,
    method,
    objectName,
  });
  return { mode: 'refused' };
}

/** True when the presented capability must refuse the call before any state is touched. */
export async function doCapabilityRefused(
  env: DoCapabilityEnv,
  doClass: string,
  method: string,
  objectName: string,
  presented: unknown
): Promise<boolean> {
  return (await verifyDoCapability(env, doClass, method, objectName, presented)).mode === 'refused';
}
