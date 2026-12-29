import { execFileSync } from 'node:child_process';
import type * as ChildProcess from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createHostCertificates,
  createProxyAuthority,
  DEFAULT_MAX_CACHED_HOSTS,
} from './host-certificates.js';

const opensslWork = vi.hoisted(() => ({
  activeCa: 0,
  maxActiveCa: 0,
  caCount: 0,
  delayMs: 0,
  failNextCa: false,
}));

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof ChildProcess>();
  const { promisify } = await import('node:util');
  type ExecFileCallback = (
    error: Error | null,
    stdout: string | Buffer,
    stderr: string | Buffer
  ) => void;
  const execFile = ((
    command: string,
    args: readonly string[],
    options: Parameters<typeof ChildProcess.execFile>[2],
    callback: ExecFileCallback
  ) => {
    if (command === 'openssl' && args[0] === 'ca') {
      opensslWork.activeCa += 1;
      opensslWork.caCount += 1;
      opensslWork.maxActiveCa = Math.max(opensslWork.maxActiveCa, opensslWork.activeCa);
      const fail = opensslWork.failNextCa;
      if (fail) opensslWork.failNextCa = false;
      setTimeout(() => {
        if (fail) {
          opensslWork.activeCa -= 1;
          callback(new Error('simulated signing failure'), '', '');
          return;
        }
        (actual.execFile as (...input: unknown[]) => void)(
          command,
          args,
          options,
          (error: Error | null, stdout: string | Buffer, stderr: string | Buffer) => {
            opensslWork.activeCa -= 1;
            callback(error, stdout, stderr);
          }
        );
      }, opensslWork.delayMs);
      return;
    }
    (actual.execFile as (...input: unknown[]) => void)(command, args, options, callback);
  }) as typeof actual.execFile;
  Object.defineProperty(execFile, promisify.custom, {
    value: (
      command: string,
      args: readonly string[],
      options: Parameters<typeof ChildProcess.execFile>[2]
    ) =>
      new Promise((resolve, reject) => {
        execFile(command, args, options, (error, stdout, stderr) => {
          if (error) {
            Object.assign(error, { stdout, stderr });
            reject(error);
          } else {
            resolve({ stdout, stderr });
          }
        });
      }),
  });
  return { ...actual, execFile };
});

const directories: string[] = [];
beforeEach(() => {
  opensslWork.activeCa = 0;
  opensslWork.maxActiveCa = 0;
  opensslWork.caCount = 0;
  opensslWork.delayMs = 0;
  opensslWork.failNextCa = false;
});
afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

function expectP384Certificate(cert: X509Certificate) {
  expect(cert.publicKey.asymmetricKeyDetails?.namedCurve).toBe('secp384r1');
  const text = execFileSync('openssl', ['x509', '-noout', '-text'], {
    input: cert.toString(),
    encoding: 'utf8',
  });
  expect(text).toContain('Signature Algorithm: ecdsa-with-SHA384');
}

describe('stack proxy certificates', () => {
  it('reuses a stored CA after a restart and renews leaves before they expire', async () => {
    const runtime = await mkdtemp(join(tmpdir(), 'kilo-proxy-tls-'));
    directories.push(runtime);
    const authority = await createProxyAuthority(runtime);
    const ca = new X509Certificate(authority.certificate);
    expect(ca.ca).toBe(true);
    expectP384Certificate(ca);
    expect(ca.verify(ca.publicKey)).toBe(true);
    const days = (Date.parse(ca.validTo) - Date.parse(ca.validFrom)) / (24 * 60 * 60_000);
    expect(days).toBeGreaterThanOrEqual(3650);
    expect(days).toBeLessThanOrEqual(3651);

    let now = Date.now();
    const first = await createHostCertificates(runtime, authority, { now: () => now });
    const [leaf, otherLeaf] = await Promise.all([
      first.certificate('github.com'),
      first.certificate('example.com'),
    ]);
    const issued = new X509Certificate(leaf.certificate);
    const other = new X509Certificate(otherLeaf.certificate);
    expect(issued.checkHost('github.com')).toBe('github.com');
    expect(other.checkHost('example.com')).toBe('example.com');
    expect(other.serialNumber).not.toBe(issued.serialNumber);
    expectP384Certificate(issued);
    expect(issued.verify(ca.publicKey)).toBe(true);
    expect(Date.parse(issued.validFrom)).toBeLessThan(now - 30 * 60_000);
    expect(await first.certificate('github.com')).toBe(leaf);
    now += 25 * 60 * 60_000;
    const renewed = await first.certificate('github.com');
    expect(renewed.certificate).not.toBe(leaf.certificate);
    await first.close();

    // A restarted proxy loads the same CA, so sandboxes that trusted it at boot still verify.
    const restarted = await createHostCertificates(runtime, authority);
    expect(restarted.authority).toBe(authority.certificate);
    const after = new X509Certificate((await restarted.certificate('github.com')).certificate);
    expect(after.verify(ca.publicKey)).toBe(true);
    await restarted.close();
  });

  it('issues P-384 leaves trusted by stacks with a stored P-256 CA', async () => {
    const runtime = await mkdtemp(join(tmpdir(), 'kilo-proxy-tls-'));
    directories.push(runtime);
    const certificate = execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:P-256',
        '-noenc',
        '-sha256',
        '-keyout',
        'legacy.key',
        '-subj',
        '/CN=Legacy Sandbox Egress',
        '-addext',
        'basicConstraints=critical,CA:TRUE,pathlen:0',
      ],
      { cwd: runtime, encoding: 'utf8' }
    );
    const certificates = await createHostCertificates(runtime, {
      certificate,
      privateKey: await readFile(join(runtime, 'legacy.key'), 'utf8'),
    });
    const leaf = new X509Certificate((await certificates.certificate('example.com')).certificate);
    expectP384Certificate(leaf);
    expect(leaf.verify(new X509Certificate(certificate).publicKey)).toBe(true);
    await certificates.close();
  });

  it('sizes the default cache to a full grant host working set', async () => {
    expect(DEFAULT_MAX_CACHED_HOSTS).toBe(1024);
    const runtime = await mkdtemp(join(tmpdir(), 'kilo-proxy-tls-'));
    directories.push(runtime);
    const authority = await createProxyAuthority(runtime);
    const certificates = await createHostCertificates(runtime, authority);
    const hosts = Array.from({ length: 256 }, (_, index) => `host${index}.example.com`);
    for (const host of hosts) await certificates.certificate(host);
    expect(opensslWork.caCount).toBe(256);
    for (const host of hosts) await certificates.certificate(host);
    expect(opensslWork.caCount).toBe(256);
    await certificates.close();
  }, 180_000);

  it('evicts the least-recently-used host and keeps hot hosts cached', async () => {
    const runtime = await mkdtemp(join(tmpdir(), 'kilo-proxy-tls-'));
    directories.push(runtime);
    const authority = await createProxyAuthority(runtime);
    const certificates = await createHostCertificates(runtime, authority, { cachedHosts: 2 });
    const firstA = await certificates.certificate('a.com');
    const firstB = await certificates.certificate('b.com');
    expect(opensslWork.caCount).toBe(2);

    // Touch a.com so b.com becomes the least-recently-used entry.
    expect(await certificates.certificate('a.com')).toBe(firstA);
    expect(opensslWork.caCount).toBe(2);

    await certificates.certificate('c.com');
    expect(opensslWork.caCount).toBe(3);

    expect(await certificates.certificate('a.com')).toBe(firstA);
    expect(opensslWork.caCount).toBe(3);

    const secondB = await certificates.certificate('b.com');
    expect(opensslWork.caCount).toBe(4);
    expect(secondB).not.toBe(firstB);
    await certificates.close();
  });

  it('removes expired entries on lookup before re-signing', async () => {
    const runtime = await mkdtemp(join(tmpdir(), 'kilo-proxy-tls-'));
    directories.push(runtime);
    const authority = await createProxyAuthority(runtime);
    let now = Date.now();
    const certificates = await createHostCertificates(runtime, authority, {
      cachedHosts: 1,
      now: () => now,
    });
    const first = await certificates.certificate('example.com');
    expect(opensslWork.caCount).toBe(1);
    now += 25 * 60 * 60_000;
    const renewed = await certificates.certificate('example.com');
    expect(opensslWork.caCount).toBe(2);
    expect(renewed).not.toBe(first);
    await certificates.close();
  });

  it('coalesces concurrent lookups for the same uncached host', async () => {
    opensslWork.delayMs = 30;
    const runtime = await mkdtemp(join(tmpdir(), 'kilo-proxy-tls-'));
    directories.push(runtime);
    const authority = await createProxyAuthority(runtime);
    const certificates = await createHostCertificates(runtime, authority, {
      pendingHosts: 4,
      signingConcurrency: 1,
    });
    const [first, second] = await Promise.all([
      certificates.certificate('same.com'),
      certificates.certificate('same.com'),
    ]);
    expect(first).toBe(second);
    expect(opensslWork.caCount).toBe(1);
    await certificates.close();
  });

  it('bounds concurrent signing subprocesses while queueing distinct hosts', async () => {
    opensslWork.delayMs = 30;
    const runtime = await mkdtemp(join(tmpdir(), 'kilo-proxy-tls-'));
    directories.push(runtime);
    const authority = await createProxyAuthority(runtime);
    const certificates = await createHostCertificates(runtime, authority, {
      pendingHosts: 8,
      signingConcurrency: 2,
    });
    const hosts = ['one.com', 'two.com', 'three.com', 'four.com', 'five.com', 'six.com'];
    await Promise.all(hosts.map(host => certificates.certificate(host)));
    expect(opensslWork.caCount).toBe(6);
    expect(opensslWork.maxActiveCa).toBeLessThanOrEqual(2);
    await certificates.close();
  });

  it('rejects distinct hosts beyond pendingHosts', async () => {
    opensslWork.delayMs = 40;
    const runtime = await mkdtemp(join(tmpdir(), 'kilo-proxy-tls-'));
    directories.push(runtime);
    const authority = await createProxyAuthority(runtime);
    const certificates = await createHostCertificates(runtime, authority, {
      pendingHosts: 1,
      signingConcurrency: 1,
    });
    const first = certificates.certificate('one.com');
    await expect(certificates.certificate('two.com')).rejects.toThrow('Host TLS signing busy');
    await expect(first).resolves.toHaveProperty('certificate');
    expect(opensslWork.caCount).toBe(1);
    await certificates.close();
  });

  it('releases the signing slot when a signing fails', async () => {
    opensslWork.delayMs = 10;
    opensslWork.failNextCa = true;
    const runtime = await mkdtemp(join(tmpdir(), 'kilo-proxy-tls-'));
    directories.push(runtime);
    const authority = await createProxyAuthority(runtime);
    const certificates = await createHostCertificates(runtime, authority, {
      pendingHosts: 2,
      signingConcurrency: 1,
    });
    await expect(certificates.certificate('one.com')).rejects.toThrow('simulated signing failure');
    await expect(certificates.certificate('two.com')).resolves.toHaveProperty('certificate');
    expect(opensslWork.caCount).toBe(2);
    expect(opensslWork.maxActiveCa).toBe(1);
    await certificates.close();
  });

  it('drains queued signers on close without spawning extra subprocesses', async () => {
    opensslWork.delayMs = 60;
    const runtime = await mkdtemp(join(tmpdir(), 'kilo-proxy-tls-'));
    directories.push(runtime);
    const authority = await createProxyAuthority(runtime);
    const certificates = await createHostCertificates(runtime, authority, {
      pendingHosts: 4,
      signingConcurrency: 1,
    });
    const active = certificates.certificate('one.com');
    const deadline = Date.now() + 2000;
    while (opensslWork.activeCa === 0) {
      if (Date.now() > deadline) throw new Error('Timed out waiting for active signing');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    const queued = certificates.certificate('two.com');
    const closing = certificates.close();
    await expect(queued).rejects.toThrow('Host TLS authority closed');
    await expect(active).resolves.toHaveProperty('certificate');
    await closing;
    expect(opensslWork.caCount).toBe(1);
    await expect(certificates.certificate('three.com')).rejects.toThrow(
      'Host TLS authority closed'
    );
  });
});
