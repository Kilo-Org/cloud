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
  it('keeps the Worker terminal protocol re-exporting the SDK definitions', () => {
    expect(workerTerminal.SANDBOX_TERMINAL_CLOSE).toBe(sdkTerminal.SANDBOX_TERMINAL_CLOSE);
    expect(workerTerminal.SANDBOX_TERMINAL_LIMITS).toBe(sdkTerminal.SANDBOX_TERMINAL_LIMITS);
    expect(workerTerminal.SANDBOX_TERMINAL_ACTIVITY_WINDOW_MS).toBe(
      sdkTerminal.SANDBOX_TERMINAL_ACTIVITY_WINDOW_MS
    );
    expect(workerTerminal.SANDBOX_TERMINAL_PATH_PREFIX).toBe(
      sdkTerminal.SANDBOX_TERMINAL_PATH_PREFIX
    );
    expect(workerTerminal.SANDBOX_TERMINAL_CAPABILITY_HEADER).toBe(
      sdkTerminal.SANDBOX_TERMINAL_CAPABILITY_HEADER
    );
    expect(workerTerminal.sandboxTerminalIdSchema).toBe(sdkTerminal.sandboxTerminalIdSchema);
    expect(workerTerminal.sandboxTerminalSizeSchema).toBe(sdkTerminal.sandboxTerminalSizeSchema);
    expect(workerTerminal.sandboxTerminalClientMessageSchema).toBe(
      sdkTerminal.sandboxTerminalClientMessageSchema
    );
    expect(workerTerminal.sandboxTerminalExitMessageSchema).toBe(
      sdkTerminal.sandboxTerminalExitMessageSchema
    );
    expect(workerTerminal.sandboxTerminalUrl).toBe(sdkTerminal.sandboxTerminalUrl);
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
