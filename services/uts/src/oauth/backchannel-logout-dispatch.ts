import { isPublicIp } from '@kilocode/app-shared/utils';
import { readBoundedBody, withTimeoutSignal } from '@kilocode/worker-utils';
import { z } from 'zod';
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

const DNS_OVER_HTTPS_URL = 'https://cloudflare-dns.com/dns-query';
const DNS_OVER_HTTPS_MAX_BODY_BYTES = 32 * 1024;

const DnsAnswerRowSchema = z.object({ type: z.number().int(), data: z.string() });

const DnsOverHttpsResponseSchema = z.object({
  Status: z.number().int(),
  TC: z.boolean().optional(),
  Question: z.array(z.object({ name: z.string(), type: z.number().int() })).length(1),
  Answer: z.array(DnsAnswerRowSchema).max(64).optional(),
});

type DnsRecordType = 1 | 28;

type DnsRecordResolution =
  | { status: 'ok'; addresses: readonly string[] }
  | { status: 'private' }
  | { status: 'unavailable' };

function normalizedDnsName(name: string): string {
  return name.endsWith('.') ? name.slice(0, -1).toLowerCase() : name.toLowerCase();
}

async function resolveDnsRecordType(
  hostname: string,
  type: DnsRecordType,
  fetcher: typeof fetch
): Promise<DnsRecordResolution> {
  const url = new URL(DNS_OVER_HTTPS_URL);
  url.searchParams.set('name', hostname);
  url.searchParams.set('type', type === 1 ? 'A' : 'AAAA');
  try {
    return await withTimeoutSignal(BACKCHANNEL_LOGOUT_TIMEOUT_MS, async signal => {
      let response: Response;
      try {
        response = await fetcher(url.href, {
          method: 'GET',
          headers: { Accept: 'application/dns-json' },
          redirect: 'manual',
          signal,
        });
      } catch {
        return { status: 'unavailable' } as const;
      }
      if (response.status !== 200) {
        void response.body?.cancel().catch(() => undefined);
        return { status: 'unavailable' } as const;
      }
      if (response.body === null) return { status: 'unavailable' } as const;
      const body = await readBoundedBody(response.body, DNS_OVER_HTTPS_MAX_BODY_BYTES, { signal });
      if (!body.ok) return { status: 'unavailable' } as const;
      let parsed: unknown;
      try {
        parsed = JSON.parse(
          new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(body.bytes)
        );
      } catch {
        return { status: 'unavailable' } as const;
      }
      const answer = DnsOverHttpsResponseSchema.safeParse(parsed);
      if (!answer.success) return { status: 'unavailable' } as const;
      const { Status, TC, Question, Answer } = answer.data;
      if (Status !== 0 || TC === true) return { status: 'unavailable' } as const;
      const question = Question[0];
      if (
        question.type !== type ||
        normalizedDnsName(question.name) !== normalizedDnsName(hostname)
      ) {
        return { status: 'unavailable' } as const;
      }
      const addresses = (Answer ?? []).filter(row => row.type === type).map(row => row.data);
      if (addresses.some(address => !isPublicIp(address))) {
        return { status: 'private' } as const;
      }
      return { status: 'ok', addresses } as const;
    });
  } catch {
    return { status: 'unavailable' };
  }
}

async function verifyPublicHostResolution(
  hostname: string,
  fetcher: typeof fetch
): Promise<'public' | 'private' | 'unavailable'> {
  const [ipv4, ipv6] = await Promise.all([
    resolveDnsRecordType(hostname, 1, fetcher),
    resolveDnsRecordType(hostname, 28, fetcher),
  ]);
  if (ipv4.status === 'private' || ipv6.status === 'private') return 'private';
  if (ipv4.status !== 'ok' || ipv6.status !== 'ok') return 'unavailable';
  if (ipv4.addresses.length + ipv6.addresses.length === 0) return 'unavailable';
  return 'public';
}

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
  const logoutUrl = new URL(target.backchannelLogoutUri);
  const fetcher = deps.fetchImpl ?? fetch;
  const resolution = await verifyPublicHostResolution(logoutUrl.hostname, fetcher);
  if (resolution === 'private') {
    return { clientId: target.clientId, status: 'refused', reason: 'names a private host' };
  }
  if (resolution === 'unavailable') {
    return { clientId: target.clientId, status: 'failed', reason: 'network_error' };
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
          jti: claims.jti,
          error: error instanceof Error ? error.name : 'unknown',
        })
      );
    }
  }
  try {
    const response = await withTimeoutSignal(BACKCHANNEL_LOGOUT_TIMEOUT_MS, signal =>
      fetcher(logoutUrl.href, {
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
