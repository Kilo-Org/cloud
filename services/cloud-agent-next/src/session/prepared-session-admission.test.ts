import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMetadata } from '../persistence/session-metadata.js';
import type * as MetadataModule from './metadata.js';
import { createDOReplayBudget } from '../utils/do-replay-budget.js';

const send = vi.fn();
const getMessageResult = vi.fn();
const getSandboxSessionStub = vi.hoisted(() => vi.fn());

getSandboxSessionStub.mockImplementation(() => ({ send, getMessageResult }));

vi.mock('../sandbox-session/session-stub.js', () => ({
  getSandboxSessionStub,
}));

const storedMetadata = {
  metadataSchemaVersion: 2,
  identity: { sessionId: 'workspace_12345678-1234-1234-1234-123456789abc', userId: 'usr_1' },
  auth: { kiloSessionId: 'ses_12345678901234567890123456' },
  agent: { mode: 'code', model: 'test/model' },
  initialMessage: { id: 'msg_prepared_1', turn: { type: 'prompt', prompt: 'hello' } },
  finalization: { autoCommit: true },
  workspace: { sandboxId: 'ses-0123456789abcdef', sandboxProvider: 'cloudflare' },
} as unknown as SessionMetadata;

const fetchSessionMetadata = vi.hoisted(() => vi.fn());

vi.mock('./metadata.js', async importOriginal => ({
  ...(await importOriginal<typeof MetadataModule>()),
  fetchSessionMetadata,
}));

fetchSessionMetadata.mockResolvedValue(storedMetadata);

vi.mock('../execution/attachment-prompt-parts.js', () => ({
  buildSignedPromptAttachments: vi.fn(async () => []),
}));

import {
  admitPreparedInitialMessage,
  replayPreparedInitialMessageIfAlreadyAdmitted,
} from './prepared-session-admission.js';

const ctx = { env: {} as never, userId: 'usr_1', replayBudget: createDOReplayBudget() };
const input = { cloudAgentSessionId: 'workspace_12345678-1234-1234-1234-123456789abc' };

describe('retained prepared admission on the control plane', () => {
  beforeEach(() => {
    send.mockReset().mockResolvedValue({ type: 'ok' });
    getMessageResult.mockReset();
    getSandboxSessionStub.mockClear();
    vi.mocked(fetchSessionMetadata).mockClear();
  });

  it('admits the stored initial turn through the V2 send RPC', async () => {
    const ack = await admitPreparedInitialMessage(input, ctx);
    expect(ack.messageId).toBe('msg_prepared_1');
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        messageId: 'msg_prepared_1',
        turn: { type: 'prompt', prompt: 'hello' },
        agent: expect.objectContaining({ mode: 'code', model: 'test/model' }),
      })
    );
  });

  it('replays the initial send once after a confirmed reset and returns the queued ack', async () => {
    const reset = new Error('Durable Object reset because its code was updated.');
    send.mockRejectedValueOnce(reset).mockResolvedValue({ type: 'ok' });

    const ack = await admitPreparedInitialMessage(input, {
      ...ctx,
      replayBudget: createDOReplayBudget(),
    });

    expect(ack).toEqual({
      cloudAgentSessionId: input.cloudAgentSessionId,
      status: 'started',
      streamUrl: `/stream?cloudAgentSessionId=${input.cloudAgentSessionId}`,
      messageId: 'msg_prepared_1',
      delivery: 'queued',
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0]).toBe(send.mock.calls[0]?.[0]);
  });

  it('replays an already-admitted initial turn from the message result', async () => {
    getMessageResult.mockResolvedValue({
      type: 'found',
      result: { status: 'running', messageId: 'msg_prepared_1' },
    });
    const ack = await replayPreparedInitialMessageIfAlreadyAdmitted(input, ctx);
    expect(ack?.messageId).toBe('msg_prepared_1');
    expect(send).not.toHaveBeenCalled();
  });

  it('replays a queued and a completed initial turn without claiming it was sent', async () => {
    for (const status of ['queued', 'completed'] as const) {
      getMessageResult.mockResolvedValue({
        type: 'found',
        result: { status, messageId: 'msg_prepared_1' },
      });
      const ack = await replayPreparedInitialMessageIfAlreadyAdmitted(input, ctx);
      expect(ack?.messageId).toBe('msg_prepared_1');
      expect(ack?.delivery).toBe('queued');
    }
    expect(send).not.toHaveBeenCalled();
  });

  it.each(['failed', 'interrupted'] as const)(
    'surfaces the typed non-retryable failure for a %s initial turn',
    async status => {
      getMessageResult.mockResolvedValue({
        type: 'found',
        result: { status, messageId: 'msg_prepared_1' },
      });
      await expect(replayPreparedInitialMessageIfAlreadyAdmitted(input, ctx)).rejects.toMatchObject(
        { code: 'BAD_REQUEST', message: 'session_creation_failed' }
      );
      expect(send).not.toHaveBeenCalled();
    }
  );

  it('does not replay an initial turn that was never admitted', async () => {
    getMessageResult.mockResolvedValue({ type: 'message-not-found' });
    await expect(replayPreparedInitialMessageIfAlreadyAdmitted(input, ctx)).resolves.toBe(
      undefined
    );
  });

  it('reuses prefetched metadata without fetching for replay and admission', async () => {
    getMessageResult.mockResolvedValue({ type: 'message-not-found' });
    await expect(
      replayPreparedInitialMessageIfAlreadyAdmitted(input, {
        ...ctx,
        prefetchedMetadata: storedMetadata,
      })
    ).resolves.toBeUndefined();

    const ack = await admitPreparedInitialMessage(input, {
      ...ctx,
      prefetchedMetadata: storedMetadata,
    });
    expect(ack.messageId).toBe('msg_prepared_1');
    expect(fetchSessionMetadata).not.toHaveBeenCalled();
  });

  it('treats null prefetched metadata as a missing session without fetching', async () => {
    await expect(
      replayPreparedInitialMessageIfAlreadyAdmitted(input, { ...ctx, prefetchedMetadata: null })
    ).resolves.toBeUndefined();
    await expect(
      admitPreparedInitialMessage(input, { ...ctx, prefetchedMetadata: null })
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Session not found' });
    expect(fetchSessionMetadata).not.toHaveBeenCalled();
  });

  it('rejects prefetched metadata with a mismatched identity', async () => {
    const mismatched = {
      ...storedMetadata,
      identity: { ...storedMetadata.identity, userId: 'usr_2' },
    } as SessionMetadata;

    await expect(
      replayPreparedInitialMessageIfAlreadyAdmitted(input, {
        ...ctx,
        prefetchedMetadata: mismatched,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      admitPreparedInitialMessage(input, { ...ctx, prefetchedMetadata: mismatched })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(fetchSessionMetadata).not.toHaveBeenCalled();
  });
});
