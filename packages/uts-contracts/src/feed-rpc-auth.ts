import { z } from 'zod';
import { UtsEnvironmentSchema } from './environment';
import {
  UTS_FEED_READS_ENTRYPOINT,
  UTS_WIDGET_GRANT_READS_ENTRYPOINT,
  decodeBase64Url,
  encodeBase64Url,
} from './revocation';
import { UTS_SIGNER_KEYS_ENTRYPOINT } from './signer-keys';

const FeedRpcOperationSchema = z.discriminatedUnion('entrypoint', [
  z.object({ entrypoint: z.literal(UTS_SIGNER_KEYS_ENTRYPOINT), method: z.literal('jwks') }),
  z.object({ entrypoint: z.literal(UTS_FEED_READS_ENTRYPOINT), method: z.enum(['head', 'list']) }),
  z.object({
    entrypoint: z.literal(UTS_WIDGET_GRANT_READS_ENTRYPOINT),
    method: z.literal('status'),
  }),
]);
export type FeedRpcOperation = z.infer<typeof FeedRpcOperationSchema>;

const FeedRpcIdentitySchema = z.object({
  environment: UtsEnvironmentSchema,
  caller: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
});
const FeedRpcTargetSchema = z.intersection(FeedRpcOperationSchema, FeedRpcIdentitySchema);
export type FeedRpcTarget = z.infer<typeof FeedRpcTargetSchema>;

export const FeedRpcKeySchema = z.string().trim().min(32).max(512).regex(/^\S+$/);

const KEY_NAMES = ['UTS_FEED_RPC_HMAC_KEY', 'UTS_FEED_RPC_HMAC_KEY_PREVIOUS'] as const;
export type FeedRpcSecretKeys =
  | { status: 'absent' }
  | { status: 'misconfigured'; name: string; length: number }
  | { status: 'configured'; keys: readonly [string, ...string[]] };

/** An explicitly set blank key is a misconfiguration, not legacy mode. */
export function readFeedRpcSecretKeys(
  env: Partial<Record<(typeof KEY_NAMES)[number], string | undefined>>
): FeedRpcSecretKeys {
  let keys: [string, ...string[]] | undefined;
  for (const name of KEY_NAMES) {
    const value = env[name];
    if (value !== undefined) {
      const parsed = FeedRpcKeySchema.safeParse(value);
      if (!parsed.success) {
        return {
          status: 'misconfigured',
          name,
          length: typeof value === 'string' ? value.trim().length : 0,
        };
      }
      if (keys === undefined) keys = [parsed.data];
      else keys.push(parsed.data);
    }
  }
  return keys === undefined ? { status: 'absent' } : { status: 'configured', keys };
}

const BUCKET_MS = 30_000;
const BUCKET_OFFSETS = [0, -1, 1] as const;
// One unpadded SHA-256 MAC: the last character carries four bits, with two zero pad bits.
const ProofSchema = z
  .string()
  .length(43)
  .regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/);
const KeysSchema = z.array(FeedRpcKeySchema).nonempty();
const encoder = new TextEncoder();

const MAX_IMPORTED_KEYS = 16;
// Store only completed imports: a rejection cannot poison the cache or cross a request boundary.
const importedKeys = new Map<string, CryptoKey>();

async function importKey(key: string): Promise<CryptoKey> {
  const bytes = encoder.encode(key);
  const digest = encodeBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
  const imported =
    importedKeys.get(digest) ??
    (await crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, [
      'sign',
    ]));
  importedKeys.delete(digest);
  importedKeys.set(digest, imported);
  if (importedKeys.size > MAX_IMPORTED_KEYS) {
    const oldest = importedKeys.keys().next().value;
    if (oldest !== undefined) importedKeys.delete(oldest);
  }
  return imported;
}

async function sign(
  key: CryptoKey,
  { entrypoint, method, environment, caller }: FeedRpcTarget,
  bucket: number
): Promise<Uint8Array<ArrayBuffer>> {
  const message = encoder.encode(
    `v1\nUtsFeedRpc\n${entrypoint}\n${method}\n${environment}\n${caller}\n${bucket}`
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, message));
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  // Workers supplies this extension; standard Web Crypto does not.
  const subtle = crypto.subtle as { timingSafeEqual?: (a: Uint8Array, b: Uint8Array) => boolean };
  if (typeof subtle.timingSafeEqual === 'function') return subtle.timingSafeEqual(a, b);
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return difference === 0;
}

/** Mints a proof for a single RPC target in the current time bucket. */
export async function mintFeedRpcProof(
  key: string,
  target: FeedRpcTarget,
  nowMs = Date.now()
): Promise<string> {
  const parsedKey = FeedRpcKeySchema.parse(key);
  const parsedTarget = FeedRpcTargetSchema.parse(target);
  if (!Number.isFinite(nowMs)) throw new RangeError('Invalid feed RPC proof time');
  const imported = await importKey(parsedKey);
  return encodeBase64Url(await sign(imported, parsedTarget, Math.floor(nowMs / BUCKET_MS)));
}

/** Checks the current and adjacent buckets under the current key and, during rotation, the old key. */
export async function verifyFeedRpcProof(
  keys: readonly string[],
  target: FeedRpcTarget,
  presented: unknown,
  nowMs = Date.now()
): Promise<boolean> {
  const proof = ProofSchema.safeParse(presented);
  if (!proof.success || !Number.isFinite(nowMs)) return false;
  const parsedTarget = FeedRpcTargetSchema.safeParse(target);
  const parsedKeys = KeysSchema.safeParse(keys);
  if (!parsedTarget.success || !parsedKeys.success) return false;
  const bucket = Math.floor(nowMs / BUCKET_MS);
  try {
    const supplied = decodeBase64Url(proof.data);
    for (const key of parsedKeys.data) {
      const imported = await importKey(key);
      for (const offset of BUCKET_OFFSETS) {
        if (constantTimeEqual(await sign(imported, parsedTarget.data, bucket + offset), supplied)) {
          return true;
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}
