import { describe, expect, it, jest } from '@jest/globals';

jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));

import { createActionRegistry, createAdminLinks, filterRegistry } from './action-registry';
import type { OmniboxActionRegistry, OmniboxContext } from './types';

const makeContext = (pathname: string, organizationId: string | null = null): OmniboxContext => ({
  pathname,
  organizationId,
  user: null,
});

const createRegistry = () => createActionRegistry({ onRoleChange: jest.fn() });

describe('admin omnibox action registry', () => {
  it('defines the canonical admin links', () => {
    const links = createAdminLinks();
    expect(links.map(link => [link.label, link.href])).toEqual([
      ['Admin Panel', '/admin/users'],
      ['Deletion queue', '/admin/deletion-queue'],
      ['Organization Admin', ''],
    ]);
  });

  it('omits organization links outside organization pages', () => {
    const filtered = filterRegistry(createRegistry(), makeContext('/admin/users'));

    expect(filtered.adminLinks.map(link => [link.label, link.href])).toEqual([
      ['Admin Panel', '/admin/users'],
      ['Deletion queue', '/admin/deletion-queue'],
    ]);
    expect(filtered.groups.map(group => group.id)).not.toContain('role-testing');
  });

  it('does not emit an organization link for /admin/organizations/trials', () => {
    const filtered = filterRegistry(
      createRegistry(),
      makeContext('/admin/organizations/trials', 'trials')
    );

    expect(filtered.adminLinks.map(link => link.href)).toEqual([
      '/admin/users',
      '/admin/deletion-queue',
    ]);
  });

  it('resolves and encodes the organization admin href on organization pages', () => {
    const filtered = filterRegistry(
      createRegistry(),
      makeContext('/organizations/org 1/a', 'org 1/a')
    );

    expect(filtered.adminLinks.map(link => [link.label, link.href])).toEqual([
      ['Admin Panel', '/admin/users'],
      ['Deletion queue', '/admin/deletion-queue'],
      ['Organization Admin', '/admin/organizations/org%201%2Fa'],
    ]);
    expect(filtered.groups.map(group => group.id)).toContain('role-testing');
  });

  it('strips resolveHref so filtering is idempotent', () => {
    const context = makeContext(
      '/organizations/00000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000001'
    );
    const once = filterRegistry(createRegistry(), context);
    const orgLink = once.adminLinks.find(link => link.label === 'Organization Admin');

    expect(orgLink?.resolveHref).toBeUndefined();
    expect(filterRegistry(once, context)).toEqual(once);
  });

  it('drops links whose static or resolved href is empty', () => {
    const registry: OmniboxActionRegistry = {
      groups: [],
      adminLinks: [
        { label: 'Blank', href: '   ' },
        { label: 'Unresolved', href: '/ignored', resolveHref: () => null },
        { label: 'Empty resolution', href: '/ignored', resolveHref: () => '' },
        { label: 'Valid', href: '/admin/users' },
      ],
    };

    expect(filterRegistry(registry, makeContext('/admin/users')).adminLinks).toEqual([
      { label: 'Valid', href: '/admin/users' },
    ]);
  });
});
