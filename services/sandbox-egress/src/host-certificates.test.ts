import { X509Certificate } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostCertificates, createProxyAuthority } from './host-certificates.js';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

describe('stack proxy certificates', () => {
  it('reuses a stored CA after a restart and renews leaves before they expire', async () => {
    const runtime = await mkdtemp(join(tmpdir(), 'kilo-proxy-tls-'));
    directories.push(runtime);
    const authority = await createProxyAuthority(runtime);
    const ca = new X509Certificate(authority.certificate);
    expect(ca.ca).toBe(true);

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
});
