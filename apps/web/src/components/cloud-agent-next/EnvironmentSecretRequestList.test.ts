/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- @swc/jest does not hoist jest.mock above imports, so the component loads after mocks register. */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SetupRunResponse } from '@/lib/cloud-agent/environment-setup/response';
import type { EnvironmentSecretRequestList as EnvironmentSecretRequestListComponent } from './EnvironmentSecretRequestList';

Object.assign(globalThis, { React });

let mockOrganizationName: string | undefined;
const mockQueryOptionsCalls: Array<{ input: unknown; options: unknown }> = [];

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: { enabled?: boolean }) => ({
    data: options.enabled && mockOrganizationName ? { name: mockOrganizationName } : undefined,
  }),
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      getName: {
        queryOptions: (input: unknown, options?: unknown) => {
          mockQueryOptionsCalls.push({ input, options });
          return { enabled: (options as { enabled?: boolean } | undefined)?.enabled };
        },
      },
    },
  }),
}));
jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationWithMembers: jest.fn(() => ({ data: { name: 'Heavy Endpoint Organization' } })),
}));

const { EnvironmentSecretRequestList } = require('./EnvironmentSecretRequestList') as {
  EnvironmentSecretRequestList: typeof EnvironmentSecretRequestListComponent;
};
const organizationHooks = require('@/app/api/organizations/hooks') as {
  useOrganizationWithMembers: ReturnType<typeof jest.fn>;
};

function buildRun(secretRequests: SetupRunResponse['secretRequests']): SetupRunResponse {
  return {
    environmentName: 'dev-env',
    secretRequests,
  } as unknown as SetupRunResponse;
}

function render(props: {
  run: SetupRunResponse;
  organizationId?: string;
  skipped?: string[];
  onSkippedChange?: (keys: string[]) => void;
  disabled?: boolean;
}): string {
  return renderToStaticMarkup(
    createElement(EnvironmentSecretRequestList, {
      run: props.run,
      organizationId: props.organizationId,
      skipped: props.skipped ?? [],
      onSkippedChange: props.onSkippedChange ?? jest.fn(),
      disabled: props.disabled ?? false,
    })
  );
}

const pendingRequest = {
  key: 'API_KEY',
  state: 'pending',
  reason: 'Needed by the environment',
  references: [],
  highPrivilege: false,
} as unknown as SetupRunResponse['secretRequests'][number];

const resolvedRequest = {
  key: 'RESOLVED_KEY',
  state: 'resolved',
  reason: 'Already provided',
  references: [],
  highPrivilege: false,
} as unknown as SetupRunResponse['secretRequests'][number];

describe('EnvironmentSecretRequestList', () => {
  beforeEach(() => {
    mockOrganizationName = 'Acme';
    mockQueryOptionsCalls.length = 0;
    organizationHooks.useOrganizationWithMembers.mockClear();
  });

  it('renders pending requests with the lightweight organization name without heavy or unbatched queries', () => {
    const html = render({
      run: buildRun([pendingRequest]),
      organizationId: '00000000-0000-4000-8000-000000000001',
    });

    expect(html).toContain('Acme');
    expect(html).toContain('API_KEY');
    expect(mockQueryOptionsCalls).toHaveLength(1);
    expect(mockQueryOptionsCalls[0]).toEqual({
      input: { organizationId: '00000000-0000-4000-8000-000000000001' },
      options: { enabled: true },
    });
    expect(JSON.stringify(mockQueryOptionsCalls[0].options)).not.toContain('skipBatch');
    expect(organizationHooks.useOrganizationWithMembers).not.toHaveBeenCalled();
  });

  it('does not fetch organization data when there are no pending secret requests', () => {
    const html = render({
      run: buildRun([resolvedRequest]),
      organizationId: '00000000-0000-4000-8000-000000000001',
    });

    expect(html).toBe('');
    expect(mockQueryOptionsCalls).toHaveLength(1);
    expect(mockQueryOptionsCalls[0]?.options).toEqual({ enabled: false });
    expect(organizationHooks.useOrganizationWithMembers).not.toHaveBeenCalled();
  });

  it('does not fetch organization data when there is no organization id', () => {
    const html = render({
      run: buildRun([pendingRequest]),
      organizationId: undefined,
    });

    expect(html).toContain('API_KEY');
    expect(html).not.toContain('including other members');
    expect(mockQueryOptionsCalls).toHaveLength(1);
    expect(mockQueryOptionsCalls[0]?.options).toEqual({ enabled: false });
    expect(organizationHooks.useOrganizationWithMembers).not.toHaveBeenCalled();
  });

  it.each([undefined, ''])(
    'falls back to "this organization" when the organization name is unavailable (%p)',
    name => {
      mockOrganizationName = name;
      const html = render({
        run: buildRun([pendingRequest]),
        organizationId: '00000000-0000-4000-8000-000000000001',
      });

      expect(html).toContain('including other members&#x27; sessions in this organization');
    }
  );
});
