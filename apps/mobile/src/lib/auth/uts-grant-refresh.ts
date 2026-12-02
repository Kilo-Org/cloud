import { UTS_GRANT_TYPES } from '@kilocode/uts-contracts';

import { MobileUtsError } from './uts-error';
import { readScopedTokens, requestUtsTokens, tokenSelection } from './uts-protocol';
import { type MobileUtsSession } from './uts-session';

export async function refresh(key: string, refreshToken: string, scope: string) {
  const params = tokenSelection([scope]);
  params.set('grant_type', UTS_GRANT_TYPES.refreshToken);
  params.set('refresh_token', refreshToken);
  const response = await requestUtsTokens(key, params);
  if (response.refresh_token !== undefined) {
    throw new MobileUtsError('invalid_response');
  }
  return readScopedTokens(response, [scope]);
}

export async function refreshOwnerAccess(session: MobileUtsSession, scope: string) {
  const { subject, tokens } = await refresh(session.key, session.refreshToken, scope);
  const token = tokens.get(scope);
  if (
    !token ||
    subject.grantId !== session.subject.grantId ||
    subject.userId !== session.subject.userId
  ) {
    throw new MobileUtsError('invalid_response');
  }
  return token;
}

export function isScopeRefusal(error: unknown): error is MobileUtsError {
  return (
    error instanceof MobileUtsError &&
    (error.code === 'invalid_grant' || error.code === 'invalid_scope')
  );
}
