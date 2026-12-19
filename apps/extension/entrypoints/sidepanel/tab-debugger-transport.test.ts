import { describe, expect, it, vi } from 'vitest';
import { WEB_MCP_DISCOVER_MESSAGE, WEB_MCP_EXECUTE_MESSAGE } from '@/src/shared/tab-debugger';

const mocks = vi.hoisted(() => ({
  sendMessage: vi.fn(),
}));

// eslint-disable-next-line vitest/prefer-import-in-mock, jest/no-untyped-mock-factory
vi.mock('#imports', () => ({
  browser: {
    runtime: { sendMessage: mocks.sendMessage },
  },
}));

// eslint-disable-next-line import/first
import { sendSidepanelBackgroundMessage } from './tab-debugger-transport';

const discoverRequest = { tabId: 7, type: WEB_MCP_DISCOVER_MESSAGE } as const;

describe('sidepanel background message transport', () => {
  it('returns the validated response for the expected message type', async () => {
    mocks.sendMessage.mockReset();
    const response = {
      ok: true,
      result: { ok: true, value: { documentId: 'doc-1', tools: [] } },
      type: WEB_MCP_DISCOVER_MESSAGE,
    } as const;
    mocks.sendMessage.mockResolvedValueOnce(response);

    await expect(
      sendSidepanelBackgroundMessage(discoverRequest, WEB_MCP_DISCOVER_MESSAGE)
    ).resolves.toStrictEqual({ ok: true, response });
    expect(mocks.sendMessage).toHaveBeenCalledWith(discoverRequest);
  });

  it('maps a malformed envelope to the invalid response error', async () => {
    mocks.sendMessage.mockReset();
    mocks.sendMessage.mockResolvedValueOnce({ unexpected: true });

    await expect(
      sendSidepanelBackgroundMessage(discoverRequest, WEB_MCP_DISCOVER_MESSAGE)
    ).resolves.toStrictEqual({
      error: 'Extension background returned an invalid response.',
      ok: false,
    });
  });

  it('maps a background ok:false response to its error text', async () => {
    mocks.sendMessage.mockReset();
    mocks.sendMessage.mockResolvedValueOnce({ error: 'tab closed', ok: false });

    await expect(
      sendSidepanelBackgroundMessage(discoverRequest, WEB_MCP_DISCOVER_MESSAGE)
    ).resolves.toStrictEqual({ error: 'tab closed', ok: false });
  });

  it('rejects an ok response of a different message type', async () => {
    mocks.sendMessage.mockReset();
    mocks.sendMessage.mockResolvedValueOnce({
      ok: true,
      result: { ok: true, value: 'x' },
      type: WEB_MCP_EXECUTE_MESSAGE,
    });

    await expect(
      sendSidepanelBackgroundMessage(discoverRequest, WEB_MCP_DISCOVER_MESSAGE)
    ).resolves.toStrictEqual({
      error: 'Extension background returned the wrong response.',
      ok: false,
    });
  });

  it('propagates a sendMessage rejection', async () => {
    mocks.sendMessage.mockReset();
    mocks.sendMessage.mockRejectedValueOnce(new Error('background disconnected'));

    await expect(
      sendSidepanelBackgroundMessage(discoverRequest, WEB_MCP_DISCOVER_MESSAGE)
    ).rejects.toThrow('background disconnected');
  });
});
