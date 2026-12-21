import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostCertificates, createProxyAuthority } from './host-certificates.js';

const directories: string[] = [];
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
});
