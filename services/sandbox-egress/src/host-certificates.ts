import { execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { egressDomainSchema } from '@kilocode/worker-utils/egress-allowlist';
export type HostTlsMaterial = { certificate: string; privateKey: string };

const execute = promisify(execFile);
const LEAF_LIFETIME_MS = 2 * 24 * 60 * 60_000;
const LEAF_RENEW_MS = 24 * 60 * 60_000;
/** A sandbox clock slightly behind the proxy must still accept a fresh leaf. */
const LEAF_BACKDATE_MS = 60 * 60_000;
/** Covers one grant's 256 allowlist hosts, 200 network secret hosts, and standard SCM hosts. */
export const DEFAULT_MAX_CACHED_HOSTS = 1024;

function asn1Time(at: number) {
  return new Date(at).toISOString().replace(/[-:T]|\.\d{3}/g, '');
}
const AUTHORITY_DAYS = 3650;
const EC_KEY_OPTIONS = [
  '-newkey',
  'ec',
  '-pkeyopt',
  'ec_paramgen_curve:P-384',
  '-noenc',
  '-sha384',
];
const LEAF_CA_CONFIG = `
[ca]
default_ca = leaf_ca

[leaf_ca]
database = index
serial = serial
new_certs_dir = .
certificate = ../ca.pem
private_key = ../ca.key
default_md = sha384
policy = leaf_subject

[leaf_subject]
commonName = supplied
`;

function openssl(directory: string) {
  return (args: string[]) =>
    execute('openssl', args, { cwd: directory, timeout: 5_000, maxBuffer: 16_384 });
}

/**
 * A new long-lived proxy CA. The stack keeps it in SSM, so sandboxes that trusted it at boot keep
 * working when the proxy restarts or is replaced.
 */
export async function createProxyAuthority(runtimePath: string): Promise<HostTlsMaterial> {
  const directory = await mkdtemp(join(runtimePath, 'ca-'));
  try {
    await openssl(directory)([
      'req',
      '-x509',
      ...EC_KEY_OPTIONS,
      '-days',
      String(AUTHORITY_DAYS),
      '-keyout',
      'ca.key',
      '-out',
      'ca.pem',
      '-subj',
      '/CN=Kilo AWS Sandbox Egress',
      '-addext',
      'basicConstraints=critical,CA:TRUE,pathlen:0',
      '-addext',
      'keyUsage=critical,keyCertSign,cRLSign',
    ]);
    const [certificate, privateKey] = await Promise.all([
      readFile(join(directory, 'ca.pem'), 'utf8'),
      readFile(join(directory, 'ca.key'), 'utf8'),
    ]);
    return { certificate, privateKey };
  } catch {
    throw new Error('Proxy CA generation failed');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Issues short-lived leaves from the proxy CA. Key material stays in a root-only volatile directory. */
export async function createHostCertificates(
  runtimePath: string,
  authority: HostTlsMaterial,
  limits: {
    cachedHosts?: number;
    pendingHosts?: number;
    signingConcurrency?: number;
    now?: () => number;
  } = {}
) {
  const maxCachedHosts = limits.cachedHosts ?? DEFAULT_MAX_CACHED_HOSTS;
  const maxPendingHosts = limits.pendingHosts ?? 8;
  const maxConcurrentSignings = Math.max(1, Math.floor(limits.signingConcurrency ?? 2));
  const now = limits.now ?? Date.now;
  const directory = await mkdtemp(join(runtimePath, 'tls-'));
  const run = openssl(directory);
  try {
    if (!new X509Certificate(authority.certificate).ca) throw new Error('Invalid proxy CA');
    await writeFile(join(directory, 'ca.pem'), authority.certificate, { mode: 0o600 });
    await writeFile(join(directory, 'ca.key'), authority.privateKey, { mode: 0o600 });
    await writeFile(join(directory, 'leaf-ca.cnf'), LEAF_CA_CONFIG, { mode: 0o600 });
    await run([
      'req',
      '-new',
      ...EC_KEY_OPTIONS,
      '-keyout',
      'leaf.key',
      '-out',
      'leaf.csr',
      '-subj',
      '/CN=Kilo AWS Sandbox Egress Proxy',
    ]);
    const privateKey = await readFile(join(directory, 'leaf.key'), 'utf8');
    const cached = new Map<string, { material: HostTlsMaterial; renewAt: number }>();
    const pending = new Map<string, Promise<HostTlsMaterial>>();
    const signingQueue: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
    let activeSignings = 0;
    let closed = false;
    function acquireSigningSlot() {
      if (activeSignings < maxConcurrentSignings) {
        activeSignings += 1;
        return Promise.resolve();
      }
      return new Promise<void>((resolve, reject) => signingQueue.push({ resolve, reject }));
    }
    function releaseSigningSlot() {
      const next = signingQueue.shift();
      if (next) next.resolve();
      else activeSignings -= 1;
    }
    async function issue(host: string) {
      await acquireSigningSlot();
      try {
        if (closed) throw new Error('Host TLS authority closed');
        // OpenSSL 3.0 sets explicit validity dates through `ca`. Each signing process
        // gets its own temporary database so parallel requests cannot share its state.
        const signingDirectory = await mkdtemp(join(directory, 'sign-'));
        try {
          await writeFile(join(signingDirectory, 'index'), '', { mode: 0o600 });
          await writeFile(
            join(signingDirectory, 'leaf.ext'),
            [
              'basicConstraints=critical,CA:FALSE',
              'keyUsage=critical,digitalSignature',
              'extendedKeyUsage=serverAuth',
              'authorityKeyIdentifier=keyid,issuer',
              'subjectAltName=DNS:' + host,
            ].join('\n'),
            { mode: 0o600 }
          );
          const issuedAt = now();
          const { stdout } = await openssl(signingDirectory)([
            'ca',
            '-config',
            '../leaf-ca.cnf',
            '-batch',
            '-notext',
            '-rand_serial',
            '-in',
            '../leaf.csr',
            '-startdate',
            asn1Time(issuedAt - LEAF_BACKDATE_MS),
            '-enddate',
            asn1Time(issuedAt + LEAF_LIFETIME_MS),
            '-extfile',
            'leaf.ext',
          ]);
          return { certificate: stdout, privateKey };
        } finally {
          await rm(signingDirectory, { recursive: true, force: true });
        }
      } finally {
        releaseSigningSlot();
      }
    }
    return {
      authority: authority.certificate,
      async certificate(hostname: string): Promise<HostTlsMaterial> {
        const host = egressDomainSchema.parse(hostname);
        if (closed) throw new Error('Host TLS authority closed');
        const existing = cached.get(host);
        // A leaf lasts two days; renew it after one so a long-lived proxy never serves an expired one.
        if (existing) {
          if (existing.renewAt > now()) {
            cached.delete(host);
            cached.set(host, existing);
            return existing.material;
          }
          cached.delete(host);
        }
        const current = pending.get(host);
        if (current) return current;
        if (pending.size >= maxPendingHosts) throw new Error('Host TLS signing busy');
        const signing = issue(host);
        pending.set(host, signing);
        try {
          const material = await signing;
          if (!closed && maxCachedHosts > 0) {
            cached.delete(host);
            while (cached.size >= maxCachedHosts) {
              const oldest = cached.keys().next().value;
              if (!oldest) break;
              cached.delete(oldest);
            }
            cached.set(host, { material, renewAt: now() + LEAF_RENEW_MS });
          }
          return material;
        } finally {
          pending.delete(host);
        }
      },
      async close() {
        closed = true;
        for (const waiter of signingQueue.splice(0)) {
          waiter.reject(new Error('Host TLS authority closed'));
        }
        await Promise.allSettled(pending.values());
        cached.clear();
        await rm(directory, { recursive: true, force: true });
      },
    };
  } catch {
    await rm(directory, { recursive: true, force: true });
    throw new Error('Host TLS authority unavailable');
  }
}
