import { withTimeoutSignal } from '@kilocode/worker-utils';
import type { UtsConfig } from '../env';
import type { ClientIdTokenAlg } from '../keys/ed25519';
import { backchannelLogoutUrlProblem } from '../third-party/metadata';
import { type LogoutTokenSignerAccess, logLegacyAlgUsed, logoutTokenClaims } from '../token/mint';

/**
 * OIDC Back-Channel Logout 1.0 (OP side, section 2.5): signs and delivers short-lived Logout
 * Tokens (`typ: logout+jwt`, `events: { "http://schemas.openid.net/event/backchannel-logout": {} }`,
 * no `nonce`) to third-party relying parties that registered a public HTTPS `backchannel_logout_uri`
 * in their Client ID Metadata Document.
 */

export const MAX_BACKCHANNEL_LOGOUT_TARGETS = 16;
export const BACKCHANNEL_LOGOUT_TIMEOUT_MS = 5_000;

export type BackchannelLogoutTarget = {
  clientId: string;
  subject: string;
  sid: string;
  backchannelLogoutUri: string;
  /** The algorithm the client document asks for (`id_token_signed_response_alg`). */
  signedResponseAlg?: ClientIdTokenAlg;
};

export type BackchannelLogoutTokenIssued = {
  environment: UtsConfig['environment'];
  clientId: string;
  subject: string;
  sid: string;
  jti: string;
  alg?: ClientIdTokenAlg;
};

export type BackchannelLogoutDispatchDeps = {
  config: UtsConfig;
  signLogoutToken: LogoutTokenSignerAccess;
  auditIssuance?: (record: BackchannelLogoutTokenIssued) => Promise<void> | void;
  fetchImpl?: typeof fetch;
  nowSeconds?: () => number;
};

export type BackchannelLogoutOutcome =
  | { clientId: string; status: 'sent'; httpStatus: number; tokenJti?: string }
  | { clientId: string; status: 'refused'; reason: string }
  | { clientId: string; status: 'failed'; reason: string; tokenJti?: string };

/**
 * Signs and POSTs one OIDC Back-Channel Logout Token (`application/x-www-form-urlencoded`,
 * `logout_token=<jwt>`) to `target.backchannelLogoutUri`. Re-validates the URI under the CIMD
 * public-HTTPS / anti-SSRF guard before any network call, never follows redirects, and never logs
 * the signed token.
 */
export async function sendBackchannelLogout(
  target: BackchannelLogoutTarget,
  deps: BackchannelLogoutDispatchDeps
): Promise<BackchannelLogoutOutcome> {
  const uriProblem = backchannelLogoutUrlProblem(target.backchannelLogoutUri);
  if (uriProblem !== null) {
    return { clientId: target.clientId, status: 'refused', reason: uriProblem };
  }
  const nowSeconds = deps.nowSeconds?.() ?? Math.floor(Date.now() / 1000);
  const claims = logoutTokenClaims(
    deps.config,
    { clientId: target.clientId, subject: target.subject, sid: target.sid },
    nowSeconds
  );
  if (claims === null) {
    return { clientId: target.clientId, status: 'refused', reason: 'invalid_claims' };
  }
  const alg = target.signedResponseAlg;
  const signed = await deps.signLogoutToken(claims, alg === undefined ? undefined : { alg });
  if (signed.status !== 'signed') {
    return { clientId: target.clientId, status: 'failed', reason: signed.status };
  }
  if (alg === 'ES384') logLegacyAlgUsed('logout_token', target.clientId);
  if (deps.auditIssuance !== undefined) {
    try {
      await deps.auditIssuance({
        environment: deps.config.environment,
        clientId: target.clientId,
        subject: target.subject,
        sid: target.sid,
        jti: claims.jti,
        ...(alg === undefined ? {} : { alg }),
      });
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'uts.op_backchannel_logout.audit_issuance_failed',
          clientId: target.clientId,
          jti: claims.jti,
          error: error instanceof Error ? error.name : 'unknown',
        })
      );
    }
  }
  const fetcher = deps.fetchImpl ?? fetch;
  try {
    const response = await withTimeoutSignal(BACKCHANNEL_LOGOUT_TIMEOUT_MS, signal =>
      fetcher(target.backchannelLogoutUri, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Cache-Control': 'no-store',
        },
        body: new URLSearchParams({ logout_token: signed.token }).toString(),
        redirect: 'manual',
        signal,
      })
    );
    // Cancel body without awaiting outside the fetch timeout so a 2xx cannot turn into network_error.
    void response.body?.cancel().catch(() => undefined);
    if (response.status >= 200 && response.status < 300) {
      return {
        clientId: target.clientId,
        status: 'sent',
        httpStatus: response.status,
        tokenJti: claims.jti,
      };
    }
    return {
      clientId: target.clientId,
      status: 'failed',
      reason: `http_${response.status}`,
      tokenJti: claims.jti,
    };
  } catch {
    return {
      clientId: target.clientId,
      status: 'failed',
      reason: 'network_error',
      tokenJti: claims.jti,
    };
  }
}

/**
 * Best-effort bounded fanout of OIDC Back-Channel Logout notifications for a user's ended session.
 * Deduplicates by `(clientId, sid)` and caps outbound requests to `MAX_BACKCHANNEL_LOGOUT_TARGETS`.
 */
export async function dispatchBackchannelLogouts(
  targets: readonly BackchannelLogoutTarget[],
  deps: BackchannelLogoutDispatchDeps
): Promise<BackchannelLogoutOutcome[]> {
  const unique: BackchannelLogoutTarget[] = [];
  const seen = new Set<string>();
  for (const target of targets) {
    const key = `${target.clientId}\u0000${target.sid}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(target);
    if (unique.length >= MAX_BACKCHANNEL_LOGOUT_TARGETS) break;
  }
  if (unique.length === 0) return [];
  const outcomes = await Promise.all(unique.map(target => sendBackchannelLogout(target, deps)));
  for (const outcome of outcomes) {
    console.info(
      JSON.stringify({
        event: 'uts.op_backchannel_logout',
        outcome: outcome.status,
        ...(outcome.status === 'sent'
          ? { httpStatus: outcome.httpStatus }
          : { reason: outcome.reason }),
      })
    );
  }
  return outcomes;
}
