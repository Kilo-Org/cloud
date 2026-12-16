/**
 * OpenSSH ed25519 commit signing: a strict private-key parser, a Git commit
 * header policy, and SSHSIG signing over untouched commit bytes.
 *
 * One implementation only: WebCrypto Ed25519, which the pinned `workerd`
 * runtime and Node 24 both provide. Nothing here reads `node:crypto`, spawns a
 * process, or depends on a third-party parser, so the same code runs in the Web
 * app, in `git-token-service`, and in a Durable Object.
 */

const OPENSSH_PRIVATE_KEY_BEGIN = ['-----BEGIN OPENSSH', 'PRIVATE', 'KEY-----'].join(' ');
const OPENSSH_PRIVATE_KEY_END = ['-----END OPENSSH', 'PRIVATE', 'KEY-----'].join(' ');
const OPENSSH_AUTH_MAGIC = 'openssh-key-v1\0';
const SSH_ED25519_KEY_TYPE = 'ssh-ed25519';
const SSHSIG_MAGIC = 'SSHSIG';
const SSHSIG_NAMESPACE = 'git';
const SSHSIG_HASH_ALGORITHM = 'sha512';
const SSHSIG_ARMOR_BEGIN = '-----BEGIN SSH SIGNATURE-----';
const SSHSIG_ARMOR_END = '-----END SSH SIGNATURE-----';
const MAX_PRIVATE_KEY_BYTES = 4096;
const MAX_COMMIT_BYTES = 1_048_576;
const COMMIT_CLOCK_SKEW_MS = 600_000;
const ED25519_SEED_BYTES = 32;
const ED25519_PUBLIC_KEY_BYTES = 32;
const ED25519_PRIVATE_KEY_BYTES = 64;
const ED25519_SIGNATURE_BYTES = 64;
const ED25519_PKCS8_PREFIX = Uint8Array.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

export type SshSigningFailureReason =
  | 'invalid_private_key'
  | 'invalid_public_key'
  | 'key_generation_failed'
  | 'key_mismatch'
  | 'signing_failed';

/** Carries a fixed reason only; never key bytes or the submitted text. */
export class SshSigningError extends Error {
  constructor(readonly reason: SshSigningFailureReason) {
    super(`ssh signing failed: ${reason}`);
    this.name = 'SshSigningError';
  }
}

export type ParsedOpenSshEd25519PublicKey = {
  /** `ssh-ed25519 <base64>` with no comment. */
  publicKey: string;
  /** The complete `ssh-ed25519` wire blob, as SSHSIG embeds it. */
  publicKeyBlob: Uint8Array;
  /** The 32-byte Ed25519 public key. */
  pub32: Uint8Array;
};

export type ParsedOpenSshEd25519PrivateKey = {
  /** `ssh-ed25519 <base64>` with no comment. */
  publicKey: string;
  /** The complete `ssh-ed25519` wire blob, as SSHSIG embeds it. */
  publicKeyBlob: Uint8Array;
  /** The 32-byte Ed25519 public key. */
  pub32: Uint8Array;
  /** The 32-byte Ed25519 private seed. */
  seed32: Uint8Array;
};

/** Signs raw messages with pure Ed25519 (no external prehash), as AWS KMS does with
 * `ED25519_SHA_512` and `MessageType: RAW`. */
export type RawEd25519Signer = (message: Uint8Array) => Promise<Uint8Array>;

export type GitCommitValidationFailureReason =
  | 'payload_too_large'
  | 'malformed_commit'
  | 'not_a_sha1_commit'
  | 'already_signed'
  | 'author_missing_or_order_invalid'
  | 'committer_count_invalid'
  | 'committer_malformed'
  | 'committer_email_mismatch'
  | 'committer_timestamp_skew'
  | 'invalid_header_continuation';

export type GitCommitValidationResult =
  | { ok: true }
  | { ok: false; reason: GitCommitValidationFailureReason };

export type GitCommitValidationOptions = {
  /** Exact noreply address of the signing identity; matched case-insensitively. */
  expectedEmail?: string;
  /** Current time for the committer timestamp window; omitting it skips the check. */
  nowMs?: number;
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

type CryptoBytes = Parameters<typeof crypto.subtle.digest>[1];

/** WebCrypto's BufferSource excludes a SharedArrayBuffer-backed view; copy into an owned one. */
function copyForCrypto(bytes: Uint8Array): CryptoBytes {
  return new Uint8Array(bytes);
}

type CryptoKeyLike = Parameters<typeof crypto.subtle.sign>[1];
type Ed25519Jwk = { kty?: unknown; crv?: unknown; x?: unknown; d?: unknown };

async function exportJwk(key: CryptoKeyLike): Promise<Ed25519Jwk> {
  const format = 'jwk' as Parameters<typeof crypto.subtle.exportKey>[0];
  return (await crypto.subtle.exportKey(format, key)) as Ed25519Jwk;
}

function failKey(): SshSigningError {
  return new SshSigningError('invalid_private_key');
}

function failPublicKey(): SshSigningError {
  return new SshSigningError('invalid_public_key');
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const length = parts.reduce((total, part) => total + part.length, 0);
  const result = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function u32(value: number): Uint8Array {
  return new Uint8Array([
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ]);
}

function sshString(value: string | Uint8Array): Uint8Array {
  const bytes = typeof value === 'string' ? textEncoder.encode(value) : value;
  return concatBytes(u32(bytes.length), bytes);
}

function base64Encode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64Decode(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function base64UrlDecode(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw failKey();
  const standard = value.replace(/-/g, '+').replace(/_/g, '/');
  return base64Decode(standard.padEnd(Math.ceil(standard.length / 4) * 4, '='));
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= left[index] ^ right[index];
  return difference === 0;
}

class SshReader {
  private offset = 0;

  constructor(private readonly bytes: Uint8Array) {}

  take(length: number): Uint8Array {
    if (length < 0 || this.offset + length > this.bytes.length) throw failKey();
    const value = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }

  uint32(): number {
    const value = this.take(4);
    return ((value[0] << 24) | (value[1] << 16) | (value[2] << 8) | value[3]) >>> 0;
  }

  byte(): number {
    return this.take(1)[0];
  }

  string(): Uint8Array {
    return this.take(this.uint32());
  }

  text(): string {
    try {
      return textDecoder.decode(this.string());
    } catch {
      throw failKey();
    }
  }

  get done(): boolean {
    return this.offset === this.bytes.length;
  }
}

function decodePrivateKeyPem(pem: string): Uint8Array {
  if (typeof pem !== 'string' || pem.length === 0 || pem.length > MAX_PRIVATE_KEY_BYTES)
    throw failKey();
  const normalized = pem.replace(/\r\n/g, '\n');
  const body = new RegExp(
    `^${OPENSSH_PRIVATE_KEY_BEGIN}\\n((?:[A-Za-z0-9+/]+={0,2}\\n)+)${OPENSSH_PRIVATE_KEY_END}\\n?$`
  ).exec(normalized)?.[1];
  if (!body) throw failKey();
  const encoded = body.replace(/\n/g, '');
  let bytes: Uint8Array;
  try {
    bytes = base64Decode(encoded);
  } catch {
    throw failKey();
  }
  if (base64Encode(bytes) !== encoded) throw failKey();
  return bytes;
}

/**
 * Parses an unencrypted OpenSSH ed25519 private key and proves that its seed
 * really produces its embedded public key. A key that only claims a public key
 * can otherwise be used to sign bytes that GitHub attributes to a different
 * key, so the check is cryptographic, not a structural comparison.
 */
export async function parseOpenSshEd25519PrivateKey(
  pem: string
): Promise<ParsedOpenSshEd25519PrivateKey> {
  const reader = new SshReader(decodePrivateKeyPem(pem));
  const magic = reader.take(OPENSSH_AUTH_MAGIC.length);
  if (textDecoder.decode(magic) !== OPENSSH_AUTH_MAGIC) throw failKey();
  if (reader.text() !== 'none') throw failKey();
  if (reader.text() !== 'none') throw failKey();
  if (reader.string().length !== 0) throw failKey();
  if (reader.uint32() !== 1) throw failKey();

  const publicKeyBlob = reader.string();
  const publicKey = new SshReader(publicKeyBlob);
  if (publicKey.text() !== SSH_ED25519_KEY_TYPE) throw failKey();
  const pub32 = publicKey.string();
  if (pub32.length !== ED25519_PUBLIC_KEY_BYTES || !publicKey.done) throw failKey();

  const privateSection = new SshReader(reader.string());
  if (!reader.done) throw failKey();

  const checkInteger = privateSection.uint32();
  if (privateSection.uint32() !== checkInteger) throw failKey();
  if (privateSection.text() !== SSH_ED25519_KEY_TYPE) throw failKey();
  if (!bytesEqual(privateSection.string(), pub32)) throw failKey();
  const privateKey = privateSection.string();
  if (privateKey.length !== ED25519_PRIVATE_KEY_BYTES) throw failKey();
  privateSection.string();
  let padding = 1;
  while (!privateSection.done) {
    if (privateSection.byte() !== padding) throw failKey();
    padding += 1;
  }

  const seed32 = privateKey.slice(0, ED25519_SEED_BYTES);
  const trailingPublicKey = privateKey.slice(ED25519_SEED_BYTES);
  if (!bytesEqual(trailingPublicKey, pub32)) throw failKey();

  let derivedPublicKey: Uint8Array;
  try {
    derivedPublicKey = await deriveEd25519PublicKey(seed32);
  } catch (error) {
    if (error instanceof SshSigningError) throw error;
    throw failKey();
  }
  if (!bytesEqual(derivedPublicKey, pub32)) throw failKey();

  return {
    publicKey: `${SSH_ED25519_KEY_TYPE} ${base64Encode(publicKeyBlob)}`,
    publicKeyBlob,
    pub32,
    seed32,
  };
}

async function deriveEd25519PublicKey(seed32: Uint8Array): Promise<Uint8Array> {
  const privateKey = await importEd25519Seed(seed32);
  const jwk = await exportJwk(privateKey);
  if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || typeof jwk.x !== 'string') throw failKey();
  return base64UrlDecode(jwk.x);
}

/**
 * Parses the stored `ssh-ed25519 <base64>` public key form. Only the exact wire
 * blob is accepted; comments and trailing whitespace are rejected so the bytes
 * embedded in SSHSIG are the same bytes a caller displays and registers.
 */
export function parseOpenSshEd25519PublicKey(publicKey: string): ParsedOpenSshEd25519PublicKey {
  if (typeof publicKey !== 'string' || publicKey.length === 0 || publicKey.length > 1024) {
    throw failPublicKey();
  }
  const match = /^ssh-ed25519 ([A-Za-z0-9+/]+={0,2})$/.exec(publicKey);
  if (!match) throw failPublicKey();
  let blob: Uint8Array;
  try {
    blob = base64Decode(match[1]);
  } catch {
    throw failPublicKey();
  }
  if (base64Encode(blob) !== match[1]) throw failPublicKey();
  const reader = new SshReader(blob);
  if (reader.text() !== SSH_ED25519_KEY_TYPE) throw failPublicKey();
  const pub32 = reader.string();
  if (pub32.length !== ED25519_PUBLIC_KEY_BYTES || !reader.done) throw failPublicKey();
  return {
    publicKey: `${SSH_ED25519_KEY_TYPE} ${base64Encode(blob)}`,
    publicKeyBlob: blob,
    pub32,
  };
}

/**
 * Converts an Ed25519 DER SubjectPublicKeyInfo from AWS KMS GetPublicKey into
 * the `ssh-ed25519 <base64>` public key form.
 */
export async function sshEd25519PublicKeyFromSpkiDer(der: Uint8Array): Promise<string> {
  if (!(der instanceof Uint8Array) || der.length === 0 || der.length > 128) throw failPublicKey();
  try {
    const key = await crypto.subtle.importKey(
      'spki',
      copyForCrypto(der),
      { name: 'Ed25519' },
      true,
      ['verify']
    );
    const jwk = await exportJwk(key);
    if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || typeof jwk.x !== 'string') {
      throw failPublicKey();
    }
    const pub32 = base64UrlDecode(jwk.x);
    if (pub32.length !== ED25519_PUBLIC_KEY_BYTES) throw failPublicKey();
    const publicKeyBlob = concatBytes(sshString(SSH_ED25519_KEY_TYPE), sshString(pub32));
    return `${SSH_ED25519_KEY_TYPE} ${base64Encode(publicKeyBlob)}`;
  } catch (error) {
    if (error instanceof SshSigningError) throw error;
    throw failPublicKey();
  }
}

async function importEd25519Seed(seed32: Uint8Array) {
  if (seed32.length !== ED25519_SEED_BYTES) throw failKey();
  const pkcs8 = concatBytes(ED25519_PKCS8_PREFIX, seed32);
  try {
    return await crypto.subtle.importKey('pkcs8', copyForCrypto(pkcs8), { name: 'Ed25519' }, true, [
      'sign',
    ]);
  } catch {
    throw failKey();
  }
}

function buildPrivateKeySection(
  seed32: Uint8Array,
  pub32: Uint8Array,
  checkInteger: number
): Uint8Array {
  const section = concatBytes(
    u32(checkInteger),
    u32(checkInteger),
    sshString(SSH_ED25519_KEY_TYPE),
    sshString(pub32),
    sshString(concatBytes(seed32, pub32)),
    sshString('')
  );
  const remainder = section.length % 8;
  if (remainder === 0) return section;
  const paddingLength = 8 - remainder;
  const padding = new Uint8Array(paddingLength);
  for (let index = 0; index < paddingLength; index += 1) padding[index] = index + 1;
  return concatBytes(section, padding);
}

function encodeOpenSshPrivateKeyPem(seed32: Uint8Array, pub32: Uint8Array): string {
  const publicKeyBlob = concatBytes(sshString(SSH_ED25519_KEY_TYPE), sshString(pub32));
  const checkInteger = crypto.getRandomValues(new Uint32Array(1))[0];
  const blob = concatBytes(
    textEncoder.encode(OPENSSH_AUTH_MAGIC),
    sshString('none'),
    sshString('none'),
    sshString(''),
    u32(1),
    sshString(publicKeyBlob),
    sshString(buildPrivateKeySection(seed32, pub32, checkInteger))
  );
  const encoded = base64Encode(blob);
  const lines: string[] = [];
  for (let index = 0; index < encoded.length; index += 70) {
    lines.push(encoded.slice(index, index + 70));
  }
  return `${OPENSSH_PRIVATE_KEY_BEGIN}\n${lines.join('\n')}\n${OPENSSH_PRIVATE_KEY_END}\n`;
}

/**
 * Generates a canonical unencrypted OpenSSH ed25519 private key and its
 * `ssh-ed25519` public line. The caller encrypts the PEM immediately; it is
 * never returned to a client.
 */
export async function generateOpenSshEd25519KeyPair(): Promise<{
  privateKeyPem: string;
  publicKey: string;
}> {
  let seed32: Uint8Array;
  let pub32: Uint8Array;
  try {
    const generated = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
      'sign',
      'verify',
    ]);
    if (!('privateKey' in generated) || !('publicKey' in generated)) {
      throw new SshSigningError('key_generation_failed');
    }
    const pair = generated as unknown as {
      privateKey: CryptoKeyLike;
      publicKey: CryptoKeyLike;
    };
    const privateJwk = await exportJwk(pair.privateKey);
    const publicJwk = await exportJwk(pair.publicKey);
    if (
      privateJwk.kty !== 'OKP' ||
      privateJwk.crv !== 'Ed25519' ||
      typeof privateJwk.d !== 'string' ||
      publicJwk.kty !== 'OKP' ||
      publicJwk.crv !== 'Ed25519' ||
      typeof publicJwk.x !== 'string'
    ) {
      throw new SshSigningError('key_generation_failed');
    }
    seed32 = base64UrlDecode(privateJwk.d);
    pub32 = base64UrlDecode(publicJwk.x);
  } catch (error) {
    if (error instanceof SshSigningError) throw error;
    throw new SshSigningError('key_generation_failed');
  }
  if (seed32.length !== ED25519_SEED_BYTES || pub32.length !== ED25519_PUBLIC_KEY_BYTES) {
    throw new SshSigningError('key_generation_failed');
  }

  const privateKeyPem = encodeOpenSshPrivateKeyPem(seed32, pub32);
  let parsed: ParsedOpenSshEd25519PrivateKey;
  try {
    parsed = await parseOpenSshEd25519PrivateKey(privateKeyPem);
  } catch {
    throw new SshSigningError('key_generation_failed');
  }
  if (!bytesEqual(parsed.pub32, pub32)) throw new SshSigningError('key_generation_failed');
  return { privateKeyPem, publicKey: parsed.publicKey };
}

type CommitHeader = { name: string; value: string };

function findHeaderSeparator(bytes: Uint8Array): number {
  for (let index = 0; index + 1 < bytes.length; index += 1) {
    if (bytes[index] === 0x0a && bytes[index + 1] === 0x0a) return index;
  }
  return -1;
}

function splitHeaderLines(bytes: Uint8Array): string[] | null {
  const lines: string[] = [];
  let start = 0;
  for (let index = 0; index <= bytes.length; index += 1) {
    if (index !== bytes.length && bytes[index] !== 0x0a) continue;
    try {
      lines.push(textDecoder.decode(bytes.subarray(start, index)));
    } catch {
      return null;
    }
    start = index + 1;
  }
  return lines;
}

function parseHeader(line: string): CommitHeader | null {
  const space = line.indexOf(' ');
  if (space <= 0) return null;
  return { name: line.slice(0, space), value: line.slice(space + 1) };
}

const IDENT_PATTERN = /^([^<>\n]+) <([^<>\n]*)> ([0-9]{1,15}) ([+-][0-9]{4})$/;

function parseIdent(value: string): { email: string; timestamp: number; timezone: string } | null {
  const match = IDENT_PATTERN.exec(value);
  if (!match) return null;
  const [, , email, timestampText, timezone] = match;
  const timestamp = Number(timestampText);
  if (!Number.isSafeInteger(timestamp)) return null;
  const hours = Number(timezone.slice(1, 3));
  const minutes = Number(timezone.slice(3, 5));
  if (hours > 23 || minutes > 59) return null;
  return { email, timestamp, timezone };
}

/**
 * Validates the raw bytes of a Git commit object for SSH signing.
 *
 * Only the header slice before `\n\n` is parsed. The body may hold any bytes,
 * including a non-UTF-8 message, and is never decoded or re-encoded, because
 * the signature must cover the exact bytes Git wrote.
 */
export function validateGitCommitForSigning(
  bytes: Uint8Array,
  options: GitCommitValidationOptions = {}
): GitCommitValidationResult {
  if (!(bytes instanceof Uint8Array)) return { ok: false, reason: 'malformed_commit' };
  if (bytes.length === 0) return { ok: false, reason: 'malformed_commit' };
  if (bytes.length > MAX_COMMIT_BYTES) return { ok: false, reason: 'payload_too_large' };

  const separator = findHeaderSeparator(bytes);
  if (separator < 0) return { ok: false, reason: 'malformed_commit' };
  const lines = splitHeaderLines(bytes.subarray(0, separator));
  if (!lines || lines.length === 0) return { ok: false, reason: 'malformed_commit' };

  const tree = parseHeader(lines[0]);
  if (!tree || tree.name !== 'tree') return { ok: false, reason: 'malformed_commit' };
  if (/^[0-9a-f]{64}$/.test(tree.value)) return { ok: false, reason: 'not_a_sha1_commit' };
  if (!/^[0-9a-f]{40}$/.test(tree.value)) return { ok: false, reason: 'malformed_commit' };

  let author: { email: string; timestamp: number } | null = null;
  let committer: { email: string; timestamp: number } | null = null;
  let previousHeader: string | null = null;

  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.startsWith(' ')) {
      if (previousHeader !== 'mergetag')
        return { ok: false, reason: 'invalid_header_continuation' };
      continue;
    }
    const header = parseHeader(line);
    if (!header) return { ok: false, reason: 'malformed_commit' };
    if (header.name === 'gpgsig' || header.name === 'gpgsig-sha256') {
      return { ok: false, reason: 'already_signed' };
    }
    if (header.name === 'parent') {
      if (author || committer) return { ok: false, reason: 'malformed_commit' };
      if (/^[0-9a-f]{64}$/.test(header.value)) return { ok: false, reason: 'not_a_sha1_commit' };
      if (!/^[0-9a-f]{40}$/.test(header.value)) return { ok: false, reason: 'malformed_commit' };
      previousHeader = 'parent';
      continue;
    }
    if (header.name === 'author') {
      if (author || committer) return { ok: false, reason: 'author_missing_or_order_invalid' };
      const ident = parseIdent(header.value);
      if (!ident) return { ok: false, reason: 'malformed_commit' };
      author = ident;
      previousHeader = 'author';
      continue;
    }
    if (header.name === 'committer') {
      if (committer) return { ok: false, reason: 'committer_count_invalid' };
      if (!author) return { ok: false, reason: 'author_missing_or_order_invalid' };
      const ident = parseIdent(header.value);
      if (!ident) return { ok: false, reason: 'committer_malformed' };
      committer = ident;
      previousHeader = 'committer';
      continue;
    }
    if (!committer) return { ok: false, reason: 'malformed_commit' };
    previousHeader = header.name;
  }

  if (!author) return { ok: false, reason: 'author_missing_or_order_invalid' };
  if (!committer) return { ok: false, reason: 'committer_count_invalid' };

  if (
    options.expectedEmail !== undefined &&
    committer.email.toLowerCase() !== options.expectedEmail.toLowerCase()
  ) {
    return { ok: false, reason: 'committer_email_mismatch' };
  }
  if (
    options.nowMs !== undefined &&
    Math.abs(committer.timestamp * 1000 - options.nowMs) > COMMIT_CLOCK_SKEW_MS
  ) {
    return { ok: false, reason: 'committer_timestamp_skew' };
  }
  return { ok: true };
}

/**
 * Builds the signed-data blob for an SSHSIG over raw Git commit bytes: the
 * constant `SSHSIG` header, `git` namespace, empty reserved field, SHA-512 hash
 * name, and the SHA-512 digest of the commit. This 95-byte preimage is the
 * exact message given to a raw Ed25519 signer, including AWS KMS
 * (`ED25519_SHA_512`, `MessageType: RAW`), which requires a message below 4096
 * bytes.
 */
export async function buildGitCommitSshSigPreimage(commitBytes: Uint8Array): Promise<Uint8Array> {
  try {
    const digest = new Uint8Array(
      await crypto.subtle.digest('SHA-512', copyForCrypto(commitBytes))
    );
    return concatBytes(
      textEncoder.encode(SSHSIG_MAGIC),
      sshString(SSHSIG_NAMESPACE),
      sshString(''),
      sshString(SSHSIG_HASH_ALGORITHM),
      sshString(digest)
    );
  } catch {
    throw new SshSigningError('signing_failed');
  }
}

/** Verifies a raw 64-byte Ed25519 signature over the exact SSHSIG signed-data message. */
export async function verifyGitCommitSshSigRawSignature(
  publicKey: string,
  message: Uint8Array,
  signature: Uint8Array
): Promise<boolean> {
  if (signature.length !== ED25519_SIGNATURE_BYTES) return false;
  let parsed: ParsedOpenSshEd25519PublicKey;
  try {
    parsed = parseOpenSshEd25519PublicKey(publicKey);
  } catch {
    return false;
  }
  try {
    const key = await crypto.subtle.importKey(
      'raw',
      copyForCrypto(parsed.pub32),
      { name: 'Ed25519' },
      false,
      ['verify']
    );
    return await crypto.subtle.verify(
      'Ed25519',
      key,
      copyForCrypto(signature),
      copyForCrypto(message)
    );
  } catch {
    return false;
  }
}

function armorSshSig(publicKeyBlob: Uint8Array, signature: Uint8Array): string {
  const signatureBlob = concatBytes(sshString(SSH_ED25519_KEY_TYPE), sshString(signature));
  const blob = concatBytes(
    textEncoder.encode(SSHSIG_MAGIC),
    u32(1),
    sshString(publicKeyBlob),
    sshString(SSHSIG_NAMESPACE),
    sshString(''),
    sshString(SSHSIG_HASH_ALGORITHM),
    sshString(signatureBlob)
  );
  const encoded = base64Encode(blob);
  const lines: string[] = [];
  for (let index = 0; index < encoded.length; index += 70) {
    lines.push(encoded.slice(index, index + 70));
  }
  return `${SSHSIG_ARMOR_BEGIN}\n${lines.join('\n')}\n${SSHSIG_ARMOR_END}\n`;
}

/**
 * Signs untouched raw commit bytes through a raw Ed25519 signer and returns
 * OpenSSH SSHSIG armor. The returned signature is verified against the public
 * key over the same preimage before it is formatted, so a KMS key that does not
 * match the stored account record never yields a returned signature.
 */
export async function signGitCommitSshSigWithRawSigner(
  publicKey: string,
  commitBytes: Uint8Array,
  signRaw: RawEd25519Signer
): Promise<string> {
  const parsed = parseOpenSshEd25519PublicKey(publicKey);
  const preimage = await buildGitCommitSshSigPreimage(commitBytes);
  const signature = await signRaw(preimage);
  if (!(signature instanceof Uint8Array) || signature.length !== ED25519_SIGNATURE_BYTES) {
    throw new SshSigningError('signing_failed');
  }
  let valid: boolean;
  try {
    const key = await crypto.subtle.importKey(
      'raw',
      copyForCrypto(parsed.pub32),
      { name: 'Ed25519' },
      false,
      ['verify']
    );
    valid = await crypto.subtle.verify(
      'Ed25519',
      key,
      copyForCrypto(signature),
      copyForCrypto(preimage)
    );
  } catch {
    valid = false;
  }
  if (!valid) throw new SshSigningError('key_mismatch');
  return armorSshSig(parsed.publicKeyBlob, signature);
}

/**
 * Signs untouched raw commit bytes as an OpenSSH SSHSIG in the `git` namespace
 * with SHA-512, the format `gpg.ssh` and `ssh-keygen -Y sign` produce. This is
 * the legacy path for an uploaded OpenSSH private key; Kilo-managed KMS keys
 * use `signGitCommitSshSigWithRawSigner` with a KMS signer.
 */
export async function signGitCommitSshSig(
  privateKey: ParsedOpenSshEd25519PrivateKey,
  commitBytes: Uint8Array
): Promise<string> {
  try {
    return await signGitCommitSshSigWithRawSigner(
      privateKey.publicKey,
      commitBytes,
      async preimage => {
        try {
          const key = await importEd25519Seed(privateKey.seed32);
          const signature = await crypto.subtle.sign('Ed25519', key, copyForCrypto(preimage));
          return new Uint8Array(signature);
        } catch (error) {
          if (error instanceof SshSigningError) throw error;
          throw new SshSigningError('signing_failed');
        }
      }
    );
  } catch (error) {
    if (error instanceof SshSigningError) {
      if (error.reason === 'key_mismatch') throw new SshSigningError('signing_failed');
      throw error;
    }
    throw new SshSigningError('signing_failed');
  }
}
