import { type TokenResponse, UTS_GRANT_TYPES } from '@kilocode/uts-contracts';
import { Platform } from 'react-native';

import { addUtsAttestation } from './uts-attestation';
import { MOBILE_UTS_REDIRECT } from './uts-config';
import { MobileUtsError } from './uts-error';
import {
  readScopedTokens,
  refreshGrantSchema,
  requestUtsTokens,
  revokeMobileGrant,
  tokenSelection,
} from './uts-protocol';
import { type MobileUtsSession } from './uts-session';

/**
 * How UTS admitted the authorization code being exchanged:
 * - `attested`: native sign-in and supported-iOS browser sign-in, proven with device attestation.
 * - `browser_verified`: interactive browser sign-in verified by Turnstile on UTS `/authorize`
 *   consent (Android and unsupported iOS), exchanged without a device attestation proof.
 */
export type MobileCodeExchangeMode = { kind: 'attested' } | { kind: 'browser_verified' };

/**
 * Exchanges one authorization code for the grant's startup tokens: PKCE, DPoP, and (for
 * `attested` mode) the device attestation the form carries, with one re-attestation when the
 * issuer names the stored App Attest key unusable. The caller owns the initial scope list and its
 * cancellation check, so browser and native sign-in keep their own; a cancelled exchange returns
 * null, and a response that fails its checks revokes the grant it never became.
 */
export async function exchangeMobileCode(input: {
  key: string;
  verifier: string;
  code: string;
  initialScopes: readonly string[];
  mode: MobileCodeExchangeMode;
  isSignInActive: () => boolean;
}): Promise<MobileUtsSession | null> {
  const { key, verifier, code, initialScopes, mode, isSignInActive } = input;
  const form = tokenSelection(initialScopes);
  form.set('grant_type', UTS_GRANT_TYPES.authorizationCode);
  form.set('redirect_uri', MOBILE_UTS_REDIRECT);
  form.set('code', code);
  form.set('code_verifier', verifier);
  form.set('device_platform', Platform.OS);
  const attestation = mode.kind === 'attested' ? await addUtsAttestation(form, code) : undefined;
  if (!isSignInActive()) {
    return null;
  }
  let response: TokenResponse | undefined = undefined;
  try {
    response = await requestUtsTokens(key, form);
  } catch (error) {
    // The caller already ended the sign-in: the refusal it was going to report no longer matters.
    if (!isSignInActive()) {
      return null;
    }
    if (
      mode.kind !== 'attested' ||
      !(error instanceof MobileUtsError) ||
      error.code !== 'attestation_required' ||
      attestation !== 'assertion'
    ) {
      throw error;
    }
    await addUtsAttestation(form, code, true);
    if (!isSignInActive()) {
      return null;
    }
    response = await requestUtsTokens(key, form);
  }
  const parsedRefreshToken = refreshGrantSchema.safeParse(response.refresh_token);
  if (!parsedRefreshToken.success) {
    throw new MobileUtsError('invalid_response');
  }
  const refreshToken = parsedRefreshToken.data;
  try {
    const { subject, tokens } = readScopedTokens(response, initialScopes);
    return { key, refreshToken, subject, tokens };
  } catch (error) {
    await revokeMobileGrant(refreshToken).catch(() => undefined);
    throw error;
  }
}
