#!/usr/bin/env node
/**
 * CNSA 2.0 release & SBOM artifact attestation helper (`SHA-512` + FIPS 204 `ML-DSA-87`).
 *
 * Signs or verifies canonical artifact envelopes backed by GCP Cloud KMS
 * (`projects/kilocode/locations/global/keyRings/kilo-pqc-signing/cryptoKeys/release-mldsa87`,
 * `PQ_SIGN_ML_DSA_87`) or any SPKI-encoded `ML-DSA-87` public key using Node 24's built-in
 * OpenSSL 3.5+ `node:crypto` primitives with zero third-party dependencies.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ATTESTATION_VERSION = 1;
export const ATTESTATION_DOMAIN = 'kilo-pqc-attestation-v1';
export const ATTESTATION_ALGORITHM = 'ML-DSA-87';
export const ATTESTATION_DIGEST_ALGORITHM = 'SHA-512';
/** Exact FIPS 204 ML-DSA-87 raw signature byte length. */
export const ML_DSA_87_SIGNATURE_BYTES = 4627;

export const DEFAULT_KMS_KEY_VERSION =
  'projects/kilocode/locations/global/keyRings/kilo-pqc-signing/cryptoKeys/release-mldsa87/cryptoKeyVersions/1';
export const LOCAL_OFFLINE_KEY_VERSION = 'local-offline-ml-dsa-87';

const HEX_SHA512_RE = /^[0-9a-f]{128}$/;
const GIT_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const STREAM_CHUNK_BYTES = 1024 * 1024;

const ALLOWED_META_KEYS = new Set([
  'version',
  'domain',
  'algorithm',
  'digestAlgorithm',
  'artifactName',
  'sha512',
  'subjectSha',
  'createdAt',
  'kmsKeyVersion',
]);

const ALLOWED_ENVELOPE_KEYS = new Set([...ALLOWED_META_KEYS, 'signatureBase64']);

/**
 * Compute lowercase hexadecimal SHA-512 digest of `bytes`.
 * @param {Buffer | Uint8Array} bytes
 * @returns {string}
 */
export function computeSha512Hex(bytes) {
  return crypto.createHash('sha512').update(bytes).digest('hex');
}

/**
 * Stream a file in 1 MiB chunks to compute its lowercase hexadecimal SHA-512 digest
 * without buffering multi-gigabyte release archives in memory.
 * @param {string} filePath
 * @returns {string}
 */
export function computeFileSha512Hex(filePath) {
  const hash = crypto.createHash('sha512');
  const fd = fs.openSync(filePath, 'r');
  try {
    const chunk = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    while (true) {
      const bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      hash.update(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/**
 * Compute a deterministic canonical payload buffer signed by `ML-DSA-87`.
 * Domain separation prevents cross-protocol signature replay.
 * @param {{
 *   artifactName: string,
 *   sha512: string,
 *   subjectSha: string,
 *   createdAt: string,
 *   kmsKeyVersion: string,
 * }} input
 * @returns {Buffer}
 */
export function buildAttestationPayload(input) {
  if (!input || typeof input !== 'object') {
    throw new TypeError('Attestation payload input must be an object');
  }
  const { artifactName, sha512, subjectSha, createdAt, kmsKeyVersion } = input;
  if (
    typeof artifactName !== 'string' ||
    artifactName.length === 0 ||
    artifactName.includes('\n')
  ) {
    throw new TypeError('artifactName must be a non-empty single-line string');
  }
  if (typeof sha512 !== 'string' || !HEX_SHA512_RE.test(sha512)) {
    throw new TypeError('sha512 must be a 128-character lowercase hex SHA-512 digest');
  }
  if (typeof subjectSha !== 'string' || !GIT_SHA_RE.test(subjectSha)) {
    throw new TypeError('subjectSha must be a 40- or 64-character lowercase hex git commit SHA');
  }
  if (typeof createdAt !== 'string' || !ISO_TIMESTAMP_RE.test(createdAt)) {
    throw new TypeError('createdAt must be an ISO-8601 UTC timestamp');
  }
  if (
    typeof kmsKeyVersion !== 'string' ||
    kmsKeyVersion.length === 0 ||
    kmsKeyVersion.includes('\n')
  ) {
    throw new TypeError('kmsKeyVersion must be a non-empty single-line string');
  }

  const canonical = JSON.stringify({
    version: ATTESTATION_VERSION,
    algorithm: ATTESTATION_ALGORITHM,
    digestAlgorithm: ATTESTATION_DIGEST_ALGORITHM,
    artifactName,
    sha512,
    subjectSha,
    createdAt,
    kmsKeyVersion,
  });
  return Buffer.from(`${ATTESTATION_DOMAIN}\n${canonical}\n`, 'utf8');
}

/**
 * Parse and validate an SPKI `ML-DSA-87` public key from raw PEM or a `{ spkiPem }` JSON document.
 * Fail-closed on classical or smaller PQC keys.
 * @param {string | Buffer} publicKeyInput
 * @returns {crypto.KeyObject}
 */
export function parseMlDsa87PublicKey(publicKeyInput) {
  let pem = publicKeyInput;
  if (typeof publicKeyInput === 'string' && publicKeyInput.trimStart().startsWith('{')) {
    const parsed = JSON.parse(publicKeyInput);
    if (!parsed || typeof parsed.spkiPem !== 'string') {
      throw new Error('JSON public key file must contain a string "spkiPem" field');
    }
    pem = parsed.spkiPem;
  }
  const key = crypto.createPublicKey(pem);
  if (key.type !== 'public') {
    throw new Error(`Expected public key, received ${key.type}`);
  }
  if (key.asymmetricKeyType !== 'ml-dsa-87') {
    throw new Error(
      `Unsupported key type "${String(key.asymmetricKeyType)}": CNSA 2.0 requires ml-dsa-87`
    );
  }
  return key;
}

/**
 * Sign an artifact buffer locally with an `ML-DSA-87` private key (used by tests and offline signers).
 * Production signing uses GCP Cloud KMS `asymmetric-sign` over `buildAttestationPayload(...)`.
 * @param {{
 *   artifactName: string,
 *   artifactBytes: Buffer | Uint8Array,
 *   subjectSha: string,
 *   createdAt?: string,
 *   kmsKeyVersion?: string,
 *   privateKey: crypto.KeyObject | string | Buffer,
 * }} input
 */
export function signArtifactLocally(input) {
  const sha512 = computeSha512Hex(input.artifactBytes);
  const createdAt = input.createdAt ?? new Date().toISOString();
  const kmsKeyVersion = input.kmsKeyVersion ?? LOCAL_OFFLINE_KEY_VERSION;
  const payload = buildAttestationPayload({
    artifactName: input.artifactName,
    sha512,
    subjectSha: input.subjectSha,
    createdAt,
    kmsKeyVersion,
  });
  const key =
    input.privateKey instanceof crypto.KeyObject
      ? input.privateKey
      : crypto.createPrivateKey(input.privateKey);
  if (key.asymmetricKeyType !== 'ml-dsa-87') {
    throw new Error(
      `Unsupported signing key type "${String(key.asymmetricKeyType)}": CNSA 2.0 requires ml-dsa-87`
    );
  }
  const signature = crypto.sign(null, payload, key);
  return {
    version: ATTESTATION_VERSION,
    domain: ATTESTATION_DOMAIN,
    algorithm: ATTESTATION_ALGORITHM,
    digestAlgorithm: ATTESTATION_DIGEST_ALGORITHM,
    artifactName: input.artifactName,
    sha512,
    subjectSha: input.subjectSha,
    createdAt,
    kmsKeyVersion,
    signatureBase64: signature.toString('base64'),
  };
}

/**
 * Verify a CNSA 2.0 `SHA-512` + `ML-DSA-87` attestation envelope against a precomputed lowercase
 * hex SHA-512 digest (for streaming verification of large release archives).
 * Returns `{ ok: true, sha512, kmsKeyVersion }` or `{ ok: false, reason, detail }`.
 * @param {unknown} envelope
 * @param {string} actualSha512
 * @param {string | Buffer | crypto.KeyObject} publicKeyInput
 * @param {{ expectedArtifactName?: string }} [options]
 */
export function verifyAttestationEnvelopeDigest(
  envelope,
  actualSha512,
  publicKeyInput,
  options = {}
) {
  if (typeof actualSha512 !== 'string' || !HEX_SHA512_RE.test(actualSha512)) {
    return {
      ok: false,
      reason: 'invalid_digest',
      detail: 'actualSha512 must be a 128-character lowercase hex SHA-512 digest',
    };
  }
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    return { ok: false, reason: 'invalid_envelope', detail: 'Envelope must be a JSON object' };
  }
  const rec = /** @type {Record<string, unknown>} */ (envelope);
  const unknownKeys = Object.keys(rec).filter(k => !ALLOWED_ENVELOPE_KEYS.has(k));
  if (unknownKeys.length > 0) {
    return {
      ok: false,
      reason: 'unexpected_envelope_fields',
      detail: `Unexpected unattested field(s) in envelope: ${unknownKeys.join(', ')}`,
    };
  }
  if (rec.version !== ATTESTATION_VERSION) {
    return {
      ok: false,
      reason: 'unsupported_version',
      detail: `Expected version ${ATTESTATION_VERSION}`,
    };
  }
  if (rec.domain !== ATTESTATION_DOMAIN) {
    return { ok: false, reason: 'invalid_domain', detail: `Expected domain ${ATTESTATION_DOMAIN}` };
  }
  if (rec.algorithm !== ATTESTATION_ALGORITHM) {
    return {
      ok: false,
      reason: 'unsupported_algorithm',
      detail: `Expected algorithm ${ATTESTATION_ALGORITHM}`,
    };
  }
  if (rec.digestAlgorithm !== ATTESTATION_DIGEST_ALGORITHM) {
    return {
      ok: false,
      reason: 'unsupported_digest_algorithm',
      detail: `Expected digestAlgorithm ${ATTESTATION_DIGEST_ALGORITHM}`,
    };
  }

  let key;
  try {
    key =
      publicKeyInput instanceof crypto.KeyObject
        ? publicKeyInput
        : parseMlDsa87PublicKey(publicKeyInput);
    if (key.type !== 'public' || key.asymmetricKeyType !== 'ml-dsa-87') {
      return {
        ok: false,
        reason: 'unsupported_key_type',
        detail: `Expected ml-dsa-87 public key, got ${String(key.asymmetricKeyType)}`,
      };
    }
  } catch (err) {
    return {
      ok: false,
      reason: 'unsupported_key_type',
      detail: err instanceof Error ? err.message : String(err),
    };
  }

  let canonicalPayload;
  try {
    canonicalPayload = buildAttestationPayload({
      artifactName: /** @type {string} */ (rec.artifactName),
      sha512: /** @type {string} */ (rec.sha512),
      subjectSha: /** @type {string} */ (rec.subjectSha),
      createdAt: /** @type {string} */ (rec.createdAt),
      kmsKeyVersion: /** @type {string} */ (rec.kmsKeyVersion),
    });
  } catch (err) {
    return {
      ok: false,
      reason: 'invalid_envelope',
      detail: err instanceof Error ? err.message : String(err),
    };
  }

  if (
    options.expectedArtifactName !== undefined &&
    rec.artifactName !== options.expectedArtifactName
  ) {
    return {
      ok: false,
      reason: 'artifact_name_mismatch',
      detail: `Expected artifactName "${options.expectedArtifactName}", got "${String(rec.artifactName)}"`,
    };
  }

  const expectedBuf = Buffer.from(/** @type {string} */ (rec.sha512), 'hex');
  const actualBuf = Buffer.from(actualSha512, 'hex');
  if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
    return {
      ok: false,
      reason: 'digest_mismatch',
      detail: `Artifact SHA-512 mismatch`,
    };
  }

  if (typeof rec.signatureBase64 !== 'string' || rec.signatureBase64.length === 0) {
    return {
      ok: false,
      reason: 'invalid_signature_encoding',
      detail: 'signatureBase64 must be a non-empty canonical base64 string',
    };
  }
  const sigBytes = Buffer.from(rec.signatureBase64, 'base64');
  if (sigBytes.toString('base64') !== rec.signatureBase64) {
    return {
      ok: false,
      reason: 'invalid_signature_encoding',
      detail: 'signatureBase64 must use canonical base64 encoding with zero trailing padding bits',
    };
  }
  if (sigBytes.length !== ML_DSA_87_SIGNATURE_BYTES) {
    return {
      ok: false,
      reason: 'invalid_signature_length',
      detail: `Expected ${ML_DSA_87_SIGNATURE_BYTES}-byte ML-DSA-87 signature, got ${sigBytes.length}`,
    };
  }

  const verified = crypto.verify(null, canonicalPayload, key, sigBytes);
  if (!verified) {
    return {
      ok: false,
      reason: 'signature_invalid',
      detail: 'ML-DSA-87 signature verification failed',
    };
  }

  return {
    ok: true,
    sha512: actualSha512,
    kmsKeyVersion: /** @type {string} */ (rec.kmsKeyVersion),
  };
}

/**
 * Verify a CNSA 2.0 `SHA-512` + `ML-DSA-87` attestation envelope against raw artifact bytes.
 * Returns `{ ok: true, sha512, kmsKeyVersion }` or `{ ok: false, reason, detail }`.
 * @param {unknown} envelope
 * @param {Buffer | Uint8Array} artifactBytes
 * @param {string | Buffer | crypto.KeyObject} publicKeyInput
 * @param {{ expectedArtifactName?: string }} [options]
 */
export function verifyAttestationEnvelope(envelope, artifactBytes, publicKeyInput, options = {}) {
  return verifyAttestationEnvelopeDigest(
    envelope,
    computeSha512Hex(artifactBytes),
    publicKeyInput,
    options
  );
}

function defaultPublicKeyPath() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', 'config', 'pqc', 'release-mldsa87-public.json');
}

function parseFlags(argv, command, allowedFlags, expectedPositionals) {
  const allowed = new Set(allowedFlags);
  const positional = [];
  const flags = new Map();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      if (!allowed.has(key)) {
        throw new Error(`Unknown flag --${key} for "${command}"`);
      }
      if (flags.has(key)) {
        throw new Error(`Duplicate flag --${key} for "${command}"`);
      }
      const val = argv[i + 1];
      if (val === undefined || val.startsWith('--')) {
        throw new Error(`Missing value for --${key}`);
      }
      flags.set(key, val);
      i++;
    } else {
      positional.push(arg);
    }
  }
  if (positional.length !== expectedPositionals) {
    throw new Error(
      `Expected ${expectedPositionals} positional argument(s) for "${command}", received ${positional.length}`
    );
  }
  return { positional, flags };
}

function runCli(argv) {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h') {
    process.stdout.write(
      'Usage:\n' +
        '  node scripts/pqc-mldsa87-attest.mjs digest <artifact-file>\n' +
        '  node scripts/pqc-mldsa87-attest.mjs prepare <artifact-file> --subject-sha <sha> --payload-out <file> --meta-out <file> [--artifact-name <name>] [--kms-key-version <name>] [--created-at <iso>]\n' +
        '  node scripts/pqc-mldsa87-attest.mjs assemble --meta <meta.json> --signature-file <sig.bin> --out <attestation.json>\n' +
        '  node scripts/pqc-mldsa87-attest.mjs verify <artifact-file> --attestation <attestation.json> [--pubkey <pem>] [--expected-name <name>]\n'
    );
    return 0;
  }

  if (command === 'digest') {
    const { positional } = parseFlags(rest, 'digest', [], 1);
    const [filePath] = positional;
    const digest = computeFileSha512Hex(filePath);
    process.stdout.write(`${digest}  ${path.basename(filePath)}\n`);
    return 0;
  }

  if (command === 'prepare') {
    const { positional, flags } = parseFlags(
      rest,
      'prepare',
      ['subject-sha', 'payload-out', 'meta-out', 'artifact-name', 'kms-key-version', 'created-at'],
      1
    );
    const [filePath] = positional;
    const subjectSha = flags.get('subject-sha');
    const payloadOut = flags.get('payload-out');
    const metaOut = flags.get('meta-out');
    if (!subjectSha || !payloadOut || !metaOut) {
      throw new Error('prepare requires --subject-sha, --payload-out, and --meta-out');
    }
    const artifactName = flags.get('artifact-name') ?? path.basename(filePath);
    const createdAt = flags.get('created-at') ?? new Date().toISOString();
    const kmsKeyVersion = flags.get('kms-key-version') ?? DEFAULT_KMS_KEY_VERSION;
    const sha512 = computeFileSha512Hex(filePath);
    const payload = buildAttestationPayload({
      artifactName,
      sha512,
      subjectSha,
      createdAt,
      kmsKeyVersion,
    });
    fs.writeFileSync(payloadOut, payload);
    fs.writeFileSync(
      metaOut,
      `${JSON.stringify(
        {
          version: ATTESTATION_VERSION,
          domain: ATTESTATION_DOMAIN,
          algorithm: ATTESTATION_ALGORITHM,
          digestAlgorithm: ATTESTATION_DIGEST_ALGORITHM,
          artifactName,
          sha512,
          subjectSha,
          createdAt,
          kmsKeyVersion,
        },
        null,
        2
      )}\n`
    );
    return 0;
  }

  if (command === 'assemble') {
    const { flags } = parseFlags(rest, 'assemble', ['meta', 'signature-file', 'out'], 0);
    const metaPath = flags.get('meta');
    const sigPath = flags.get('signature-file');
    const outPath = flags.get('out');
    if (!metaPath || !sigPath || !outPath) {
      throw new Error('assemble requires --meta, --signature-file, and --out');
    }
    const rawMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (!rawMeta || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) {
      throw new Error('meta file must contain a JSON object');
    }
    const unknownMetaKeys = Object.keys(rawMeta).filter(k => !ALLOWED_META_KEYS.has(k));
    if (unknownMetaKeys.length > 0) {
      throw new Error(`Unexpected field(s) in meta file: ${unknownMetaKeys.join(', ')}`);
    }
    if (
      rawMeta.version !== ATTESTATION_VERSION ||
      rawMeta.domain !== ATTESTATION_DOMAIN ||
      rawMeta.algorithm !== ATTESTATION_ALGORITHM ||
      rawMeta.digestAlgorithm !== ATTESTATION_DIGEST_ALGORITHM
    ) {
      throw new Error('meta file header fields do not match CNSA 2.0 ML-DSA-87 / SHA-512 v1');
    }
    // Validate every canonical signed field before writing the envelope.
    buildAttestationPayload({
      artifactName: rawMeta.artifactName,
      sha512: rawMeta.sha512,
      subjectSha: rawMeta.subjectSha,
      createdAt: rawMeta.createdAt,
      kmsKeyVersion: rawMeta.kmsKeyVersion,
    });
    const sig = fs.readFileSync(sigPath);
    if (sig.length !== ML_DSA_87_SIGNATURE_BYTES) {
      throw new Error(
        `Expected ${ML_DSA_87_SIGNATURE_BYTES}-byte ML-DSA-87 signature, got ${sig.length}`
      );
    }
    const envelope = {
      version: ATTESTATION_VERSION,
      domain: ATTESTATION_DOMAIN,
      algorithm: ATTESTATION_ALGORITHM,
      digestAlgorithm: ATTESTATION_DIGEST_ALGORITHM,
      artifactName: rawMeta.artifactName,
      sha512: rawMeta.sha512,
      subjectSha: rawMeta.subjectSha,
      createdAt: rawMeta.createdAt,
      kmsKeyVersion: rawMeta.kmsKeyVersion,
      signatureBase64: sig.toString('base64'),
    };
    fs.writeFileSync(outPath, `${JSON.stringify(envelope, null, 2)}\n`);
    return 0;
  }

  if (command === 'verify') {
    const { positional, flags } = parseFlags(
      rest,
      'verify',
      ['attestation', 'pubkey', 'expected-name'],
      1
    );
    const [filePath] = positional;
    const attestationPath = flags.get('attestation');
    if (!attestationPath) {
      throw new Error('verify requires --attestation <attestation.json>');
    }
    const pubkeyPath = flags.get('pubkey') ?? defaultPublicKeyPath();
    // Fail-closed: bind artifactName to the verified file's basename unless explicitly overridden.
    const expectedArtifactName = flags.get('expected-name') ?? path.basename(filePath);
    const envelope = JSON.parse(fs.readFileSync(attestationPath, 'utf8'));
    const actualSha512 = computeFileSha512Hex(filePath);
    const pubkeyPem = fs.readFileSync(pubkeyPath, 'utf8');
    const result = verifyAttestationEnvelopeDigest(envelope, actualSha512, pubkeyPem, {
      expectedArtifactName,
    });
    if (!result.ok) {
      process.stderr.write(`ATTESTATION FAILED (${result.reason}): ${result.detail}\n`);
      return 1;
    }
    process.stdout.write(`OK ml-dsa-87 sha512=${result.sha512} key=${result.kmsKeyVersion}\n`);
    return 0;
  }

  throw new Error(`Unknown command "${command}"`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = runCli(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
