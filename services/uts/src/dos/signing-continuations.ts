import type { SignableClaims } from '../keys/claims';

export const SIGNING_CONTINUATION_MS = 5_000;

// The request supplies an ephemeral key; only ciphertext, never that key or a bearer token,
// survives the RPC. Expired ciphertext is pruned on the next continuation or key alarm.

export type SigningContinuation = { key: Uint8Array<ArrayBuffer>; expiresAt: number };

export type SigningReceipt = { kid: string; iv: ArrayBuffer; ciphertext: ArrayBuffer };

const RECEIPT_PREFIX = 'signing-receipt:';
const EXPIRY_PREFIX = 'signing-expiry:';
const PRUNE_LIMIT = 128;

type StoredReceipt = SigningReceipt & { expiresAt: number };

function expiryPrefix(at: number): string {
  return `${EXPIRY_PREFIX}${String(at).padStart(16, '0')}:`;
}

export function pruneSigningReceipts(storage: DurableObjectStorage, now: number): void {
  const kv = storage.kv;
  const expired = [
    ...kv.list<string>({
      start: EXPIRY_PREFIX,
      end: expiryPrefix(now + 1),
      limit: PRUNE_LIMIT,
    }),
  ];
  if (expired.length === 0) return;
  storage.transactionSync(() => {
    for (const [indexKey, receiptKey] of expired) {
      kv.delete(receiptKey);
      kv.delete(indexKey);
    }
  });
}

export function readSigningReceipt(
  storage: DurableObjectStorage,
  issuance: string,
  now: number
): SigningReceipt | undefined {
  const receipt = storage.kv.get<StoredReceipt>(`${RECEIPT_PREFIX}${issuance}`);
  return receipt !== undefined && receipt.expiresAt > now ? receipt : undefined;
}

export function writeSigningReceipt(
  storage: DurableObjectStorage,
  issuance: string,
  expiresAt: number,
  receipt: SigningReceipt
): boolean {
  const kv = storage.kv;
  const key = `${RECEIPT_PREFIX}${issuance}`;
  return storage.transactionSync(() => {
    if (kv.get(key) !== undefined) return false;
    kv.put(key, { ...receipt, expiresAt });
    kv.put(`${expiryPrefix(expiresAt)}${issuance}`, key);
    return true;
  });
}

function additionalData(kid: string, claims: readonly SignableClaims[]) {
  return new TextEncoder().encode(JSON.stringify([kid, claims]));
}

export async function sealSigningReceipt(
  key: CryptoKey,
  kid: string,
  claims: readonly SignableClaims[],
  tokens: readonly string[]
): Promise<SigningReceipt> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: additionalData(kid, claims) },
    key,
    new TextEncoder().encode(tokens.join('\n'))
  );
  return { kid, iv: iv.buffer, ciphertext };
}

export async function openSigningReceipt(
  key: CryptoKey,
  receipt: SigningReceipt,
  claims: readonly SignableClaims[]
): Promise<string[]> {
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: receipt.iv, additionalData: additionalData(receipt.kid, claims) },
    key,
    receipt.ciphertext
  );
  return new TextDecoder().decode(plaintext).split('\n');
}
