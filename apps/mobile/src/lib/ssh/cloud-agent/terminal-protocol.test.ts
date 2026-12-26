import { describe, expect, it } from 'vitest';

import { MobileUtsError } from '@/lib/auth/uts-error';
import { ProtectedDataUnavailableError } from '@/lib/protected-data';

import {
  classifyTerminalClose,
  classifyTerminalFailure,
  isPtyControlFrame,
  parseTerminalFrame,
  resolveTerminalWsUrl,
  type TerminalFrame,
  terminalReconnectDelayMs,
} from './terminal-protocol';

const SANDBOX_SLEEPING = 'The sandbox is sleeping. Send a message to resume.';

function trpcError(code: string, message: string) {
  return Object.assign(new Error(message), { data: { code, message } });
}

function binary(bytes: number[]): TerminalFrame {
  return { kind: 'binary', data: new Uint8Array(bytes).buffer };
}

function text(value: string): TerminalFrame {
  return { kind: 'text', text: value };
}

describe('resolveTerminalWsUrl', () => {
  it('resolves the ticket path against the Worker and upgrades the scheme', () => {
    expect(resolveTerminalWsUrl('/terminal?ptyId=pty_1', 'https://worker.test')).toBe(
      'wss://worker.test/terminal?ptyId=pty_1'
    );
    expect(resolveTerminalWsUrl('/terminal?ptyId=pty_1', 'http://localhost:8787')).toBe(
      'ws://localhost:8787/terminal?ptyId=pty_1'
    );
  });

  it('keeps an absolute socket url as it is', () => {
    expect(resolveTerminalWsUrl('wss://worker.test/terminal?ptyId=pty_1', 'http://localhost')).toBe(
      'wss://worker.test/terminal?ptyId=pty_1'
    );
  });

  it('refuses an empty url rather than connecting to the base', () => {
    expect(() => resolveTerminalWsUrl('', 'https://worker.test')).toThrow();
  });
});

describe('isPtyControlFrame', () => {
  it('treats a NUL-prefixed binary frame as control', () => {
    expect(isPtyControlFrame(binary([0x00, 0x31]))).toBe(true);
    expect(isPtyControlFrame(binary([27, 91]))).toBe(false);
  });

  it('treats a NUL-prefixed or cursor text frame as control', () => {
    expect(isPtyControlFrame(text('\u0000{"cursor":3}'))).toBe(true);
    expect(isPtyControlFrame(text('{"cursor":"12"}'))).toBe(true);
    expect(isPtyControlFrame(text('{"other":1}'))).toBe(false);
    expect(isPtyControlFrame(text('{"cursor":'))).toBe(false);
  });

  it('requires cursor to be the sole key with a numeric or string value', () => {
    expect(isPtyControlFrame(text('{"cursor":0}'))).toBe(true);
    expect(isPtyControlFrame(text('{"cursor":-1.5}'))).toBe(true);
    expect(isPtyControlFrame(text('{"cursor":""}'))).toBe(true);
    expect(isPtyControlFrame(text('{"cursor":true}'))).toBe(false);
    expect(isPtyControlFrame(text('{"cursor":null}'))).toBe(false);
    expect(isPtyControlFrame(text('{"cursor":{"value":1}}'))).toBe(false);
    expect(isPtyControlFrame(text('{"cursor":1,"extra":2}'))).toBe(false);
    expect(isPtyControlFrame(text('{"extra":2,"cursor":1}'))).toBe(false);
    expect(isPtyControlFrame(text('{}'))).toBe(false);
    expect(isPtyControlFrame(text('[]'))).toBe(false);
    expect(isPtyControlFrame(text('"cursor"'))).toBe(false);
    expect(isPtyControlFrame(text('{"cursor":1} trailing'))).toBe(false);
  });

  it('lets ordinary output through', () => {
    expect(isPtyControlFrame(text('total 4'))).toBe(false);
    expect(isPtyControlFrame(text(''))).toBe(false);
  });
});

describe('parseTerminalFrame', () => {
  it('separates the text and binary payloads a socket delivers', () => {
    expect(parseTerminalFrame('ok\n')).toEqual({ kind: 'text', text: 'ok\n' });
    expect(parseTerminalFrame(new Uint8Array([0x68, 0x69]).buffer)).toEqual(binary([0x68, 0x69]));
  });

  it('drops a payload that is neither', () => {
    expect(parseTerminalFrame(null)).toBeNull();
    expect(parseTerminalFrame(undefined)).toBeNull();
    expect(parseTerminalFrame(new Uint8Array([0x68]))).toBeNull();
    expect(parseTerminalFrame(new DataView(new ArrayBuffer(1)))).toBeNull();
    expect(parseTerminalFrame(42)).toBeNull();
    expect(parseTerminalFrame(true)).toBeNull();
    expect(parseTerminalFrame({ kind: 'text', text: 'x' })).toBeNull();
    expect(parseTerminalFrame(new Object('ok'))).toBeNull();
  });

  it('preserves empty string and empty ArrayBuffer frames', () => {
    expect(parseTerminalFrame('')).toEqual({ kind: 'text', text: '' });
    expect(parseTerminalFrame(new ArrayBuffer(0))).toEqual({
      kind: 'binary',
      data: new ArrayBuffer(0),
    });
  });
});

describe('terminalReconnectDelayMs', () => {
  it('backs off one second at a time, capped at five', () => {
    expect([0, 1, 2, 3, 9].map(attempt => terminalReconnectDelayMs(attempt))).toEqual([
      1_000, 2_000, 4_000, 5_000, 5_000,
    ]);
  });
});

describe('classifyTerminalFailure', () => {
  it('reads a sleeping sandbox as retryable by the screen, not by the socket', () => {
    expect(classifyTerminalFailure(trpcError('SERVICE_UNAVAILABLE', SANDBOX_SLEEPING))).toEqual({
      kind: 'stopped',
    });
  });

  it('keeps a missing or interactive-only session final', () => {
    expect(classifyTerminalFailure(trpcError('NOT_FOUND', 'Session not found'))).toEqual({
      kind: 'final',
      reason: 'not-found',
    });
    expect(classifyTerminalFailure(trpcError('FORBIDDEN', 'No access'))).toEqual({
      kind: 'final',
      reason: 'forbidden',
    });
    expect(
      classifyTerminalFailure(new Error('Only interactive Cloud Agent sessions have a terminal'))
    ).toEqual({ kind: 'final', reason: 'forbidden' });
  });

  it('retries a transport failure and a wrapper that is not ready', () => {
    expect(classifyTerminalFailure(new Error('Network request failed'))).toEqual({
      kind: 'retry',
      waitingForWorkspace: false,
    });
    expect(
      classifyTerminalFailure(
        trpcError('PRECONDITION_FAILED', 'Terminal unavailable until the workspace is prepared')
      )
    ).toEqual({ kind: 'retry', waitingForWorkspace: true });
    expect(
      classifyTerminalFailure(
        trpcError(
          'SERVICE_UNAVAILABLE',
          'Terminal is unavailable because the session wrapper is not healthy'
        )
      )
    ).toEqual({ kind: 'retry', waitingForWorkspace: false });
    expect(
      classifyTerminalFailure(trpcError('SERVICE_UNAVAILABLE', 'Wrapper disconnected'))
    ).toEqual({ kind: 'retry', waitingForWorkspace: false });
  });

  it('gives up on a refusal it cannot retry', () => {
    expect(classifyTerminalFailure(trpcError('BAD_REQUEST', 'PTY limit reached'))).toEqual({
      kind: 'final',
      reason: 'unavailable',
    });
  });

  it.each(['access_denied', 'invalid_target', 'invalid_grant', 'resource_not_available'] as const)(
    'stops on a UTS ticket refusal (%s) a retry cannot change',
    code => {
      expect(classifyTerminalFailure(new MobileUtsError(code))).toEqual({
        kind: 'final',
        reason: 'forbidden',
      });
    }
  );

  it.each([
    'widget_signer_unavailable',
    'invalid_dpop_proof',
    'invalid_request',
    'invalid_client',
    'unauthorized_client',
    'server_error',
  ] as const)('stops on a permanent UTS ticket refusal (%s)', code => {
    expect(classifyTerminalFailure(new MobileUtsError(code))).toEqual({
      kind: 'final',
      reason: 'unavailable',
    });
  });

  it.each(['temporarily_unavailable', 'use_dpop_nonce', 'invalid_response'] as const)(
    'retries a transient UTS ticket refusal (%s)',
    code => {
      expect(classifyTerminalFailure(new MobileUtsError(code))).toEqual({
        kind: 'retry',
        waitingForWorkspace: false,
      });
    }
  );

  it('retries a locked keychain instead of closing the terminal as forbidden', () => {
    expect(classifyTerminalFailure(new ProtectedDataUnavailableError())).toEqual({
      kind: 'retry',
      waitingForWorkspace: false,
    });
  });

  it('classifies structured terminal error signals before message wording', () => {
    expect(
      classifyTerminalFailure({
        data: { code: 'SERVICE_UNAVAILABLE', error: 'TERMINAL_SANDBOX_SLEEPING', retryable: false },
        message: 'Network request failed',
      })
    ).toEqual({ kind: 'stopped' });

    expect(
      classifyTerminalFailure({
        data: {
          code: 'PRECONDITION_FAILED',
          clientError: { code: 'TERMINAL_WORKSPACE_NOT_READY', retryable: true },
        },
        message: 'Wrapper disconnected',
      })
    ).toEqual({ kind: 'retry', waitingForWorkspace: true });

    expect(
      classifyTerminalFailure({
        data: { code: 'SERVICE_UNAVAILABLE', error: 'TERMINAL_PROTOCOL_ERROR' },
        message: 'Terminal unavailable until the workspace is prepared',
      })
    ).toEqual({ kind: 'final', reason: 'unavailable' });

    expect(
      classifyTerminalFailure({
        data: { error: 'TERMINAL_ACCESS_DENIED' },
        message: 'Network request failed',
      })
    ).toEqual({ kind: 'final', reason: 'forbidden' });

    expect(
      classifyTerminalFailure({
        data: { code: 'NOT_FOUND', error: 'TERMINAL_SESSION_NOT_FOUND' },
        message: 'Network request failed',
      })
    ).toEqual({ kind: 'final', reason: 'not-found' });
  });

  it('honors a structured retryable override from the Worker envelope', () => {
    expect(
      classifyTerminalFailure({
        data: { error: 'TERMINAL_UNAVAILABLE', retryable: false },
        message: 'Wrapper disconnected',
      })
    ).toEqual({ kind: 'final', reason: 'unavailable' });

    expect(
      classifyTerminalFailure({
        data: { error: 'TERMINAL_PROTOCOL_ERROR', retryable: true },
        message: 'PTY allocation failed',
      })
    ).toEqual({ kind: 'retry', waitingForWorkspace: false });
  });
});

describe('classifyTerminalClose', () => {
  it('separates a shell exit from a server close and a dropped socket', () => {
    expect(classifyTerminalClose({ code: 1000, reason: 'PTY session ended' })).toEqual({
      kind: 'exited',
    });
    expect(classifyTerminalClose({ code: 1000, reason: 'Terminal closed' })).toEqual({
      kind: 'disconnected',
    });
    expect(classifyTerminalClose({ code: 1006, reason: '' })).toEqual({ kind: 'retry' });
  });

  it('treats a replaced connection as final instead of retrying', () => {
    expect(classifyTerminalClose({ code: 4000, reason: 'Terminal connection replaced' })).toEqual({
      kind: 'replaced',
    });
  });

  it('treats a missing terminal as final not-found and reauth as retryable', () => {
    expect(classifyTerminalClose({ code: 4004, reason: 'No such terminal' })).toEqual({
      kind: 'not-found',
    });
    expect(classifyTerminalClose({ code: 4001, reason: 'Credential expired' })).toEqual({
      kind: 'retry',
    });
  });
});
