import * as shared from '@kilocode/app-shared/control-plane';
import { describe, expect, it } from 'vitest';
import * as sdkTerminal from '../../../../packages/sandbox-sdk/src/terminal-protocol';
import { SANDBOX_STATUS_DETAIL_MESSAGES } from './sandbox-status.js';
import * as workerTerminal from './sandbox-terminal-protocol.js';
import { SANDBOX_TERMINAL_CLOSE } from './sandbox-terminal-protocol.js';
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
  it('keeps the isolated wrapper terminal protocol aligned with the standalone SDK', () => {
    expect(workerTerminal.SANDBOX_TERMINAL_CLOSE).toEqual(sdkTerminal.SANDBOX_TERMINAL_CLOSE);
    expect(workerTerminal.SANDBOX_TERMINAL_LIMITS).toEqual(sdkTerminal.SANDBOX_TERMINAL_LIMITS);
    expect(workerTerminal.SANDBOX_TERMINAL_ACTIVITY_WINDOW_MS).toBe(
      sdkTerminal.SANDBOX_TERMINAL_ACTIVITY_WINDOW_MS
    );
    expect(workerTerminal.SANDBOX_TERMINAL_PATH_PREFIX).toBe(
      sdkTerminal.SANDBOX_TERMINAL_PATH_PREFIX
    );
    expect(workerTerminal.SANDBOX_TERMINAL_CAPABILITY_HEADER).toBe(
      sdkTerminal.SANDBOX_TERMINAL_CAPABILITY_HEADER
    );
    for (const value of ['00000000-0000-4000-8000-000000000001', 'not-an-id', 42]) {
      expect(workerTerminal.sandboxTerminalIdSchema.safeParse(value).success).toBe(
        sdkTerminal.sandboxTerminalIdSchema.safeParse(value).success
      );
    }
    for (const value of [
      { type: 'resize', cols: 1, rows: 1 },
      { type: 'resize', cols: 1000, rows: 500 },
      { type: 'resize', cols: 1001, rows: 500 },
      { type: 'resize', cols: 80, rows: 24, extra: true },
    ]) {
      const worker = workerTerminal.sandboxTerminalClientMessageSchema.safeParse(value);
      const sdk = sdkTerminal.sandboxTerminalClientMessageSchema.safeParse(value);
      expect(worker.success).toBe(sdk.success);
      if (worker.success && sdk.success) expect(worker.data).toEqual(sdk.data);
    }
    for (const value of [
      { type: 'exit', exitCode: 0, signal: null },
      { type: 'exit', exitCode: null, signal: 'SIGTERM' },
      { type: 'exit', exitCode: 0, signal: null, extra: true },
    ]) {
      const worker = workerTerminal.sandboxTerminalExitMessageSchema.safeParse(value);
      const sdk = sdkTerminal.sandboxTerminalExitMessageSchema.safeParse(value);
      expect(worker.success).toBe(sdk.success);
      if (worker.success && sdk.success) expect(worker.data).toEqual(sdk.data);
    }
    for (const [controlUrl, terminalId] of [
      ['https://example.test/sandbox-control/sbx', 'terminal/1'],
      ['https://example.test/other/sbx', 'terminal-1'],
      ['not a url', 'terminal-1'],
    ]) {
      expect(workerTerminal.sandboxTerminalUrl(controlUrl, terminalId)).toBe(
        sdkTerminal.sandboxTerminalUrl(controlUrl, terminalId)
      );
    }
  });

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
});
