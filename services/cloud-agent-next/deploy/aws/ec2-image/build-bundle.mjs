import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey } from 'node:crypto';
import { createReadStream, readFileSync } from 'node:fs';
import { copyFile, link, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  runtimeArtifactObjectKey,
  runtimeArtifactReleaseKey,
} from '../../../src/sandbox-control/runtime-artifact-keys.ts';
import {
  KEY_ID_PATTERN,
  PROXY_RELEASE_SIGNING_ALGORITHMS,
} from '../../../../sandbox-egress/src/proxy-release.ts';

const image = new URL('./', import.meta.url);
const runtime = new URL('../runtime/', import.meta.url);
const proxyEntry = fileURLToPath(new URL('../../../../sandbox-egress/src/stack-proxy.ts', image));
const proxyConstantsEntry = fileURLToPath(
  new URL('../../../../../packages/worker-utils/src/aws-stack-proxy-constants.mjs', image)
);
const claimEntry = fileURLToPath(new URL('../../../../sandbox-egress/src/proxy-claim.ts', image));
const updaterEntry = fileURLToPath(
  new URL('../../../../sandbox-egress/src/proxy-updater.ts', image)
);

export const SYSTEMD_UNITS_MANIFEST = 'systemd-units.manifest';
const UNIT_FILE = /^[A-Za-z0-9][A-Za-z0-9._@-]*\.(service|timer)$/;
const UNIT_MODE = new Set(['enable', 'install-only']);

/** Parse the two-column systemd unit manifest and reject any entry drift. */
export function parseSystemdUnits(content, source = SYSTEMD_UNITS_MANIFEST) {
  if (content.includes('\r')) throw new Error(`${source}: CRLF line endings are not supported`);
  if (content && !content.endsWith('\n'))
    throw new Error(`${source}: last line has no trailing newline`);
  const units = [];
  const seen = new Set();
  for (const [index, raw] of content.split('\n').entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    if (parts.length !== 2) throw new Error(`${source}:${index + 1}: expected "<unit> <mode>"`);
    const [unit, mode] = parts;
    if (!UNIT_FILE.test(unit))
      throw new Error(`${source}:${index + 1}: invalid unit filename: ${unit}`);
    if (!UNIT_MODE.has(mode)) throw new Error(`${source}:${index + 1}: unknown mode: ${mode}`);
    if (seen.has(unit)) throw new Error(`${source}:${index + 1}: duplicate unit: ${unit}`);
    seen.add(unit);
    units.push({ unit, mode });
  }
  if (units.length === 0) throw new Error(`${source}: no systemd units listed`);
  if (!units.some(({ mode }) => mode === 'enable'))
    throw new Error(`${source}: no enabled systemd units listed`);
  return units;
}

const manifestSource = readFileSync(new URL(SYSTEMD_UNITS_MANIFEST, image), 'utf8');
/** Every systemd unit in the manifest with its enablement mode. */
export const SYSTEMD_UNITS = parseSystemdUnits(manifestSource);
/** Systemd units enabled at boot, in manifest order. */
export const ENABLED_SYSTEMD_UNITS = SYSTEMD_UNITS.filter(({ mode }) => mode === 'enable').map(
  ({ unit }) => unit
);

export const RELEASE_FILES_MANIFEST = 'release-files.manifest';
const RELEASE_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const RELEASE_SOURCE = new Set(['bundle', 'runtime', 'built']);
const RELEASE_MODE = /^[0-7]{4}$/;
const RELEASE_DEST = /^\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const validReleaseDest = dest =>
  RELEASE_DEST.test(dest) && !dest.split('/').some(segment => segment === '.' || segment === '..');

/** Parse the four-column release-layer manifest and reject any entry drift. */
export function parseReleaseFiles(content, source = RELEASE_FILES_MANIFEST) {
  if (content.includes('\r')) throw new Error(`${source}: CRLF line endings are not supported`);
  if (content && !content.endsWith('\n'))
    throw new Error(`${source}: last line has no trailing newline`);
  const files = [];
  const seen = new Set();
  for (const [index, raw] of content.split('\n').entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    if (parts.length !== 4)
      throw new Error(`${source}:${index + 1}: expected "<file> <source> <mode> <dest>"`);
    const [file, kind, mode, dest] = parts;
    if (!RELEASE_FILE_NAME.test(file))
      throw new Error(`${source}:${index + 1}: invalid filename: ${file}`);
    if (!RELEASE_SOURCE.has(kind))
      throw new Error(`${source}:${index + 1}: invalid source: ${kind}`);
    if (mode === '-' || dest === '-') {
      if (kind !== 'bundle' || mode !== '-' || dest !== '-')
        throw new Error(`${source}:${index + 1}: bundle-only entries use "- -"`);
    } else {
      if (!RELEASE_MODE.test(mode))
        throw new Error(`${source}:${index + 1}: invalid mode: ${mode}`);
      if (!validReleaseDest(dest))
        throw new Error(`${source}:${index + 1}: invalid destination: ${dest}`);
    }
    if (seen.has(file)) throw new Error(`${source}:${index + 1}: duplicate file: ${file}`);
    seen.add(file);
    files.push({ file, source: kind, mode, dest });
  }
  if (files.length === 0) throw new Error(`${source}: no release files listed`);
  return files;
}

const releaseManifestSource = readFileSync(new URL(RELEASE_FILES_MANIFEST, image), 'utf8');
/** Every non-systemd file of the release layer with its source and install destination. */
export const RELEASE_FILES = parseReleaseFiles(releaseManifestSource);
/** Bundle files included in the release archive. */
export const BUNDLE_FILES = [
  ...RELEASE_FILES.filter(({ source }) => source === 'bundle').map(({ file }) => file),
  ...SYSTEMD_UNITS.map(({ unit }) => unit),
];
/** Runtime files copied from the workspace into the release archive. */
export const RUNTIME_FILES = RELEASE_FILES.filter(({ source }) => source === 'runtime').map(
  ({ file }) => file
);
/** Proxy scripts built from TypeScript into the release archive. */
export const BUILT_FILES = RELEASE_FILES.filter(({ source }) => source === 'built').map(
  ({ file }) => file
);
const BUILT_SOURCES = new Map([
  ['stack-proxy.mjs', proxyEntry],
  ['proxy-claim.mjs', claimEntry],
  ['proxy-updater.mjs', updaterEntry],
]);
for (const file of BUILT_FILES) {
  if (!BUILT_SOURCES.has(file))
    throw new Error(`${RELEASE_FILES_MANIFEST}: unknown built file: ${file}`);
}
for (const file of BUILT_SOURCES.keys()) {
  if (!BUILT_FILES.includes(file))
    throw new Error(`${RELEASE_FILES_MANIFEST}: missing built file: ${file}`);
}
const runtimeFileSource = name =>
  name === 'aws-stack-proxy-constants.mjs' ? proxyConstantsEntry : new URL(name, runtime);
async function hash(path, includeSha512 = false) {
  const sha256 = createHash('sha256');
  const sha512 = includeSha512 ? createHash('sha512') : undefined;
  for await (const chunk of createReadStream(path)) {
    sha256.update(chunk);
    sha512?.update(chunk);
  }
  return { sha256: sha256.digest('hex'), sha512: sha512?.digest('hex') };
}

const SHA256 = /^[a-f0-9]{64}$/;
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
    throw new Error('The release trust store must contain at least one public key');
  }
  const publicKeys = Object.entries(keys).map(([id, pem]) => {
    let key;
    if (KEY_ID_PATTERN.test(id) && typeof pem === 'string' && PUBLIC_KEY_PEM.test(pem.trim())) {
      try {
        key = createPublicKey(pem);
      } catch {
        // Report the same error for malformed and unsupported key data.
      }
    }
    if (!key || !PROXY_RELEASE_SIGNING_ALGORITHMS.includes(key.asymmetricKeyType)) {
      throw new Error('Expected an Ed25519 or ML-DSA-87 public key and a valid key ID');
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
    if (!SHA256.test(release)) throw new Error('Invalid runtime release');
    const bytes = await readFile(join(root, runtimeArtifactReleaseKey(release)));
    if (createHash('sha256').update(bytes).digest('hex') !== release)
      throw new Error('Runtime release does not match its hash');
    for (const artifact of JSON.parse(bytes.toString('utf8')).artifacts) {
      if (!SHA256.test(artifact.sha256)) throw new Error('Invalid runtime artifact');
      const file = join(root, runtimeArtifactObjectKey(artifact.sha256));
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
      ...RUNTIME_FILES.map(name => copyFile(runtimeFileSource(name), join(temporary, name))),
    ]);
    await mkdir(join(temporary, 'runtime'));
    await Promise.all(
      [...archives].map(([name, source]) => copyFile(source, join(temporary, name)))
    );
    for (const { file: outName } of RELEASE_FILES.filter(({ source }) => source === 'built')) {
      const source = BUILT_SOURCES.get(outName);
      execFileSync(
        'bun',
        ['build', source, '--target=node', '--outfile=' + join(temporary, outName)],
        { stdio: ['ignore', 'ignore', 'inherit'] }
      );
    }
    const content = [...BUNDLE_FILES, ...RUNTIME_FILES, ...BUILT_FILES, ...archives.keys()];
    const manifest = await Promise.all(
      content.map(async name => `${(await hash(join(temporary, name))).sha256}  ${name}`)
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
    return { ...(await hash(destination, true)), files: [...content, 'manifest.sha256'] };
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
