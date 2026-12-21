jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const readDb = { marker: 'read' };
  const db = { marker: 'primary' };
  return { db, readDb };
});

jest.mock('@kilocode/web-shared/lib/ai-gateway/connector', () => ({
  resolveConnectionConnector: jest.fn(),
}));

import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { resolveConnectionConnector } from '@kilocode/web-shared/lib/ai-gateway/connector';
import { openAiChatGptConnectorGone } from './connector';
import {
  invalidateOpenAiChatGptConnectorCache,
  resetOpenAiChatGptConnectorCacheForTest,
} from './connector-cache';

const resolveMock = resolveConnectionConnector as jest.Mock;
const STORED = { createdBy: 'user-1' };

describe('openAiChatGptConnectorGone', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetOpenAiChatGptConnectorCacheForTest();
    resolveMock.mockResolvedValue({ kind: 'present' });
  });

  it('caches a present connector across repeated replica checks', async () => {
    await expect(openAiChatGptConnectorGone(STORED)).resolves.toBe(false);
    await expect(openAiChatGptConnectorGone(STORED)).resolves.toBe(false);

    expect(resolveMock).toHaveBeenCalledTimes(1);
    expect(resolveMock).toHaveBeenCalledWith('user-1', readDb);
  });

  it('caches a gone connector until it is explicitly invalidated', async () => {
    resolveMock.mockResolvedValue({ kind: 'gone' });
    await expect(openAiChatGptConnectorGone(STORED)).resolves.toBe(true);

    resolveMock.mockResolvedValue({ kind: 'present' });
    await expect(openAiChatGptConnectorGone(STORED)).resolves.toBe(true);
    expect(resolveMock).toHaveBeenCalledTimes(1);

    invalidateOpenAiChatGptConnectorCache('user-1');
    await expect(openAiChatGptConnectorGone(STORED)).resolves.toBe(false);
    expect(resolveMock).toHaveBeenCalledTimes(2);
  });

  it('bypasses the cache when the caller reads the primary database', async () => {
    await expect(openAiChatGptConnectorGone(STORED, db)).resolves.toBe(false);

    resolveMock.mockResolvedValue({ kind: 'gone' });
    await expect(openAiChatGptConnectorGone(STORED, db)).resolves.toBe(true);
    expect(resolveMock).toHaveBeenCalledTimes(2);
  });

  it('never queries the account row for a blank connector id', async () => {
    await expect(openAiChatGptConnectorGone({ createdBy: '   ' })).resolves.toBe(false);
    expect(resolveMock).not.toHaveBeenCalled();
  });
});
