/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- Register Jest mocks before loading the component. */
import { beforeEach, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as McpServersTabModule from './McpServersTab';
import type { ProfileMcpServer } from '@/hooks/useCloudAgentProfiles';

const mockMutations = {
  deleteMcp: { mutateAsync: jest.fn() },
};
const mockUseProfileMutations = jest.fn(() => mockMutations);

jest.mock('@/hooks/useCloudAgentProfiles', () => ({
  useProfileMutations: () => mockUseProfileMutations(),
}));

const { McpServersTab } = require('./McpServersTab') as typeof McpServersTabModule;

Object.assign(globalThis, { React });

function server(id: string, name: string): ProfileMcpServer {
  return {
    id,
    profileId: 'profile-1',
    name,
    type: 'local',
    enabled: true,
    timeout: null,
    config: { command: ['npx', name] },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  } as ProfileMcpServer;
}

function renderTab(mcpServers: ProfileMcpServer[], readOnly = false): string {
  return renderToStaticMarkup(
    createElement(McpServersTab, {
      profileId: 'profile-1',
      organizationId: undefined,
      mcpServers,
      readOnly,
    })
  );
}

describe('McpServersTab', () => {
  beforeEach(() => {
    mockUseProfileMutations.mockClear();
  });

  it('allocates the mutation bundle once per tab regardless of server count', () => {
    renderTab([server('s1', 'one'), server('s2', 'two'), server('s3', 'three')]);
    expect(mockUseProfileMutations).toHaveBeenCalledTimes(1);
  });

  it('hides edit and delete controls for read-only profiles', () => {
    const markup = renderTab([server('s1', 'one')], true);
    expect(markup).toContain('one');
    expect(markup).not.toContain('Edit MCP server');
  });

  it('summarizes a quoted command argument without splitting it', () => {
    const serverWithQuotedArg = {
      ...server('s1', 'one'),
      config: { command: ['tool', '--label=foo bar'] },
    } as ProfileMcpServer;
    const markup = renderTab([serverWithQuotedArg]);
    expect(markup).toContain('tool &quot;--label=foo bar&quot;');
  });
});
