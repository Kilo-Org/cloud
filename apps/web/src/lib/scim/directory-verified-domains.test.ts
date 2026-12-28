import { describe, expect, test } from '@jest/globals';

// Stub the SDK response so this suite exercises only the domain filter: a
// listed domain can authorize binding an existing Kilo account.
jest.mock('@workos-inc/node', () => {
  const getOrganization = jest.fn();
  return {
    WorkOS: jest.fn().mockImplementation(() => ({ organizations: { getOrganization } })),
    __getOrganization: getOrganization,
  };
});

const { __getOrganization: getOrganization } = jest.requireMock<{ __getOrganization: jest.Mock }>(
  '@workos-inc/node'
);

import type { Organization } from '@workos-inc/node';
import {
  dnsVerifiedDomains,
  listVerifiedDomains,
  verifiedDomainsOf,
  VerifiedDomainLookupError,
  VerifiedDomainOwnerMissingError,
} from './directory-verified-domains';

function domain(name: string, state: string, verificationStrategy: string) {
  return {
    object: 'organization_domain',
    id: `org_domain_${name}`,
    domain: name,
    state,
    verificationStrategy,
  };
}

describe('dnsVerifiedDomains', () => {
  test('filters an already-fetched organization without asking WorkOS again', () => {
    getOrganization.mockClear();
    const organization = {
      domains: [domain('dns.test', 'verified', 'dns'), domain('manual.test', 'verified', 'manual')],
    } as Organization;

    expect(dnsVerifiedDomains(organization)).toEqual(['dns.test']);
    expect(getOrganization).not.toHaveBeenCalled();
  });
});

describe('verifiedDomainsOf', () => {
  test('canonicalizes verified IDN domains to their ASCII form', () => {
    const organization = {
      domains: [domain('MÜNCHEN.DE', 'verified', 'manual')],
    } as Organization;

    expect(verifiedDomainsOf(organization)).toEqual(['xn--mnchen-3ya.de']);
  });

  test('returns lowercased verified domains from an already-fetched organization without calling WorkOS', () => {
    getOrganization.mockClear();
    const organization = {
      domains: [
        domain('DNS.TEST', 'verified', 'dns'),
        domain('manual.test', 'verified', 'manual'),
        domain('pending.test', 'pending', 'dns'),
        domain('failed.test', 'failed', 'dns'),
        domain('   ', 'verified', 'dns'),
      ],
    } as Organization;

    expect(verifiedDomainsOf(organization)).toEqual(['dns.test', 'manual.test']);
    expect(getOrganization).not.toHaveBeenCalled();
  });
});

describe('listVerifiedDomains', () => {
  test('keeps every verified domain, whichever strategy reached it', async () => {
    getOrganization.mockResolvedValueOnce({
      domains: [
        domain('dns.test', 'verified', 'dns'),
        // Verified by a dashboard tick rather than a DNS record. The state is
        // the bar, not the strategy that reached it, so this authorizes a bind
        // exactly like the DNS row above.
        domain('manual.test', 'verified', 'manual'),
        domain('pending.test', 'pending', 'dns'),
        domain('failed.test', 'failed', 'dns'),
      ],
    });

    await expect(listVerifiedDomains('org_1')).resolves.toEqual(['dns.test', 'manual.test']);
  });

  test('lowercases and drops blanks, so the comparison is on the mailbox host', async () => {
    getOrganization.mockResolvedValueOnce({
      domains: [domain('MiXeD.TEST', 'verified', 'dns'), domain('   ', 'verified', 'dns')],
    });

    await expect(listVerifiedDomains('org_1')).resolves.toEqual(['mixed.test']);
  });

  test('reports an unreachable WorkOS rather than an empty set', async () => {
    // An empty set is a refusal, which is terminal and parks the event. A
    // failed lookup says nothing about the address, so it has to be
    // distinguishable or an outage would discard valid binds.
    getOrganization.mockRejectedValueOnce(new Error('503 upstream'));

    await expect(listVerifiedDomains('org_1')).rejects.toBeInstanceOf(VerifiedDomainLookupError);
  });

  test('separates a missing organization from an outage, so the event can park', async () => {
    // A 404 is a completed answer. Reported as a lookup failure it would reach
    // the Worker as a 5xx, which it classifies `unavailable` and never parks,
    // holding the one shared cursor for every directory.
    const notFound = Object.assign(new Error('Not found'), { status: 404 });
    getOrganization.mockRejectedValueOnce(notFound);

    await expect(listVerifiedDomains('org_gone')).rejects.toBeInstanceOf(
      VerifiedDomainOwnerMissingError
    );
    // And not the transient class, which is what decides hold versus park.
    getOrganization.mockRejectedValueOnce(notFound);
    await expect(listVerifiedDomains('org_gone')).rejects.not.toBeInstanceOf(
      VerifiedDomainLookupError
    );
  });

  test('answers no verified domains when WorkOS omits the field', async () => {
    // Typed as present by the SDK, but read as optional elsewhere in this repo.
    // Dereferencing it would throw a TypeError the caller turns into the same
    // un-parkable 500.
    getOrganization.mockResolvedValueOnce({});

    await expect(listVerifiedDomains('org_1')).resolves.toEqual([]);
  });
});
