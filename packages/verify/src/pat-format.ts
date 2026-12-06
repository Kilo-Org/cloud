import { base64url } from 'jose';

/**
 * The PAT and org bot key formats (design 5.3), owned here so UTS mints exactly what verifiers
 * parse:
 *
 *   <prefix> <body: 43 chars> <checksum: 6 chars>
 *
 * - prefix: `kilo_pat_` for a PAT, `kilo_bot_` for an org bot key (both 9 characters);
 * - body: 32 random bytes, base64url without padding (canonical: it decodes to 32 bytes and
 *   re-encodes to itself);
 * - checksum: CRC-32 (IEEE) of the ASCII text `<prefix><body>`, as 4 big-endian bytes in base64url
 *   without padding.
 *
 * 58 characters in all. The checksum lets a verifier refuse a mistyped or made-up value offline,
 * before any cache or lookup, and lets secret scanners match the format with few false positives.
 */
export const PAT_PREFIX = 'kilo_pat_';
export const BOT_KEY_PREFIX = 'kilo_bot_';
export const PAT_RANDOM_BYTES = 32;
const BODY_LENGTH = 43;
const CHECKSUM_LENGTH = 6;
const SECRET_LENGTH = PAT_PREFIX.length + BODY_LENGTH + CHECKSUM_LENGTH;
export const PAT_LENGTH = SECRET_LENGTH;
export const BOT_KEY_LENGTH = SECRET_LENGTH;
const PATTERN_SUFFIX = `[A-Za-z0-9_-]{${BODY_LENGTH + CHECKSUM_LENGTH}}$`;
const PAT_PATTERN = new RegExp(`^${PAT_PREFIX}${PATTERN_SUFFIX}`);
const BOT_KEY_PATTERN = new RegExp(`^${BOT_KEY_PREFIX}${PATTERN_SUFFIX}`);

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(text: string): number {
  let crc = 0xffffffff;
  for (let i = 0; i < text.length; i++) {
    crc = (CRC_TABLE[(crc ^ text.charCodeAt(i)) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function checksum(prefixAndBody: string): string {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, crc32(prefixAndBody));
  return base64url.encode(bytes);
}

function createSecretString(prefix: string): string {
  const body = base64url.encode(crypto.getRandomValues(new Uint8Array(PAT_RANDOM_BYTES)));
  return `${prefix}${body}${checksum(`${prefix}${body}`)}`;
}

/** The offline check: prefix, length, alphabet, canonical body, checksum. No I/O. */
function parseSecret(
  prefix: string,
  pattern: RegExp,
  value: string
): { ok: true; secret: string } | { ok: false } {
  if (value.length !== SECRET_LENGTH || !pattern.test(value)) return { ok: false };
  const body = value.slice(prefix.length, prefix.length + BODY_LENGTH);
  const given = value.slice(prefix.length + BODY_LENGTH);
  const decoded = base64url.decode(body);
  if (decoded.length !== PAT_RANDOM_BYTES || base64url.encode(decoded) !== body)
    return { ok: false };
  if (checksum(`${prefix}${body}`) !== given) return { ok: false };
  return { ok: true, secret: value };
}

/** A new PAT from 32 bytes of `crypto.getRandomValues`. UTS shows it once and stores `hashPat`. */
export function createPatString(): string {
  return createSecretString(PAT_PREFIX);
}

/** A new org bot key, minted the same way as a PAT under its own prefix. */
export function createBotKeyString(): string {
  return createSecretString(BOT_KEY_PREFIX);
}

/** Whether `value` looks like a PAT at all (prefix only), to route it to PAT verification. */
export function hasPatPrefix(value: string): boolean {
  return value.startsWith(PAT_PREFIX);
}

/** Whether `value` looks like an org bot key at all (prefix only). */
export function hasBotKeyPrefix(value: string): boolean {
  return value.startsWith(BOT_KEY_PREFIX);
}

/** The offline PAT check: prefix, length, alphabet, canonical body, checksum. No I/O. */
export function parsePat(value: string): { ok: true; pat: string } | { ok: false } {
  const parsed = parseSecret(PAT_PREFIX, PAT_PATTERN, value);
  return parsed.ok ? { ok: true, pat: parsed.secret } : { ok: false };
}

/** The offline org bot key check, with the same rules under `kilo_bot_`. */
export function parseBotKey(value: string): { ok: true; botKey: string } | { ok: false } {
  const parsed = parseSecret(BOT_KEY_PREFIX, BOT_KEY_PATTERN, value);
  return parsed.ok ? { ok: true, botKey: parsed.secret } : { ok: false };
}

/**
 * SHA-256 of the whole credential, lowercase hex: the key of every cache layer and of the UTS
 * lookup, and what UTS stores (design 5.3). A PAT and an org bot key hash the same way.
 */
export async function hashSecret(secret: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret))
  );
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

/** SHA-256 of the whole PAT, lowercase hex. */
export async function hashPat(pat: string): Promise<string> {
  return await hashSecret(pat);
}

/**
 * The credential's token reference for logs and audit rows (design 8.2): the first 8 characters of
 * the base64url SHA-256 of the whole value. Same digest as `hashPat`, another encoding and length;
 * it names a credential in a log line and never serves as a lookup key.
 */
export async function secretReference(secret: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret))
  );
  return base64url.encode(digest).slice(0, 8);
}

/** The PAT's reference for logs and audit rows. */
export async function patReference(pat: string): Promise<string> {
  return await secretReference(pat);
}
