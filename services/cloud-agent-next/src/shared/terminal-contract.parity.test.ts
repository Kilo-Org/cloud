import * as shared from '@kilocode/app-shared/control-plane';
import { describe, expect, it } from 'vitest';
import {
  TERMINAL_CLOSE_CODES,
  TERMINAL_LIMITS,
  terminalExitFrameSchema,
} from '../../../../packages/sandbox-sdk/src/terminal';
import { SANDBOX_STATUS_DETAIL_MESSAGES } from './sandbox-status.js';
import {
  SANDBOX_TERMINAL_CLOSE,
  SANDBOX_TERMINAL_LIMITS,
  sandboxTerminalExitMessageSchema,
} from './sandbox-terminal-protocol.js';
import {
  TERMINAL_ERROR_CODES,
  TERMINAL_ERROR_METADATA,
  TERMINAL_SANDBOX_SLEEPING_MESSAGE,
  classifyTerminalClose,
  classifyTerminalError,
  classifyTerminalErrorMessage,
  readTerminalErrorSignal,
  readTerminalErrorTrpcCode,
} from './terminal-errors.js';

describe('terminal contract parity', () => {
  it('keeps the isolated wrapper close codes aligned with the shared contract', () => {
    expect(SANDBOX_TERMINAL_CLOSE).toEqual(shared.TERMINAL_CLOSE_CODES);
    expect(
      shared.classifyTerminalClose({ code: 4000, reason: 'Terminal connection replaced' })
    ).toEqual({ kind: 'replaced' });
  });

  it('keeps Worker terminal exports backed by the shared contract', () => {
    expect(TERMINAL_ERROR_CODES).toBe(shared.TERMINAL_ERROR_CODES);
    expect(TERMINAL_ERROR_METADATA).toBe(shared.TERMINAL_ERROR_METADATA);
    expect(classifyTerminalError).toBe(shared.classifyTerminalError);
    expect(classifyTerminalClose).toBe(shared.classifyTerminalClose);
    expect(readTerminalErrorSignal).toBe(shared.readTerminalErrorSignal);
    expect(readTerminalErrorTrpcCode).toBe(shared.readTerminalErrorTrpcCode);
    expect(classifyTerminalErrorMessage).toBe(shared.classifyTerminalErrorMessage);
  });

  it('keeps the terminal sleeping message equal to the sandbox status detail', () => {
    expect(TERMINAL_SANDBOX_SLEEPING_MESSAGE).toBe(SANDBOX_STATUS_DETAIL_MESSAGES.sandbox_stopped);
  });

  it('keeps the sandbox SDK terminal protocol aligned with the server protocol', () => {
    expect(TERMINAL_CLOSE_CODES).toEqual(SANDBOX_TERMINAL_CLOSE);
    expect(TERMINAL_LIMITS).toEqual({
      frameBytes: SANDBOX_TERMINAL_LIMITS.frameBytes,
      maxCols: SANDBOX_TERMINAL_LIMITS.maxCols,
      maxRows: SANDBOX_TERMINAL_LIMITS.maxRows,
    });

    const frames: unknown[] = [
      { type: 'exit', exitCode: 0, signal: null },
      { type: 'exit', exitCode: null, signal: 'SIGTERM' },
      { type: 'resize', cols: 80, rows: 24 },
      { type: 'exit', exitCode: 1.5, signal: null },
      { type: 'exit', exitCode: 0 },
      { type: 'exit', exitCode: 0, signal: null, extra: true },
    ];
    for (const frame of frames) {
      const sdk = terminalExitFrameSchema.safeParse(frame);
      const server = sandboxTerminalExitMessageSchema.safeParse(frame);
      expect(sdk.success).toBe(server.success);
      if (sdk.success && server.success) expect(sdk.data).toEqual(server.data);
    }
  });
});
