import { requireOptionalNativeModule } from 'expo';
import { Platform } from 'react-native';
import { z } from 'zod';

import { GOOGLE_SIGN_IN_ERROR_CODES } from '../../../modules/kilo-google-signin/src/google-signin-error-codes';

type KiloGoogleSignInNativeModule = {
  signIn(...args: string[]): Promise<string>;
};

export type NativeGoogleSignInResult =
  | { kind: 'token'; idToken: string }
  | { kind: 'canceled' }
  | { kind: 'unavailable' }
  | { kind: 'failed' };

const nativeErrorSchema = z.looseObject({ code: z.string() });
const nonEmptyTokenSchema = z.string().trim().min(1);

function nativeErrorCode(error: unknown): string | undefined {
  const parsed = nativeErrorSchema.safeParse(error);
  return parsed.success ? parsed.data.code : undefined;
}

/**
 * Runs the first-party native `KiloGoogleSignIn` Expo module with an explicit
 * OpenID Connect `nonce`.
 *
 * - iOS calls `GIDSignIn.signIn(withPresenting:hint:additionalScopes:nonce:)`.
 * - Android calls Jetpack Credential Manager `GetSignInWithGoogleOption` with `setNonce`.
 * - Missing native module (web, Vitest, older OTA binary) or unavailable Credential Manager
 *   provider (GrapheneOS / de-Googled Android) returns `{ kind: 'unavailable' }` so the
 *   caller can fall back seamlessly to the UTS browser flow.
 */
export async function signInWithNativeGoogle(input: {
  webClientId: string | undefined;
  iosClientId: string | undefined;
  nonce: string;
}): Promise<NativeGoogleSignInResult> {
  const native = requireOptionalNativeModule<KiloGoogleSignInNativeModule>('KiloGoogleSignIn');
  if (!native) {
    return { kind: 'unavailable' };
  }

  const webClientId = input.webClientId?.trim() ?? '';
  const iosClientId = input.iosClientId?.trim() ?? '';
  const nonce = input.nonce.trim();

  if (!webClientId || !nonce || (Platform.OS === 'ios' && !iosClientId)) {
    return { kind: 'unavailable' };
  }

  try {
    const rawToken =
      Platform.OS === 'ios'
        ? await native.signIn(iosClientId, webClientId, nonce)
        : await native.signIn(webClientId, nonce);
    const parsedToken = nonEmptyTokenSchema.safeParse(rawToken);
    if (!parsedToken.success) {
      return { kind: 'failed' };
    }
    return { kind: 'token', idToken: parsedToken.data };
  } catch (error) {
    const code = nativeErrorCode(error);
    if (code === GOOGLE_SIGN_IN_ERROR_CODES.canceled) {
      return { kind: 'canceled' };
    }
    if (code === GOOGLE_SIGN_IN_ERROR_CODES.unavailable) {
      return { kind: 'unavailable' };
    }
    return { kind: 'failed' };
  }
}
