import type { GuidedObservation } from '@kilocode/uts-contracts';
import type { SignInConfig } from './providers/config';

export function guidedRegistrationCurrent(
  settings: SignInConfig,
  observation: Pick<GuidedObservation, 'provider' | 'registration' | 'issuer'>
): boolean {
  if (observation.provider === 'workos') {
    const sso = settings.sso;
    return (
      sso.status === 'on' &&
      sso.clientId === observation.registration &&
      new URL(sso.endpoints.token).origin === observation.issuer
    );
  }
  const oauth = settings.providers[observation.provider];
  return (
    oauth.status === 'on' &&
    oauth.spec.protocol === 'oidc' &&
    oauth.credentials.clientId === observation.registration &&
    oauth.spec.endpoints.issuers.includes(observation.issuer)
  );
}
