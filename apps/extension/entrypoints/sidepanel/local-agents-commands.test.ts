/* eslint-disable import/first, jest/no-hooks, jest/no-untyped-mock-factory, vitest/prefer-import-in-mock -- the WXT module mock must precede the command import */
import { beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  sendMessage: vi.fn<(message: unknown) => Promise<unknown>>(),
}));

vi.mock('#imports', () => ({
  browser: {
    runtime: { sendMessage: (message: unknown) => fixture.sendMessage(message) },
  },
}));

import {
  LOCAL_AGENTS_COMMAND_MESSAGE,
  localAgentPanelCommandPayloadSchema,
} from '@/src/shared/local-agents/commands';
import type { LocalAgentPanelCommandPayload } from '@/src/shared/local-agents/commands';
import { sendLocalAgentCommand } from './local-agents-commands';
import type { LocalAgentsCommand } from './local-agents-commands';

const CONTROLLER_ID = '11111111-2222-4333-8444-555555555555';

describe('local agent command dispatch', () => {
  beforeEach(() => {
    fixture.sendMessage.mockReset();
  });

  it('sends a valid stop_all command and returns true only when the background confirms it', async () => {
    fixture.sendMessage.mockResolvedValue({ ok: true });

    await expect(sendLocalAgentCommand({ kind: 'stop_all' })).resolves.toBe(true);
    expect(fixture.sendMessage).toHaveBeenCalledWith({
      kind: 'stop_all',
      type: LOCAL_AGENTS_COMMAND_MESSAGE,
    });
  });

  it('sends a valid disconnect command with its controller id', async () => {
    fixture.sendMessage.mockResolvedValue({ ok: true });

    await expect(
      sendLocalAgentCommand({ controllerId: CONTROLLER_ID, kind: 'disconnect' })
    ).resolves.toBe(true);
    expect(fixture.sendMessage).toHaveBeenCalledWith({
      controllerId: CONTROLLER_ID,
      kind: 'disconnect',
      type: LOCAL_AGENTS_COMMAND_MESSAGE,
    });
  });

  it('rejects a disconnect with a non-UUID controller id without sending it', async () => {
    await expect(
      sendLocalAgentCommand({ controllerId: 'not-a-uuid', kind: 'disconnect' })
    ).resolves.toBe(false);
    expect(fixture.sendMessage).not.toHaveBeenCalled();
  });

  it('returns false when the background reports failure or an unreadable answer', async () => {
    fixture.sendMessage.mockResolvedValueOnce({ ok: false });
    await expect(sendLocalAgentCommand({ kind: 'stop_all' })).resolves.toBe(false);

    fixture.sendMessage.mockResolvedValueOnce('unexpected');
    await expect(sendLocalAgentCommand({ kind: 'stop_all' })).resolves.toBe(false);
  });

  it('returns false when sending throws', async () => {
    fixture.sendMessage.mockRejectedValue(new Error('runtime disconnected'));

    await expect(sendLocalAgentCommand({ kind: 'stop_all' })).resolves.toBe(false);
  });

  it('keeps the local command type aligned with the shared payload schema', () => {
    expectTypeOf<LocalAgentsCommand>().toEqualTypeOf<LocalAgentPanelCommandPayload>();
    expect(
      localAgentPanelCommandPayloadSchema.safeParse({
        controllerId: CONTROLLER_ID,
        kind: 'disconnect',
      }).success
    ).toBe(true);
  });
});
