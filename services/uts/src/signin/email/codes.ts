import { sendLimitAddress } from './address';

/**
 * The values of one sign-in email (design 5.1, 5.3): the six-digit code the message carries and
 * the keyed hashes the identity store keeps of the address and of the code. Shared by the sign-in
 * page's form and the mobile app's native endpoint, which send the same message.
 */

const CODE_DIGITS = 6;

/** A uniform six-digit code: rejection sampling over 32-bit values. */
export function newCode(): string {
  const limit = Math.floor(0x1_0000_0000 / 1_000_000) * 1_000_000;
  for (;;) {
    const [value] = crypto.getRandomValues(new Uint32Array(1));
    if (value < limit) return String(value % 1_000_000).padStart(CODE_DIGITS, '0');
  }
}

async function keyedHash(key: Uint8Array, label: string, value: string): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    key,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  return new Uint8Array(
    await crypto.subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(`${label}:${value}`))
  );
}

export function emailHashOf(key: Uint8Array, email: string): Promise<Uint8Array> {
  return keyedHash(key, 'kilo-uts-email', email);
}

/**
 * The keyed hashes of an address and of a code sent to it; a code's hash names its address. The
 * send-limit hash keys the per-mailbox caps: it is the address hash of `sendLimitAddress`, so a
 * plain address keeps the one hash and every `+tag` spelling of a mailbox shares its limits.
 */
export async function emailHashes(
  key: Uint8Array,
  email: string,
  code: string
): Promise<{ emailHash: Uint8Array; sendLimitHash: Uint8Array; codeHash: Uint8Array }> {
  const emailHash = await emailHashOf(key, email);
  const limitAddress = sendLimitAddress(email);
  return {
    emailHash,
    sendLimitHash: limitAddress === email ? emailHash : await emailHashOf(key, limitAddress),
    codeHash: await keyedHash(key, 'kilo-uts-email-code', `${email}:${code}`),
  };
}
