import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const mockResolvePageAccess = jest.fn();
const mockLoadKFactoryViewer = jest.fn();

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('Not found');
  },
}));
jest.mock('@/lib/kfactory/page-access', () => ({
  resolveKFactoryPageAccess: mockResolvePageAccess,
}));
jest.mock('../../../kfactory/viewer-data', () => ({
  loadKFactoryViewer: mockLoadKFactoryViewer,
}));
jest.mock('../../../kfactory/viewer', () => ({
  KFactoryViewer: ({ data, basePath }: { data: { status: string }; basePath?: string }) =>
    React.createElement('div', { 'data-status': data.status, 'data-base-path': basePath }),
}));

const organizationId = '11111111-1111-4111-8111-111111111111';

describe('OrganizationKFactoryPage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockResolvePageAccess.mockResolvedValue({
      status: 'allowed',
      ownerId: `org:${organizationId}`,
      actorUserId: 'actor-1',
    });
    mockLoadKFactoryViewer.mockResolvedValue({
      status: 'ready',
      configurations: [],
      tasks: [],
      configuration: { kind: 'none' },
      task: { kind: 'none' },
    });
  });

  it('requires a canonical organization id before resolving access', async () => {
    const { default: OrganizationKFactoryPage } = await import('./page');
    await expect(
      OrganizationKFactoryPage({
        params: Promise.resolve({ id: 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE' }),
      })
    ).rejects.toThrow('Not found');
    expect(mockResolvePageAccess).not.toHaveBeenCalled();
    expect(mockLoadKFactoryViewer).not.toHaveBeenCalled();
  });

  it('resolves access for the canonical organization and loads its workspace rows', async () => {
    const { default: OrganizationKFactoryPage } = await import('./page');
    const element = await OrganizationKFactoryPage({
      params: Promise.resolve({ id: organizationId }),
      searchParams: Promise.resolve({
        task: '11111111-1111-4111-8111-111111111112',
        tab: 'execution',
      }),
    });

    expect(mockResolvePageAccess).toHaveBeenCalledWith({
      kind: 'organization',
      organizationId,
      callbackPath: `/organizations/${organizationId}/kfactory`,
    });
    expect(mockLoadKFactoryViewer).toHaveBeenCalledWith(`org:${organizationId}`, {
      query: { task: '11111111-1111-4111-8111-111111111112', tab: 'execution' },
      invalid: new Set(),
    });
    const html = renderToStaticMarkup(element);
    expect(html).toContain(`data-base-path="/organizations/${organizationId}/kfactory"`);
    expect(html).toContain('data-status="ready"');
  });

  it('returns not found for a denied or non-member organization workspace', async () => {
    mockResolvePageAccess.mockResolvedValue({ status: 'not_found' });
    const { default: OrganizationKFactoryPage } = await import('./page');

    await expect(
      OrganizationKFactoryPage({ params: Promise.resolve({ id: organizationId }) })
    ).rejects.toThrow('Not found');
    expect(mockLoadKFactoryViewer).not.toHaveBeenCalled();
  });

  it('shows the temporary unavailable state for an authorized organization without probing rows', async () => {
    mockResolvePageAccess.mockResolvedValue({ status: 'unavailable' });
    const { default: OrganizationKFactoryPage } = await import('./page');

    const element = await OrganizationKFactoryPage({
      params: Promise.resolve({ id: organizationId }),
    });
    const html = renderToStaticMarkup(element);
    expect(html).toContain('data-status="unavailable"');
    expect(html).toContain(`data-base-path="/organizations/${organizationId}/kfactory"`);
    expect(mockLoadKFactoryViewer).not.toHaveBeenCalled();
  });
});
