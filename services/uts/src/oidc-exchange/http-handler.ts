import { UTS_ACCESS_TOKEN_TYPE_URN } from '@kilocode/uts-contracts';
import type { IdentityStore } from '../db/client';
import { oauthError } from '../oauth/errors';
import type { Params } from '../oauth/params';
import type { OAuthDeps } from '../oauth/routes';
import { jsonResponse } from '../responses';
import { orgMembershipOf } from '../sso-authority/ports';
import { exchangeWorkloadOidcToken } from './endpoint';

export type WorkloadOidcStoreAccess = <Result>(
  work: (store: IdentityStore) => Promise<Result>
) => Promise<Result>;

export async function handleWorkloadOidcGrant(
  _request: Request,
  params: Params,
  deps: OAuthDeps,
  withStore: WorkloadOidcStoreAccess
): Promise<Response> {
  const subjectToken = params.one('subject_token');
  const subjectTokenType = params.one('subject_token_type');
  const serviceAccountId = params.one('service_account_id');
  const scope = params.one('scope');
  const expiresInRaw = params.one('expires_in');

  if (subjectToken.status !== 'present' || !subjectToken.value.trim()) {
    return oauthError('invalid_request', 400, 'subject_token is required');
  }
  if (subjectTokenType.status !== 'present') {
    return oauthError('invalid_request', 400, 'subject_token_type is required');
  }
  if (serviceAccountId.status !== 'present') {
    return oauthError('invalid_request', 400, 'service_account_id is required');
  }
  if (scope.status === 'repeated') {
    return oauthError('invalid_request', 400, 'scope must not be repeated');
  }
  if (expiresInRaw.status === 'repeated') {
    return oauthError('invalid_request', 400, 'expires_in must not be repeated');
  }

  let expiresIn: number | undefined;
  if (expiresInRaw.status === 'present' && expiresInRaw.value.trim() !== '') {
    const parsed = Number(expiresInRaw.value);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      return oauthError('invalid_request', 400, 'expires_in must be a positive integer');
    }
    expiresIn = parsed;
  }

  const result = await withStore(store =>
    exchangeWorkloadOidcToken({
      store,
      utsIssuer: deps.config.endpoints.issuer,
      request: {
        subjectToken: subjectToken.value,
        subjectTokenType: subjectTokenType.value,
        serviceAccountId: serviceAccountId.value,
        scope: scope.status === 'present' ? scope.value : undefined,
        expiresIn,
      },
      isServiceAccountActive: async (orgId, botUserId) => {
        const membership = await orgMembershipOf(deps.ports.orgs, botUserId, orgId);
        if (membership.kind === 'unavailable') return 'unavailable';
        return membership.kind === 'ok' ? 'active' : 'inactive';
      },
      signInferenceToken: async claims => {
        const now = Math.floor(Date.now() / 1000);
        const grantId = crypto.randomUUID();
        const signed = await deps.sign(grantId, [
          {
            iss: deps.config.endpoints.issuer,
            env: deps.config.environment,
            sub: claims.sub,
            aud: claims.aud,
            org: claims.org,
            scope: claims.scope,
            iat: now,
            exp: now + claims.expiresInSeconds,
            jti: crypto.randomUUID(),
            client_id: 'workload-oidc',
            amr: ['oidc'],
          },
        ]);
        if (signed.status !== 'signed' || !signed.tokens[0]) {
          throw new Error('Failed to sign workload OIDC inference token');
        }
        return signed.tokens[0];
      },
    })
  );

  if (!result.ok) {
    return oauthError(
      result.error,
      result.status,
      result.description,
      result.status === 503 ? { 'Retry-After': '2' } : undefined
    );
  }

  return jsonResponse(
    {
      access_token: result.accessToken,
      issued_token_type: UTS_ACCESS_TOKEN_TYPE_URN,
      token_type: 'Bearer',
      expires_in: result.expiresIn,
      scope: result.scope,
    },
    200
  );
}
