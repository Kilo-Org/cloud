import { afterEach, describe, expect, it, vi } from 'vitest';

import { signInWithNativeGoogle } from './google-signin-client';

const platformMock = vi.hoisted(() => ({ OS: 'ios' as 'ios' | 'android' }));
const nativeMock = vi.hoisted(() => ({
  requireOptionalNativeModule: vi.fn(),
}));

vi.mock('react-native', () => ({
  Platform: platformMock,
}));

vi.mock('expo', () => ({
  requireOptionalNativeModule: nativeMock.requireOptionalNativeModule,
}));

describe('signInWithNativeGoogle', () => {
  afterEach(() => {
    vi.clearAllMocks();
    platformMock.OS = 'ios';
  });

  it('returns unavailable when the KiloGoogleSignIn native module is absent', async () => {
    nativeMock.requireOptionalNativeModule.mockReturnValue(null);

    await expect(
      signInWithNativeGoogle({
        webClientId: 'web-id',
        iosClientId: 'ios-id',
        nonce: 'nonce-123',
      })
    ).resolves.toEqual({ kind: 'unavailable' });
    expect(nativeMock.requireOptionalNativeModule).toHaveBeenCalledWith('KiloGoogleSignIn');
  });

  it('passes (iosClientId, webClientId, nonce) on iOS and returns the ID token', async () => {
    const signIn = vi.fn().mockResolvedValue('eyJ.ios.token');
    nativeMock.requireOptionalNativeModule.mockReturnValue({ signIn });
    platformMock.OS = 'ios';

    await expect(
      signInWithNativeGoogle({
        webClientId: 'web-id',
        iosClientId: 'ios-id',
        nonce: 'nonce-ios',
      })
    ).resolves.toEqual({ kind: 'token', idToken: 'eyJ.ios.token' });
    expect(signIn).toHaveBeenCalledExactlyOnceWith('ios-id', 'web-id', 'nonce-ios');
  });

  it('passes (webClientId, nonce) on Android and returns the ID token', async () => {
    const signIn = vi.fn().mockResolvedValue('eyJ.android.token');
    nativeMock.requireOptionalNativeModule.mockReturnValue({ signIn });
    platformMock.OS = 'android';

    await expect(
      signInWithNativeGoogle({
        webClientId: 'web-id',
        iosClientId: undefined,
        nonce: 'nonce-android',
      })
    ).resolves.toEqual({ kind: 'token', idToken: 'eyJ.android.token' });
    expect(signIn).toHaveBeenCalledExactlyOnceWith('web-id', 'nonce-android');
  });

  it('returns unavailable when required client IDs are missing for the platform', async () => {
    const signIn = vi.fn();
    nativeMock.requireOptionalNativeModule.mockReturnValue({ signIn });
    platformMock.OS = 'ios';

    await expect(
      signInWithNativeGoogle({
        webClientId: 'web-id',
        iosClientId: undefined,
        nonce: 'nonce-ios',
      })
    ).resolves.toEqual({ kind: 'unavailable' });
    expect(signIn).not.toHaveBeenCalled();
  });

  it('classifies ERR_GOOGLE_SIGN_IN_CANCELED as canceled', async () => {
    const signIn = vi.fn().mockRejectedValue({ code: 'ERR_GOOGLE_SIGN_IN_CANCELED' });
    nativeMock.requireOptionalNativeModule.mockReturnValue({ signIn });

    await expect(
      signInWithNativeGoogle({
        webClientId: 'web-id',
        iosClientId: 'ios-id',
        nonce: 'nonce-123',
      })
    ).resolves.toEqual({ kind: 'canceled' });
  });

  it('classifies ERR_GOOGLE_SIGN_IN_UNAVAILABLE as unavailable for browser fallback', async () => {
    const signIn = vi.fn().mockRejectedValue({ code: 'ERR_GOOGLE_SIGN_IN_UNAVAILABLE' });
    nativeMock.requireOptionalNativeModule.mockReturnValue({ signIn });
    platformMock.OS = 'android';

    await expect(
      signInWithNativeGoogle({
        webClientId: 'web-id',
        iosClientId: undefined,
        nonce: 'nonce-123',
      })
    ).resolves.toEqual({ kind: 'unavailable' });
  });

  it('classifies blank tokens and unexpected native errors as failed', async () => {
    const signIn = vi.fn().mockResolvedValue('   ');
    nativeMock.requireOptionalNativeModule.mockReturnValue({ signIn });

    await expect(
      signInWithNativeGoogle({
        webClientId: 'web-id',
        iosClientId: 'ios-id',
        nonce: 'nonce-123',
      })
    ).resolves.toEqual({ kind: 'failed' });

    signIn.mockRejectedValueOnce({ code: 'ERR_GOOGLE_SIGN_IN_FAILED' });
    await expect(
      signInWithNativeGoogle({
        webClientId: 'web-id',
        iosClientId: 'ios-id',
        nonce: 'nonce-123',
      })
    ).resolves.toEqual({ kind: 'failed' });
  });
});
