import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ModelPreflightModule from '../session/model-preflight.js';

const { buildPayloadMock, metadataMock, preflightExistingPromptModelMock } = vi.hoisted(() => ({
  buildPayloadMock: vi.fn(),
  metadataMock: vi.fn(),
  preflightExistingPromptModelMock: vi.fn(),
}));

vi.mock('../db/pg.js', () => ({
  getPgDb: vi.fn(),
}));

vi.mock('../session/model-preflight.js', async importOriginal => {
  const actual = await importOriginal<typeof ModelPreflightModule>();
  return {
    ...actual,
    preflightSessionRuntime: vi.fn().mockResolvedValue(undefined),
    preflightExistingPromptModel: preflightExistingPromptModelMock,
  };
});

vi.mock('../session/metadata.js', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  fetchSessionMetadata: metadataMock,
}));

vi.mock('../session/control-plane-session-input.js', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  buildControlPlaneMessagePayload: buildPayloadMock,
}));

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {
    ctx: unknown;
    env: unknown;

    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

import type { Env } from '../types';
import type { SessionMetadata } from '../persistence/session-metadata.js';
import { parseTraceContext, runWithTraceContext } from '../trace.js';
import { handleKiloFacadeRequest } from './user-kilo-facade.js';

const kiloSessionId = 'ses_12345678901234567890123456';
const cloudAgentSessionId = 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

describe('kilo facade default prompt trace forwarding', () => {
  beforeEach(() => {
    buildPayloadMock.mockReset();
    metadataMock.mockReset();
    preflightExistingPromptModelMock.mockReset();
    preflightExistingPromptModelMock.mockResolvedValue(undefined);
    metadataMock.mockResolvedValue({
      metadataSchemaVersion: 2,
      identity: { sessionId: cloudAgentSessionId, userId: 'usr_1' },
      auth: { kiloSessionId },
      lifecycle: { version: 1, timestamp: 1 },
      agent: { mode: 'code', model: 'kilo/test-model' },
    } satisfies SessionMetadata);
    buildPayloadMock.mockImplementation(
      async ({
        turn,
      }: {
        turn: {
          id?: string;
          type: 'prompt' | 'command';
          prompt?: string;
          command?: string;
          arguments?: string;
        };
      }) => ({
        messageId: turn.id ?? 'msg_generated_0001',
        turn: {
          type: turn.type,
          prompt: turn.prompt,
          command: turn.command,
          arguments: turn.arguments,
        },
        agent: { mode: 'code', model: 'test-model' },
      })
    );
  });

  it.each([
    {
      path: 'prompt_async',
      body: {
        messageID: 'msg_018f1e2d3c4bPromptTrace123',
        parts: [{ type: 'text', text: 'hello' }],
      },
    },
    {
      path: 'command',
      body: {
        messageID: 'msg_018f1e2d3c4bCommandTrace12',
        command: 'commit',
        arguments: '-m hello',
      },
    },
  ])('forwards the ambient trace carrier through $path admission', async ({ path, body }) => {
    const traceparent = `00-${'4'.repeat(32)}-${'5'.repeat(16)}-01`;
    const tracestate = 'kilo=test';
    const send = vi.fn(async () => ({ type: 'ok' }));
    const env = {
      SANDBOX_SESSION: {
        idFromName: vi.fn(() => 'sandbox-session-do-id'),
        get: vi.fn(() => ({ send })),
      },
    } as unknown as Env;
    const request = new Request(`http://worker.test/kilo/session/${kiloSessionId}/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', traceparent, tracestate },
      body: JSON.stringify(body),
    });

    const response = await runWithTraceContext(parseTraceContext(request.headers), () =>
      handleKiloFacadeRequest({
        request,
        env,
        userId: 'usr_1',
        authToken: 'validated-token',
        deps: {
          resolveRootSessionForKiloSession: vi.fn(async () => ({
            cloudAgentSessionId,
          })),
          validatePromptBalance: vi.fn(async () => ({ success: true as const })),
        },
      })
    );

    expect(response.status).toBe(204);
    expect(send).toHaveBeenCalledWith(expect.anything(), { traceparent, tracestate });
  });
});
