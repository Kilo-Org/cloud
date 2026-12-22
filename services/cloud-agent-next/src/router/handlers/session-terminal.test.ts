import { TRPCError } from '@trpc/server';
import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { SANDBOX_STATUS_DETAIL_MESSAGES } from '../../shared/sandbox-status.js';
import {
  TERMINAL_ERROR_CODES,
  TERMINAL_ACCESS_DENIED_PREFIX,
  TERMINAL_SESSION_NOT_FOUND_MESSAGE,
  TERMINAL_WORKSPACE_NOT_READY_MESSAGE,
  readTerminalErrorSignal,
  readTerminalErrorTrpcCode,
  terminalErrorMetadata,
  type TerminalErrorCode,
} from '../../shared/terminal-errors.js';
import type { Env, TRPCContext } from '../../types.js';
import { router } from '../auth.js';
import { createSessionTerminalHandlers } from './session-terminal.js';

const mocks = vi.hoisted(() => ({
  getSandboxSessionStub: vi.fn(),
  requireCurrentSessionAccess: vi.fn(),
  logger: {
    setTags: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    withFields: vi.fn(),
  },
}));

vi.mock('../../sandbox-session/session-stub.js', () => ({
  getSandboxSessionStub: mocks.getSandboxSessionStub,
}));
vi.mock('../../session-access.js', () => ({
  requireCurrentSessionAccess: mocks.requireCurrentSessionAccess,
}));
vi.mock('../../logger.js', () => ({
  logger: mocks.logger,
  withLogTags: async (_tags: unknown, fn: () => Promise<unknown>) => fn(),
}));

mocks.logger.withFields.mockReturnValue(mocks.logger);

const api = router({ ...createSessionTerminalHandlers() });
const sessionId = 'workspace_11111111-1111-4111-8111-111111111111';
const ptyId = 'pty_1';
const pty = {
  id: ptyId,
  title: 'Terminal',
  command: '/bin/bash',
  args: [],
  cwd: '/workspace',
  status: 'running' as const,
  pid: 4242,
};

const procedures = [
  {
    name: 'createTerminal',
    method: 'terminalCreate',
    input: { cloudAgentSessionId: sessionId, cols: 120, rows: 40 },
    output: { pty },
    stubInput: { operationId: expect.any(String), cols: 120, rows: 40 },
  },
  {
    name: 'resizeTerminal',
    method: 'terminalResize',
    input: { cloudAgentSessionId: sessionId, ptyId, cols: 100, rows: 30 },
    output: { pty },
    stubInput: { ptyId, cols: 100, rows: 30 },
  },
  {
    name: 'closeTerminal',
    method: 'terminalClose',
    input: { cloudAgentSessionId: sessionId, ptyId },
    output: { success: true },
    stubInput: { ptyId },
  },
] as const;

const httpStatusByTrpcCode = {
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  PRECONDITION_FAILED: 412,
  SERVICE_UNAVAILABLE: 503,
} as const;

function fixture() {
  const stub = {
    terminalCreate: vi.fn().mockResolvedValue({ success: true, data: { pty } }),
    terminalResize: vi.fn().mockResolvedValue({ success: true, data: { pty } }),
    terminalClose: vi.fn().mockResolvedValue({ success: true, data: { success: true } }),
  };
  mocks.getSandboxSessionStub.mockReturnValue(stub);
  const env = {} as Env;

  const call = (path: string, input: unknown) => {
    const request = new Request(`https://terminal.test/trpc/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
    return fetchRequestHandler({
      endpoint: '/trpc',
      req: request,
      router: api,
      createContext: () =>
        ({
          env,
          request,
          userId: 'owner',
          authToken: 'fixture-token',
        }) satisfies TRPCContext,
    });
  };

  return { stub, call };
}

async function expectTerminalFailure(
  call: (path: string, input: unknown) => Promise<Response>,
  path: string,
  input: unknown,
  expected: { code: TerminalErrorCode; message: string }
) {
  const response = await call(path, input);
  const metadata = terminalErrorMetadata(expected.code);
  const expectedStatus = httpStatusByTrpcCode[metadata.trpcCode];
  expect(response.status).toBe(expectedStatus);

  const body = (await response.json()) as {
    error: {
      message: string;
      data: {
        code: string;
        httpStatus: number;
        path: string;
        error: TerminalErrorCode;
        retryable: boolean;
        clientError: {
          code: TerminalErrorCode;
          message: string;
          retryable: boolean;
        };
      };
    };
  };
  expect(body.error.message).toBe(expected.message);
  expect(body.error.data).toMatchObject({
    code: metadata.trpcCode,
    httpStatus: expectedStatus,
    path,
    error: expected.code,
    retryable: metadata.retryable,
    clientError: {
      code: expected.code,
      message: expected.message,
      retryable: metadata.retryable,
    },
  });
  expect(readTerminalErrorTrpcCode(body.error)).toBe(metadata.trpcCode);
  expect(readTerminalErrorSignal(body.error)).toEqual({
    code: expected.code,
    retryable: metadata.retryable,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.logger.withFields.mockReturnValue(mocks.logger);
  mocks.requireCurrentSessionAccess.mockResolvedValue(undefined);
});

describe('session terminal handlers', () => {
  describe.each(procedures)('$name', procedure => {
    it.each(Object.values(TERMINAL_ERROR_CODES))(
      'propagates canonical %s failure through the tRPC error envelope',
      async code => {
        const { stub, call } = fixture();
        const message = `terminal failed with ${code}`;
        stub[procedure.method].mockResolvedValue({
          success: false,
          error: message,
          errorCode: code,
        });

        await expectTerminalFailure(call, procedure.name, procedure.input, { code, message });
      }
    );

    it.each([
      {
        label: 'workspace-not-ready legacy message',
        message: TERMINAL_WORKSPACE_NOT_READY_MESSAGE,
        code: TERMINAL_ERROR_CODES.WORKSPACE_NOT_READY,
      },
      {
        label: 'session-not-found legacy message',
        message: TERMINAL_SESSION_NOT_FOUND_MESSAGE,
        code: TERMINAL_ERROR_CODES.SESSION_NOT_FOUND,
      },
      {
        label: 'access-denied legacy message',
        message: `${TERMINAL_ACCESS_DENIED_PREFIX} denied`,
        code: TERMINAL_ERROR_CODES.ACCESS_DENIED,
      },
      {
        label: 'sleeping sandbox legacy message',
        message: SANDBOX_STATUS_DETAIL_MESSAGES.sandbox_stopped,
        code: TERMINAL_ERROR_CODES.SANDBOX_SLEEPING,
      },
    ])('classifies $label without a typed errorCode', async ({ message, code }) => {
      const { stub, call } = fixture();
      stub[procedure.method].mockResolvedValue({ success: false, error: message });

      await expectTerminalFailure(call, procedure.name, procedure.input, { code, message });
    });

    it('classifies an unknown server failure as a non-retryable request failure', async () => {
      const { stub, call } = fixture();
      const message = 'PTY allocation failed';
      stub[procedure.method].mockResolvedValue({ success: false, error: message });

      await expectTerminalFailure(call, procedure.name, procedure.input, {
        code: TERMINAL_ERROR_CODES.REQUEST_FAILED,
        message,
      });
    });

    it('ignores an unrecognized errorCode and classifies the legacy message', async () => {
      const { stub, call } = fixture();
      const message = TERMINAL_SESSION_NOT_FOUND_MESSAGE;
      stub[procedure.method].mockResolvedValue({
        success: false,
        error: message,
        errorCode: 'TERMINAL_UNKNOWN',
      });

      await expectTerminalFailure(call, procedure.name, procedure.input, {
        code: TERMINAL_ERROR_CODES.SESSION_NOT_FOUND,
        message,
      });
    });

    it.each([
      { label: 'missing error and data', result: { success: false } },
      { label: 'missing data on success', result: { success: true } },
    ])('defaults $label to retryable unavailable', async ({ result }) => {
      const { stub, call } = fixture();
      stub[procedure.method].mockResolvedValue(result);

      await expectTerminalFailure(call, procedure.name, procedure.input, {
        code: TERMINAL_ERROR_CODES.UNAVAILABLE,
        message: 'Terminal is unavailable',
      });
    });

    it('refuses access before resolving the session stub', async () => {
      const { stub, call } = fixture();
      mocks.requireCurrentSessionAccess.mockRejectedValueOnce(
        new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' })
      );

      const response = await call(procedure.name, procedure.input);

      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        error: {
          message: 'Session access denied',
          data: { code: 'FORBIDDEN', httpStatus: 403, path: procedure.name },
        },
      });
      expect(mocks.requireCurrentSessionAccess).toHaveBeenCalledWith(
        expect.objectContaining({
          env: expect.any(Object),
          kiloUserId: 'owner',
          cloudAgentSessionId: sessionId,
        })
      );
      expect(mocks.getSandboxSessionStub).not.toHaveBeenCalled();
      expect(stub[procedure.method]).not.toHaveBeenCalled();
    });

    it('returns the validated output shape on success', async () => {
      const { stub, call } = fixture();

      const response = await call(procedure.name, procedure.input);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ result: { data: procedure.output } });
      expect(stub[procedure.method]).toHaveBeenCalledTimes(1);
      expect(stub[procedure.method]).toHaveBeenCalledWith(procedure.stubInput);
      expect(mocks.getSandboxSessionStub).toHaveBeenCalledWith(
        expect.any(Object),
        'owner',
        sessionId
      );
    });
  });

  describe('shared terminal size boundaries', () => {
    it('accepts the shared maximum size on create and resize', async () => {
      const { stub, call } = fixture();

      const create = await call('createTerminal', {
        cloudAgentSessionId: sessionId,
        cols: 500,
        rows: 200,
      });
      expect(create.status).toBe(200);
      expect(stub.terminalCreate).toHaveBeenCalledWith({
        operationId: expect.any(String),
        cols: 500,
        rows: 200,
      });

      const resize = await call('resizeTerminal', {
        cloudAgentSessionId: sessionId,
        ptyId,
        cols: 500,
        rows: 200,
      });
      expect(resize.status).toBe(200);
      expect(stub.terminalResize).toHaveBeenCalledWith({ ptyId, cols: 500, rows: 200 });
    });

    it.each([
      { name: 'cols above max', input: { cols: 501, rows: 200 } },
      { name: 'rows above max', input: { cols: 500, rows: 201 } },
      { name: 'cols without rows', input: { cols: 120 } },
    ])('rejects create input with $name', async ({ input }) => {
      const { stub, call } = fixture();
      const response = await call('createTerminal', { cloudAgentSessionId: sessionId, ...input });
      expect(response.status).toBe(400);
      expect(stub.terminalCreate).not.toHaveBeenCalled();
    });

    it.each([
      { name: 'cols above max', input: { cols: 501, rows: 200 } },
      { name: 'rows above max', input: { cols: 500, rows: 201 } },
      { name: 'missing rows', input: { cols: 120 } },
    ])('rejects resize input with $name', async ({ input }) => {
      const { stub, call } = fixture();
      const response = await call('resizeTerminal', {
        cloudAgentSessionId: sessionId,
        ptyId,
        ...input,
      });
      expect(response.status).toBe(400);
      expect(stub.terminalResize).not.toHaveBeenCalled();
    });
  });
});
