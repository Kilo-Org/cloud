#!/usr/bin/env node
/**
 * Operator helper for Option B signed stack-proxy SSM releases.
 *
 * Generate an Ed25519 signing keypair:
 *   node sign-proxy-release.mjs --generate-key --key-id prod-2026-01 --out-dir ./keys
 *
 * Sign a built stack-proxy.mjs release artifact:
 *   node sign-proxy-release.mjs \
 *     --file ./stack-proxy.mjs \
 *     --url https://kilo-releases.s3.us-east-1.amazonaws.com/proxy/<sha256>/stack-proxy.mjs \
 *     --version 2026.12.08-1 \
 *     --key-id prod-2026-01 \
 *     --private-key ./keys/prod-2026-01.private.pem
 */
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

/** Must stay identical to canonicalProxyReleasePayload in services/sandbox-egress/src/proxy-updater.ts. */
export function canonicalProxyReleasePayload(manifest) {
  return Buffer.from(
    `kilo-proxy-release-v1\n${manifest.version}\n${manifest.url}\n${manifest.sha256}\n${manifest.keyId}\n`,
    'utf8'
  );
}

export function signProxyRelease({ bytes, url, version, keyId, privateKeyPem }) {
  const parsedUrl = new URL(url);
  if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password) {
    throw new Error('Release URL must be an HTTPS URL without credentials');
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const unsigned = { format: 1, version, url, sha256, keyId };
  const signature = sign(null, canonicalProxyReleasePayload(unsigned), privateKeyPem).toString(
    'base64'
  );
  return { ...unsigned, signature };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      'generate-key': { type: 'boolean' },
      'out-dir': { type: 'string' },
      file: { type: 'string' },
      url: { type: 'string' },
      version: { type: 'string' },
      'key-id': { type: 'string' },
      'private-key': { type: 'string' },
    },
  });
  if (values['generate-key']) {
    const keyId = values['key-id'];
    const outDir = values['out-dir'];
    if (!keyId || !outDir) throw new Error('--generate-key requires --key-id and --out-dir');
    // The trust store is the set of keys baked into the proxy image. Replacing it drops every
    // previously trusted key, so a new key must be added to the existing file by hand.
    const trustStorePath = join(outDir, 'release-keys.json');
    if (existsSync(trustStorePath)) {
      throw new Error(
        `Refusing to overwrite ${trustStorePath}: add the new public key to the existing trust store`
      );
    }
    mkdirSync(outDir, { recursive: true });
    const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    writeFileSync(join(outDir, `${keyId}.private.pem`), privateKey, { mode: 0o600 });
    writeFileSync(join(outDir, `${keyId}.public.pem`), publicKey, { mode: 0o644 });
    writeFileSync(
      join(outDir, 'release-keys.json'),
      JSON.stringify({ [keyId]: publicKey }, null, 2) + '\n',
      { mode: 0o644 }
    );
    console.log(`Generated Ed25519 keypair for ${keyId} in ${resolve(outDir)}`);
  } else {
    const { file, url, version } = values;
    const keyId = values['key-id'];
    const privateKeyPath = values['private-key'];
    if (!file || !url || !version || !keyId || !privateKeyPath) {
      throw new Error('Required: --file, --url, --version, --key-id, --private-key');
    }
    const manifest = signProxyRelease({
      bytes: readFileSync(file),
      url,
      version,
      keyId,
      privateKeyPem: readFileSync(privateKeyPath, 'utf8'),
    });
    console.log(JSON.stringify(manifest));
  }
}
