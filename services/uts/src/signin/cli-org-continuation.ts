import { Buffer } from 'node:buffer';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { isRandomCredential } from '../token/credentials';

const BinderFields = z.tuple([z.string().refine(isRandomCredential), z.uuid(), z.uuid(), z.uuid()]);

export type CliOrgSsoBinding = { sessionId: string; orgId: string; activation: string };

export function readCliOrgSsoBinder(value: string): CliOrgSsoBinding | null {
  const parsed = BinderFields.safeParse(value.split('.'));
  if (!parsed.success) return null;
  const [, sessionId, orgId, activation] = parsed.data;
  return { sessionId, orgId, activation };
}

export const CLI_ORG_SSO_CONTINUATION = 'uts_org_sso';
const MAX_AGE_SECONDS = 600;
type ContinuationOutcome = 'verified' | 'refused' | 'denied' | 'unavailable';

function continuationMac(
  sessionToken: string,
  path: string,
  expires: number,
  outcome: ContinuationOutcome
) {
  return createHmac('sha256', sessionToken)
    .update(JSON.stringify(['kilo-uts-cli-org-sso', path, expires, outcome]))
    .digest('base64url');
}

export function cliOrgSsoReturnTo(
  returnTo: string,
  sessionToken: string,
  outcome: ContinuationOutcome
): string {
  const url = new URL(returnTo, 'https://issuer.invalid');
  const query = url.searchParams;
  const path = `${url.pathname}?${query.toString()}`;
  const expires = Math.floor(Date.now() / 1000) + MAX_AGE_SECONDS;
  return `${path}&${CLI_ORG_SSO_CONTINUATION}=${outcome}.${expires}.${continuationMac(sessionToken, path, expires, outcome)}`;
}

export function cliOrgSsoContinuation(url: URL, sessionToken: string): ContinuationOutcome | null {
  const query = new URLSearchParams(url.search);
  const markers = query.getAll(CLI_ORG_SSO_CONTINUATION);
  if (markers.length !== 1) return null;
  const [outcome, expiration, mac, extra] = markers[0].split('.');
  if (
    extra !== undefined ||
    !/^[0-9]{1,12}$/.test(expiration) ||
    !isRandomCredential(mac) ||
    (outcome !== 'verified' &&
      outcome !== 'refused' &&
      outcome !== 'denied' &&
      outcome !== 'unavailable')
  )
    return null;
  const expires = Number(expiration);
  const now = Math.floor(Date.now() / 1000);
  if (expires <= now || expires > now + MAX_AGE_SECONDS) return null;
  query.delete(CLI_ORG_SSO_CONTINUATION);
  const path = `${url.pathname}?${query.toString()}`;
  return timingSafeEqual(
    Buffer.from(mac),
    Buffer.from(continuationMac(sessionToken, path, expires, outcome))
  )
    ? outcome
    : null;
}
