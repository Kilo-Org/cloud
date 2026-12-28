import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ATTESTATION_ALGORITHM,
  ATTESTATION_DIGEST_ALGORITHM,
  ATTESTATION_DOMAIN,
  LOCAL_OFFLINE_KEY_VERSION,
  ML_DSA_87_SIGNATURE_BYTES,
  buildAttestationPayload,
  computeSha512Hex,
  parseMlDsa87PublicKey,
  signArtifactLocally,
  verifyAttestationEnvelope,
} from './pqc-mldsa87-attest.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const PUBKEY_PATH = path.join(REPO_ROOT, 'config', 'pqc', 'release-mldsa87-public.json');
const KMS_VECTOR_PATH = path.join(
  REPO_ROOT,
  'config',
  'pqc',
  'release-mldsa87-kms-vector.attestation.json'
);
const CLI_PATH = path.join(HERE, 'pqc-mldsa87-attest.mjs');
const KMS_VECTOR_ARTIFACT = Buffer.from(
  '{"bomFormat":"CycloneDX","specVersion":"1.6","version":1,"metadata":{"component":{"name":"kilo-pqc-test-vector"}}}\n',
  'utf8'
);

describe('CNSA 2.0 SHA-512 + ML-DSA-87 release/SBOM attestation', () => {
  test('committed GCP Cloud KMS SPKI public key is valid ML-DSA-87', () => {
    const pem = fs.readFileSync(PUBKEY_PATH, 'utf8');
    const key = parseMlDsa87PublicKey(pem);
    assert.equal(key.type, 'public');
    assert.equal(key.asymmetricKeyType, 'ml-dsa-87');
  });

  test('verifies real GCP Cloud KMS PQ_SIGN_ML_DSA_87 signature vector offline', () => {
    const pem = fs.readFileSync(PUBKEY_PATH, 'utf8');
    const envelope = JSON.parse(fs.readFileSync(KMS_VECTOR_PATH, 'utf8'));
    const ok = verifyAttestationEnvelope(envelope, KMS_VECTOR_ARTIFACT, pem, {
      expectedArtifactName: 'vector-sbom.cyclonedx.json',
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.sha512, computeSha512Hex(KMS_VECTOR_ARTIFACT));
    assert.match(ok.kmsKeyVersion, /\/cryptoKeys\/release-mldsa87\/cryptoKeyVersions\/1$/);

    // Tampering a single byte in the signed artifact fails closed.
    const tampered = Buffer.from(KMS_VECTOR_ARTIFACT);
    tampered[0] ^= 0x01;
    const bad = verifyAttestationEnvelope(envelope, tampered, pem, {
      expectedArtifactName: 'vector-sbom.cyclonedx.json',
    });
    assert.equal(bad.ok, false);
    assert.equal(bad.reason, 'digest_mismatch');
  });

  test('local ML-DSA-87 sign & verify round-trip and negative security cases', () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ml-dsa-87');
    const { publicKey: otherPublicKey } = crypto.generateKeyPairSync('ml-dsa-87');
    const { publicKey: classicalEd25519Key } = crypto.generateKeyPairSync('ed25519');
    const { publicKey: smallerPqcKey } = crypto.generateKeyPairSync('ml-dsa-65');

    const artifactBytes = Buffer.from('kilo-runtime-bundle-cnsa-2.0-bytes', 'utf8');
    const envelope = signArtifactLocally({
      artifactName: 'runtime-linux-arm64.tar.zst',
      artifactBytes,
      subjectSha: '0123456789abcdef0123456789abcdef01234567',
      createdAt: '2026-12-20T23:00:00.000Z',
      privateKey,
    });

    assert.equal(envelope.algorithm, ATTESTATION_ALGORITHM);
    assert.equal(envelope.digestAlgorithm, ATTESTATION_DIGEST_ALGORITHM);
    assert.equal(envelope.domain, ATTESTATION_DOMAIN);
    assert.equal(envelope.kmsKeyVersion, LOCAL_OFFLINE_KEY_VERSION);
    assert.equal(Buffer.from(envelope.signatureBase64, 'base64').length, ML_DSA_87_SIGNATURE_BYTES);

    // Non-hex subjectSha rejected early
    assert.throws(() =>
      buildAttestationPayload({
        artifactName: 'runtime.tar.zst',
        sha512: envelope.sha512,
        subjectSha: 'not-a-git-sha',
        createdAt: envelope.createdAt,
        kmsKeyVersion: LOCAL_OFFLINE_KEY_VERSION,
      })
    );

    // Envelope header and unattested extra-field rejections
    assert.equal(
      verifyAttestationEnvelope({ ...envelope, version: 2 }, artifactBytes, publicKey).reason,
      'unsupported_version'
    );
    assert.equal(
      verifyAttestationEnvelope({ ...envelope, domain: 'other-v1' }, artifactBytes, publicKey)
        .reason,
      'invalid_domain'
    );
    assert.equal(
      verifyAttestationEnvelope({ ...envelope, algorithm: 'EdDSA' }, artifactBytes, publicKey)
        .reason,
      'unsupported_algorithm'
    );
    assert.equal(
      verifyAttestationEnvelope(
        { ...envelope, digestAlgorithm: 'SHA-256' },
        artifactBytes,
        publicKey
      ).reason,
      'unsupported_digest_algorithm'
    );
    assert.equal(
      verifyAttestationEnvelope({ ...envelope, unattested: true }, artifactBytes, publicKey).reason,
      'unexpected_envelope_fields'
    );

    const valid = verifyAttestationEnvelope(envelope, artifactBytes, publicKey, {
      expectedArtifactName: 'runtime-linux-arm64.tar.zst',
    });
    assert.equal(valid.ok, true);

    // Wrong ML-DSA-87 key rejected
    const wrongKey = verifyAttestationEnvelope(envelope, artifactBytes, otherPublicKey);
    assert.equal(wrongKey.ok, false);
    assert.equal(wrongKey.reason, 'signature_invalid');

    // Tampered envelope metadata rejected
    const tamperedMeta = verifyAttestationEnvelope(
      { ...envelope, subjectSha: 'ffffffffffffffffffffffffffffffffffffffff' },
      artifactBytes,
      publicKey
    );
    assert.equal(tamperedMeta.ok, false);
    assert.equal(tamperedMeta.reason, 'signature_invalid');

    // Artifact name mismatch rejected
    const wrongName = verifyAttestationEnvelope(envelope, artifactBytes, publicKey, {
      expectedArtifactName: 'other-bundle.tar.zst',
    });
    assert.equal(wrongName.ok, false);
    assert.equal(wrongName.reason, 'artifact_name_mismatch');

    // Downgrade to classical Ed25519 key rejected fail-closed
    const edResult = verifyAttestationEnvelope(envelope, artifactBytes, classicalEd25519Key);
    assert.equal(edResult.ok, false);
    assert.equal(edResult.reason, 'unsupported_key_type');

    // Downgrade to lower-security ML-DSA-65 key rejected fail-closed
    const ml65Result = verifyAttestationEnvelope(envelope, artifactBytes, smallerPqcKey);
    assert.equal(ml65Result.ok, false);
    assert.equal(ml65Result.reason, 'unsupported_key_type');

    // Non-canonical trailing base64 padding bits rejected fail-closed
    const lastCharIndex = envelope.signatureBase64.length - 3;
    const base64Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const origChar = envelope.signatureBase64[lastCharIndex];
    const altChar = base64Alphabet[(base64Alphabet.indexOf(origChar) + 1) % 64];
    const nonCanonicalSig =
      envelope.signatureBase64.slice(0, lastCharIndex) +
      altChar +
      envelope.signatureBase64.slice(lastCharIndex + 1);
    const nonCanonicalResult = verifyAttestationEnvelope(
      { ...envelope, signatureBase64: nonCanonicalSig },
      artifactBytes,
      publicKey
    );
    assert.equal(nonCanonicalResult.ok, false);
    assert.equal(nonCanonicalResult.reason, 'invalid_signature_encoding');

    // Truncated signature rejected before verification
    const truncatedSig = verifyAttestationEnvelope(
      { ...envelope, signatureBase64: Buffer.alloc(64).toString('base64') },
      artifactBytes,
      publicKey
    );
    assert.equal(truncatedSig.ok, false);
    assert.equal(truncatedSig.reason, 'invalid_signature_length');
  });

  test('CLI digest, prepare, assemble, and verify workflow end-to-end', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kilo-pqc-attest-'));
    try {
      const artifactFile = path.join(tmpDir, 'cloud-sbom.cyclonedx.json');
      const payloadFile = path.join(tmpDir, 'payload.bin');
      const metaFile = path.join(tmpDir, 'meta.json');
      const sigFile = path.join(tmpDir, 'sig.bin');
      const attestFile = path.join(tmpDir, 'attest.json');
      const pubFile = path.join(tmpDir, 'pub.pem');

      fs.writeFileSync(artifactFile, KMS_VECTOR_ARTIFACT);
      const { publicKey, privateKey } = crypto.generateKeyPairSync('ml-dsa-87');
      fs.writeFileSync(pubFile, publicKey.export({ format: 'pem', type: 'spki' }));

      const digestOut = execFileSync(process.execPath, [CLI_PATH, 'digest', artifactFile], {
        encoding: 'utf8',
      });
      assert.match(digestOut, /^[0-9a-f]{128} {2}cloud-sbom\.cyclonedx\.json\n$/);

      execFileSync(process.execPath, [
        CLI_PATH,
        'prepare',
        artifactFile,
        '--subject-sha',
        '1111111111111111111111111111111111111111',
        '--created-at',
        '2026-12-20T23:00:00.000Z',
        '--payload-out',
        payloadFile,
        '--meta-out',
        metaFile,
      ]);

      const sig = crypto.sign(null, fs.readFileSync(payloadFile), privateKey);
      fs.writeFileSync(sigFile, sig);

      execFileSync(process.execPath, [
        CLI_PATH,
        'assemble',
        '--meta',
        metaFile,
        '--signature-file',
        sigFile,
        '--out',
        attestFile,
      ]);

      const verifyOut = execFileSync(
        process.execPath,
        [
          CLI_PATH,
          'verify',
          artifactFile,
          '--attestation',
          attestFile,
          '--pubkey',
          pubFile,
          '--expected-name',
          'cloud-sbom.cyclonedx.json',
        ],
        { encoding: 'utf8' }
      );
      assert.match(verifyOut, /^OK ml-dsa-87 sha512=[0-9a-f]{128} key=/);

      // Default --expected-name binds to basename fail-closed
      const renamedFile = path.join(tmpDir, 'renamed-sbom.cyclonedx.json');
      fs.copyFileSync(artifactFile, renamedFile);
      const renamedRun = spawnSync(
        process.execPath,
        [CLI_PATH, 'verify', renamedFile, '--attestation', attestFile, '--pubkey', pubFile],
        { encoding: 'utf8' }
      );
      assert.equal(renamedRun.status, 1);
      assert.match(renamedRun.stderr, /ATTESTATION FAILED \(artifact_name_mismatch\)/);

      // Tampered artifact exits non-zero and reports digest_mismatch
      fs.writeFileSync(artifactFile, Buffer.concat([KMS_VECTOR_ARTIFACT, Buffer.from('x')]));
      const tamperedRun = spawnSync(
        process.execPath,
        [CLI_PATH, 'verify', artifactFile, '--attestation', attestFile, '--pubkey', pubFile],
        { encoding: 'utf8' }
      );
      assert.equal(tamperedRun.status, 1);
      assert.match(tamperedRun.stderr, /ATTESTATION FAILED \(digest_mismatch\)/);

      // assemble rejects unattested extra keys in meta.json
      const badMetaFile = path.join(tmpDir, 'bad-meta.json');
      const parsedMeta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      fs.writeFileSync(badMetaFile, JSON.stringify({ ...parsedMeta, extraField: 'injected' }));
      const badAssemble = spawnSync(
        process.execPath,
        [
          CLI_PATH,
          'assemble',
          '--meta',
          badMetaFile,
          '--signature-file',
          sigFile,
          '--out',
          path.join(tmpDir, 'bad-attest.json'),
        ],
        { encoding: 'utf8' }
      );
      assert.equal(badAssemble.status, 1);
      assert.match(badAssemble.stderr, /Unexpected field\(s\) in meta file: extraField/);

      // Mistyped security flags must fail closed instead of silently skipping checks
      const unknownFlagRun = spawnSync(
        process.execPath,
        [
          CLI_PATH,
          'verify',
          artifactFile,
          '--attestation',
          attestFile,
          '--pubkey',
          pubFile,
          '--expected-artifact-name',
          'cloud-sbom.cyclonedx.json',
        ],
        { encoding: 'utf8' }
      );
      assert.equal(unknownFlagRun.status, 1);
      assert.match(unknownFlagRun.stderr, /Unknown flag --expected-artifact-name/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
