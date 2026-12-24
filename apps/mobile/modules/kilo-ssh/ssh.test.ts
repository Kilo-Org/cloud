/* eslint-disable import/no-nodejs-modules, max-lines -- executes the Android terminal emulator DCS handler under Node, never bundled into the app */
import { readFileSync } from 'node:fs';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  BACKGROUND_SESSION_COUNT_TOKEN,
  type ConnectOptions,
  type ParsedKey,
} from './src/ReactNativeSsh.types';
import {
  configureBackgroundSessions,
  connect,
  connectVia,
  parsePrivateKey,
  SshError,
} from './src/ssh';
import { createTerminalDcsHarness } from './tests/java-source-interpreter';

const native = vi.hoisted(() => ({
  addListener: vi.fn(),
  configureBackgroundSessions: vi.fn(),
  connect: vi.fn(),
  connectVia: vi.fn(),
  parsePrivateKey: vi.fn(),
  updateSessionsBody: vi.fn(),
}));

vi.mock('expo', () => ({
  // oxlint-disable-next-line typescript/no-extraneous-class -- the expo mock needs a base class for the module's declared native class
  NativeModule: class {},
  requireNativeModule: () => native,
}));

const harness = createTerminalDcsHarness(
  readFileSync(
    new URL('android/src/main/java/com/termux/terminal/TerminalEmulator.java', import.meta.url),
    'utf8'
  )
);

describe('Android terminal device control', () => {
  it('ignores malformed hex in DCS termcap queries and keeps processing valid parts', () => {
    for (const payload of ['+qZZ', '+q-1', '+q 1']) {
      const result = harness.handle(payload);
      expect(result.writes).toEqual([]);
      expect(
        result.logs.some(log => log.level === 'error' && log.message.includes('non-hex'))
      ).toBe(true);
    }
    const mixed = harness.handle('+qZZ;544E');
    expect(mixed.writes).toEqual(['\u001BP1+r544E=787465726D\u001B\\']);
  });
  it('decodes valid uppercase and lowercase hex in DCS termcap queries', () => {
    expect(harness.handle('+q544E').writes).toEqual(['\u001BP1+r544E=787465726D\u001B\\']);
    expect(harness.handle('+q436f').writes).toEqual(['\u001BP1+r436f=323536\u001B\\']);
  });
});

const parsedKey: ParsedKey = {
  algorithm: 'ssh-ed25519',
  publicKeyOpenssh: 'ssh-ed25519 AAAA test-key',
  fingerprintSha256: 'fingerprint-placeholder',
  encrypted: false,
};

const baseOptions: ConnectOptions = {
  host: 'example.com',
  username: 'alice',
  auth: { type: 'key', privateKeyOpenssh: 'KEY-MATERIAL-PLACEHOLDER' },
};

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to reject');
}

function catchSshError(run: () => unknown): SshError {
  try {
    run();
  } catch (error) {
    if (error instanceof SshError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the call to throw');
}

beforeEach(() => {
  vi.resetAllMocks();
  native.connect.mockResolvedValue('session-1');
  native.connectVia.mockResolvedValue('via-session-1');
  native.parsePrivateKey.mockReturnValue(parsedKey);
});

describe('connect', () => {
  it('applies native defaults and normalizes an omitted key passphrase to null', async () => {
    await expect(connect(baseOptions)).resolves.toBe('session-1');

    expect(native.connect).toHaveBeenCalledWith({
      appSessionId: '',
      attemptId: '',
      host: 'example.com',
      port: 22,
      username: 'alice',
      auth: {
        type: 'key',
        privateKeyOpenssh: 'KEY-MATERIAL-PLACEHOLDER',
        passphrase: null,
      },
      connectTimeoutMs: 15_000,
      keepaliveIntervalS: 15,
    });
  });

  it('forwards explicit options while preserving keepaliveIntervalS: 0', async () => {
    await connect({
      appSessionId: 'app-session',
      attemptId: 'attempt-1',
      host: 'bastion.example.com',
      port: 2222,
      username: 'bob',
      auth: { type: 'key', privateKeyOpenssh: 'PRIVATE-KEY-PLACEHOLDER', passphrase: '' },
      connectTimeoutMs: 4_500,
      keepaliveIntervalS: 0,
    });

    expect(native.connect).toHaveBeenCalledWith({
      appSessionId: 'app-session',
      attemptId: 'attempt-1',
      host: 'bastion.example.com',
      port: 2222,
      username: 'bob',
      auth: { type: 'key', privateKeyOpenssh: 'PRIVATE-KEY-PLACEHOLDER', passphrase: '' },
      connectTimeoutMs: 4_500,
      keepaliveIntervalS: 0,
    });
  });

  it('forwards password and keyboard-interactive auth unchanged', async () => {
    await connect({
      ...baseOptions,
      auth: { type: 'password', password: 'password-value' },
    });
    await connect({
      ...baseOptions,
      auth: { type: 'keyboardInteractive' },
    });

    expect(native.connect).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ auth: { type: 'password', password: 'password-value' } })
    );
    expect(native.connect).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ auth: { type: 'keyboardInteractive' } })
    );
  });

  it('translates a rejected native call into an SshError with the decoded code', async () => {
    native.connect.mockRejectedValue(
      Object.assign(new Error('authentication failed'), { code: 'AuthFailed' })
    );

    const error = await caught(connect(baseOptions));

    expect(error).toBeInstanceOf(SshError);
    expect(error).toMatchObject({
      name: 'SshError',
      code: 'AuthFailed',
      message: 'authentication failed',
    });
  });
});

describe('connectVia', () => {
  it('applies defaults while preserving keepaliveIntervalS: 0 and passphrase', async () => {
    await expect(
      connectVia('jump-session', {
        ...baseOptions,
        auth: {
          type: 'key',
          privateKeyOpenssh: 'PRIVATE-KEY-PLACEHOLDER',
          passphrase: 'passphrase-value',
        },
        keepaliveIntervalS: 0,
      })
    ).resolves.toBe('via-session-1');

    expect(native.connectVia).toHaveBeenCalledWith('jump-session', {
      appSessionId: '',
      attemptId: '',
      host: 'example.com',
      port: 22,
      username: 'alice',
      auth: {
        type: 'key',
        privateKeyOpenssh: 'PRIVATE-KEY-PLACEHOLDER',
        passphrase: 'passphrase-value',
      },
      connectTimeoutMs: 15_000,
      keepaliveIntervalS: 0,
    });
  });

  it('forwards explicit config values through connectVia', async () => {
    await connectVia('jump-session', {
      appSessionId: 'app-session',
      attemptId: 'attempt-2',
      host: 'target.example.com',
      port: 2222,
      username: 'carol',
      auth: { type: 'password', password: 'password-value' },
      connectTimeoutMs: 4_500,
      keepaliveIntervalS: 30,
    });

    expect(native.connectVia).toHaveBeenCalledWith('jump-session', {
      appSessionId: 'app-session',
      attemptId: 'attempt-2',
      host: 'target.example.com',
      port: 2222,
      username: 'carol',
      auth: { type: 'password', password: 'password-value' },
      connectTimeoutMs: 4_500,
      keepaliveIntervalS: 30,
    });
  });

  it('translates a rejected native call into an SshError with the decoded code', async () => {
    native.connectVia.mockRejectedValue(
      Object.assign(new Error('connection refused'), { code: 'Network' })
    );

    const error = await caught(connectVia('jump-session', baseOptions));

    expect(error).toBeInstanceOf(SshError);
    expect(error).toMatchObject({
      name: 'SshError',
      code: 'Network',
      message: 'connection refused',
    });
  });
});

describe('configureBackgroundSessions', () => {
  it('forwards the notification texts and immediately updates the body template', () => {
    const texts = {
      channelName: 'Active sessions',
      title: 'Background sessions',
      bodyTemplate: `Active SSH sessions: ${BACKGROUND_SESSION_COUNT_TOKEN}`,
      disconnectAllLabel: 'Disconnect all',
    };

    configureBackgroundSessions(texts);

    expect(native.configureBackgroundSessions).toHaveBeenCalledWith(
      'Active sessions',
      'Background sessions',
      'Disconnect all'
    );
    expect(native.updateSessionsBody).toHaveBeenCalledWith(
      `Active SSH sessions: ${BACKGROUND_SESSION_COUNT_TOKEN}`
    );
    const configureOrder = native.configureBackgroundSessions.mock.invocationCallOrder[0];
    const updateOrder = native.updateSessionsBody.mock.invocationCallOrder[0];
    if (configureOrder === undefined || updateOrder === undefined) {
      throw new Error('expected both native methods to be called');
    }
    expect(configureOrder).toBeLessThan(updateOrder);
    expect(native.addListener).not.toHaveBeenCalled();
  });

  it('applies updated texts immediately on reconfiguration without adding listeners', () => {
    configureBackgroundSessions({
      channelName: 'Active sessions',
      title: 'Background sessions',
      bodyTemplate: `Active SSH sessions: ${BACKGROUND_SESSION_COUNT_TOKEN}`,
      disconnectAllLabel: 'Disconnect all',
    });
    configureBackgroundSessions({
      channelName: 'Sesiones active',
      title: 'Sesiones en segundo plano',
      bodyTemplate: `Sesiones SSH activas: ${BACKGROUND_SESSION_COUNT_TOKEN}`,
      disconnectAllLabel: 'Desconectar todo',
    });

    expect(native.configureBackgroundSessions).toHaveBeenLastCalledWith(
      'Sesiones active',
      'Sesiones en segundo plano',
      'Desconectar todo'
    );
    expect(native.updateSessionsBody).toHaveBeenLastCalledWith(
      `Sesiones SSH activas: ${BACKGROUND_SESSION_COUNT_TOKEN}`
    );
    expect(native.updateSessionsBody).toHaveBeenCalledTimes(2);
    expect(native.addListener).not.toHaveBeenCalled();
  });
});

describe('parsePrivateKey', () => {
  it('normalizes an omitted passphrase to null and returns the parsed key', () => {
    const key = parsePrivateKey('PRIVATE-KEY-PLACEHOLDER');

    expect(key).toBe(parsedKey);
    expect(native.parsePrivateKey).toHaveBeenCalledWith('PRIVATE-KEY-PLACEHOLDER', null);
  });

  it.each([[''], ['passphrase-value']])('preserves an explicit passphrase %j', passphrase => {
    parsePrivateKey('PRIVATE-KEY-PLACEHOLDER', passphrase);

    expect(native.parsePrivateKey).toHaveBeenCalledWith('PRIVATE-KEY-PLACEHOLDER', passphrase);
  });

  it.each([
    ['KeyParse', 'invalid key'],
    ['WrongPassphrase', 'wrong passphrase'],
  ] as const)('translates a synchronous %s throw into an SshError', (code, message) => {
    native.parsePrivateKey.mockImplementation(() => {
      throw Object.assign(new Error(message), { code });
    });

    const error = catchSshError(() => parsePrivateKey('PRIVATE-KEY-PLACEHOLDER'));

    expect(error).toMatchObject({ name: 'SshError', code, message });
  });

  it('translates an uncoded synchronous throw into a Protocol SshError', () => {
    native.parsePrivateKey.mockImplementation(() => {
      throw new Error('unexpected failure');
    });

    const error = catchSshError(() => parsePrivateKey('PRIVATE-KEY-PLACEHOLDER'));

    expect(error).toMatchObject({
      name: 'SshError',
      code: 'Protocol',
      message: 'unexpected failure',
    });
  });
});
