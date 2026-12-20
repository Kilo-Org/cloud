import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, link, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  PROXY_RELEASE_KEY_ID_PATTERN,
  PROXY_RELEASE_SHA256_PATTERN,
} from './proxy-release-contract.mjs';

const image = new URL('./', import.meta.url);
const runtime = new URL('../runtime/', import.meta.url);
const proxyEntry = fileURLToPath(new URL('../../../../sandbox-egress/src/stack-proxy.ts', image));
const claimEntry = fileURLToPath(new URL('../../../../sandbox-egress/src/proxy-claim.ts', image));
const updaterEntry = fileURLToPath(
  new URL('../../../../sandbox-egress/src/proxy-updater.ts', image)
);

/** Every file of the release layer, installed by `install` on a base image build host. */
export const BUNDLE_FILES = [
  'install',
  'kilo-role',
  'netplan.yaml',
  'pin-resolver',
  'run-proxy',
  'release-keys.json',
  'sysctl-kilo-proxy.conf',
  'timesyncd.conf',
  'kilo-role.service',
  'kilo-proxy.service',
  'kilo-proxy-dns.service',
  'kilo-proxy-resolver.service',
  'kilo-proxy-claim.service',
  'kilo-proxy-signal.service',
  'kilo-proxy-reclaim.service',
  'kilo-proxy-reclaim.timer',
  'kilo-proxy-updater.service',
  'kilo-proxy-updater.timer',
  'kilo-sandbox.service',
];
export const RUNTIME_FILES = ['launch-document.mjs', 'sandbox-launch.mjs'];
const BUILT_FILES = ['stack-proxy.mjs', 'proxy-claim.mjs', 'proxy-updater.mjs'];
async function hash(path) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest('hex');
}

const PUBLIC_KEY_PEM =
  /^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END PUBLIC KEY-----$/;

async function readReleaseKeys(path) {
  const content = await readFile(path, 'utf8');
  let keys;
  try {
    keys = JSON.parse(content);
  } catch {
    throw new Error('The release trust store must be a JSON object');
  }
  if (!keys || typeof keys !== 'object' || Array.isArray(keys) || !Object.keys(keys).length) {
    throw new Error('The release trust store must contain at least one Ed25519 public key');
  }
  const publicKeys = Object.entries(keys).map(([id, pem]) => {
    let key;
    if (
      PROXY_RELEASE_KEY_ID_PATTERN.test(id) &&
      typeof pem === 'string' &&
      PUBLIC_KEY_PEM.test(pem.trim())
    ) {
      try {
        key = createPublicKey(pem);
      } catch {
        // Report the same error for malformed and unsupported key data.
      }
    }
    if (key?.asymmetricKeyType !== 'ed25519') {
      throw new Error('The release trust store contains an invalid Ed25519 public key or key ID');
    }
    return [id, key.export({ type: 'spki', format: 'pem' })];
  });
  return `${JSON.stringify(Object.fromEntries(publicKeys), null, 2)}\n`;
}

/**
 * The archives of each runtime release, read from a directory with the runtime bucket's layout.
 * A sandbox reuses an archive in /opt/kilo-cloud/archives when its hash and size match the
 * release the Worker sends, so the image skips the download for these releases.
 */
async function runtimeArchives(root, releases) {
  if (releases.length === 0) throw new Error('At least one runtime release is required');
  const archives = new Map();
  for (const release of releases) {
    if (!PROXY_RELEASE_SHA256_PATTERN.test(release)) throw new Error('Invalid runtime release');
    const bytes = await readFile(join(root, `runtime-artifacts/v1/releases/${release}.json`));
    if (createHash('sha256').update(bytes).digest('hex') !== release)
      throw new Error('Runtime release does not match its hash');
    for (const artifact of JSON.parse(bytes.toString('utf8')).artifacts) {
      if (!PROXY_RELEASE_SHA256_PATTERN.test(artifact.sha256))
        throw new Error('Invalid runtime artifact');
      const file = join(root, `runtime-artifacts/v1/objects/${artifact.sha256}`);
      const payload = await readFile(file);
      if (
        payload.byteLength !== artifact.transferBytes ||
        createHash('sha256').update(payload).digest('hex') !== artifact.sha256
      )
        throw new Error('Runtime artifact does not match its release');
      archives.set(`runtime/${artifact.sha256}.tar.zst`, file);
    }
  }
  return archives;
}

/**
 * `runtimeStore` names a directory with the runtime bucket layout and the releases to bake. Without
 * it the image has no runtime archives, and each VM downloads its runtime on first use, as it does
 * whenever the Worker's release differs from the baked one.
 */
export async function buildBundle(output, runtimeStore, options = {}) {
  const destination = resolve(output);
  const archives = runtimeStore
    ? await runtimeArchives(runtimeStore.root, runtimeStore.releases)
    : new Map();
  const temporary = await mkdtemp(join(tmpdir(), 'kilo-ec2-image-'));
  const archive = `${destination}.partial-${process.pid}`;
  try {
    const keyFile = 'release-keys.json';
    const keySource = options.releaseKeys ? resolve(options.releaseKeys) : new URL(keyFile, image);
    const releaseKeys = await readReleaseKeys(keySource);
    await Promise.all([
      ...BUNDLE_FILES.filter(name => name !== keyFile).map(name =>
        copyFile(new URL(name, image), join(temporary, name))
      ),
      writeFile(join(temporary, keyFile), releaseKeys),
      ...RUNTIME_FILES.map(name => copyFile(new URL(name, runtime), join(temporary, name))),
    ]);
    await mkdir(join(temporary, 'runtime'));
    await Promise.all(
      [...archives].map(([name, source]) => copyFile(source, join(temporary, name)))
    );
    for (const [source, outName] of [
      [proxyEntry, 'stack-proxy.mjs'],
      [claimEntry, 'proxy-claim.mjs'],
      [updaterEntry, 'proxy-updater.mjs'],
    ]) {
      execFileSync(
        'bun',
        ['build', source, '--target=node', '--outfile=' + join(temporary, outName)],
        { stdio: ['ignore', 'ignore', 'inherit'] }
      );
    }
    const content = [...BUNDLE_FILES, ...RUNTIME_FILES, ...BUILT_FILES, ...archives.keys()];
    const manifest = await Promise.all(
      content.map(async name => `${await hash(join(temporary, name))}  ${name}`)
    );
    await writeFile(join(temporary, 'manifest.sha256'), `${manifest.join('\n')}\n`);
    execFileSync('tar', [
      '-C',
      temporary,
      '-czf',
      archive,
      ...content.map(name => './' + name),
      './manifest.sha256',
    ]);
    await link(archive, destination);
    return { sha256: await hash(destination), files: [...content, 'manifest.sha256'] };
  } finally {
    await rm(archive, { force: true });
    await rm(temporary, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({
      options: {
        out: { type: 'string' },
        runtime: { type: 'string' },
        release: { type: 'string', multiple: true },
        'release-keys': { type: 'string' },
      },
    });
    if (!values.out) throw new Error('Missing arguments');
    if (values.release && !values.runtime) throw new Error('--release needs --runtime');
    const bundle = await buildBundle(
      values.out,
      values.runtime ? { root: values.runtime, releases: values.release ?? [] } : undefined,
      { releaseKeys: values['release-keys'] }
    );
    console.log(JSON.stringify(bundle));
  } catch (error) {
    console.error(
      `EC2 image bundle failed: ${error instanceof Error ? error.message : 'unknown error'}.`,
      'Use --out <new-file> [--runtime <dir> --release <descriptor-sha256>...]'
    );
    process.exitCode = 1;
  }
}
