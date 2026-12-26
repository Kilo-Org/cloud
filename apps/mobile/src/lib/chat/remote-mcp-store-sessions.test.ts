import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  addRemoteMcpServer,
  clearRemoteMcpServers,
  deleteRemoteMcpServer,
  setRemoteMcpServerEnabled,
  updateRemoteMcpServer,
} from './remote-mcp-store';

const sessions = vi.hoisted(() => ({
  clearRemoteMcpSessions: vi.fn(),
  invalidateRemoteMcpSessions: vi.fn(),
}));
vi.mock('@kilocode/harness-sdk/plugins/remote-mcp', () => sessions);

vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(() => Promise.resolve(null)),
  setItemAsync: vi.fn(() => Promise.resolve()),
  deleteItemAsync: vi.fn(() => Promise.resolve()),
}));
vi.mock('@sentry/react-native', () => ({ captureException: vi.fn() }));
vi.mock('@/lib/a11y/announcing-toast', () => ({ announcingToast: { error: vi.fn() } }));

const addServer = (url = 'https://alpha.example/mcp') =>
  addRemoteMcpServer({
    name: 'Alpha',
    url,
    auth: { type: 'bearer', token: 'secret' },
    enabled: true,
  });

beforeEach(() => {
  clearRemoteMcpServers();
  sessions.clearRemoteMcpSessions.mockClear();
  sessions.invalidateRemoteMcpSessions.mockClear();
});

describe('remote MCP server store session invalidation', () => {
  it('clears every pooled remote MCP session when the servers are cleared', () => {
    clearRemoteMcpServers();

    expect(sessions.clearRemoteMcpSessions).toHaveBeenCalledTimes(1);
  });

  it('invalidates both the old and new endpoints when a server moves', () => {
    const server = addServer();

    updateRemoteMcpServer(server.id, { url: 'https://beta.example/mcp' });

    expect(sessions.invalidateRemoteMcpSessions).toHaveBeenCalledTimes(2);
    expect(sessions.invalidateRemoteMcpSessions).toHaveBeenNthCalledWith(
      1,
      'https://alpha.example/mcp'
    );
    expect(sessions.invalidateRemoteMcpSessions).toHaveBeenNthCalledWith(
      2,
      'https://beta.example/mcp'
    );
  });

  it('invalidates the endpoint when its credentials or enabled state change', () => {
    const server = addServer();

    updateRemoteMcpServer(server.id, {
      auth: { type: 'bearer', token: 'rotated' },
      tokenEntered: true,
    });
    setRemoteMcpServerEnabled(server.id, false);

    expect(sessions.invalidateRemoteMcpSessions).toHaveBeenCalledTimes(2);
    expect(sessions.invalidateRemoteMcpSessions).toHaveBeenNthCalledWith(
      1,
      'https://alpha.example/mcp'
    );
    expect(sessions.invalidateRemoteMcpSessions).toHaveBeenNthCalledWith(
      2,
      'https://alpha.example/mcp'
    );
  });

  it('invalidates the removed endpoint when a server is deleted', () => {
    const server = addServer();

    deleteRemoteMcpServer(server.id);

    expect(sessions.invalidateRemoteMcpSessions).toHaveBeenCalledTimes(1);
    expect(sessions.invalidateRemoteMcpSessions).toHaveBeenCalledWith('https://alpha.example/mcp');
  });
});
