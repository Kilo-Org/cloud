import { beforeEach, describe, expect, it, vi } from 'vitest';

import { SSH_ERROR_CODES } from './src/ReactNativeSsh.types';
import ReactNativeSsh from './src/ReactNativeSshModule';
import { guard, isRetryableError, SshError, translate } from './src/errors';

const native = vi.hoisted(() => ({
  isRetryableCode: vi.fn(),
}));

vi.mock('expo', () => ({
  // oxlint-disable-next-line typescript/no-extraneous-class -- the expo mock needs a base class for the module's declared native class
  NativeModule: class {},
  requireNativeModule: () => native,
}));

beforeEach(() => {
  vi.resetAllMocks();
});

describe('translate', () => {
  it.each(SSH_ERROR_CODES)('decodes the %s code from a native-shaped error', code => {
    const cause = Object.assign(new Error(`native failure: ${code}`), { code });

    const result = translate(cause);

    expect(result).toBeInstanceOf(Error);
    expect(result).toBeInstanceOf(SshError);
    expect(result).not.toBe(cause);
    expect(result.name).toBe('SshError');
    expect(result.code).toBe(code);
    expect(result.message).toBe(`native failure: ${code}`);
  });

  it('returns an existing SshError unchanged', () => {
    const existing = new SshError('AuthFailed', 'bad credentials');

    expect(translate(existing)).toBe(existing);
  });

  it('falls back to Protocol for an unknown code', () => {
    const result = translate(Object.assign(new Error('mystery'), { code: 'NoSuchCode' }));

    expect(result.code).toBe('Protocol');
    expect(result.message).toBe('mystery');
  });

  it('falls back to Protocol when the code is missing', () => {
    const result = translate(new Error('no code'));

    expect(result.code).toBe('Protocol');
    expect(result.message).toBe('no code');
  });

  it('falls back to Protocol when the code is not a string', () => {
    const result = translate(Object.assign(new Error('numeric code'), { code: 42 }));

    expect(result.code).toBe('Protocol');
    expect(result.message).toBe('numeric code');
  });
});

describe('translate non-Error causes', () => {
  it('handles null without throwing', () => {
    const result = translate(null);

    expect(result).toBeInstanceOf(SshError);
    expect(result.code).toBe('Protocol');
    expect(result.message).toBe('null');
  });

  it('handles undefined without throwing', () => {
    const result = translate(undefined);

    expect(result).toBeInstanceOf(SshError);
    expect(result.code).toBe('Protocol');
    expect(result.message).toBe('undefined');
  });

  it('stringifies primitive causes', () => {
    const result = translate(7);

    expect(result.code).toBe('Protocol');
    expect(result.message).toBe('7');
  });

  it('decodes a valid code from a plain object cause', () => {
    const result = translate({ code: 'Timeout', detail: 'stalled' });

    expect(result).toBeInstanceOf(SshError);
    expect(result.code).toBe('Timeout');
    expect(result.message).toBe('[object Object]');
  });

  it('falls back to Protocol for a plain object without a code', () => {
    const result = translate({ detail: 'stalled' });

    expect(result.code).toBe('Protocol');
    expect(result.message).toBe('[object Object]');
  });
});

describe('guard', () => {
  it('resolves with the callback value on success', async () => {
    await expect(guard(async () => 'ok')).resolves.toBe('ok');
  });

  it('translates a rejected promise into an SshError', async () => {
    const rejection = Object.assign(new Error('connection refused'), { code: 'Network' });

    await expect(guard(() => Promise.reject(rejection))).rejects.toMatchObject({
      name: 'SshError',
      code: 'Network',
      message: 'connection refused',
    });
  });

  it('translates a synchronous throw into an SshError', async () => {
    const thrown = Object.assign(new Error('timed out'), { code: 'Timeout' });

    await expect(
      guard(() => {
        throw thrown;
      })
    ).rejects.toMatchObject({
      name: 'SshError',
      code: 'Timeout',
      message: 'timed out',
    });
  });

  it('preserves an existing SshError thrown by the callback', async () => {
    const existing = new SshError('AuthCancelled', 'cancelled by user');

    await expect(
      guard(() => {
        throw existing;
      })
    ).rejects.toBe(existing);
  });
});

describe('isRetryableError', () => {
  it.each([
    ['Timeout', true],
    ['AuthFailed', false],
  ] as const)('delegates %s to the native retryable-code check', (code, expected) => {
    native.isRetryableCode.mockReturnValue(expected);

    expect(isRetryableError(new SshError(code, 'failure'))).toBe(expected);
    expect(ReactNativeSsh.isRetryableCode).toHaveBeenCalledWith(code);
  });
});
