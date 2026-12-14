import { proofMatches, type OrgAuthority } from '../sso-authority/ports';
import { orgAuthorityUnavailable, originalConnectionLive } from '../subjects/selected-sso';

/**
 * How a personal (organization-less) grant statement treats a primary-email domain whose
 * organization requires SSO the grant does not prove. `observe` logs the cohort and allows the
 * statement, so no legacy grant breaks during the observation window; `enforce` refuses. The
 * switch is `UTS_PERSONAL_DOMAIN_SSO_MODE` (src/env.ts), `observe` unless a deployment names
 * `enforce`.
 */
export type PersonalDomainSsoMode = 'observe' | 'enforce';

/**
 * The SSO answers a grant statement resolved before its transaction, for a grant that binds no
 * organization. `sessionSso` is the live authority of the WorkOS connection the grant's stored
 * proof names (null when the proof names none, undefined when no pre-read resolved it);
 * `domainSso` is the live authority of the organization whose policy holds the account's
 * primary-email domain (null when the binding read no account, undefined likewise).
 */
export type PersonalGrantSso = {
  mode: PersonalDomainSsoMode;
  sessionSso: OrgAuthority | null | undefined;
  domainSso: OrgAuthority | null | undefined;
};

/** The personal answers of a statement that resolved none: every check below is skipped. */
export const noPersonalGrantSso: PersonalGrantSso = {
  mode: 'observe',
  sessionSso: undefined,
  domainSso: undefined,
};

export type PersonalGrantFlow =
  | 'authorization_code'
  | 'first_party_refresh'
  | 'third_party_refresh'
  | 'introspection'
  | 'home_widget';

type PersonalProof = { connection: string | null; organization: string | null };

/**
 * Whether a domain answer requires SSO, in the same sense `requiredSsoOrganization`
 * (src/subjects/credential-authority.ts) reports: an `ok` answer whose policy requires it, or a
 * misconfigured one, which only a required policy the authority cannot apply produces.
 */
function domainRequiresSso(domainSso: OrgAuthority): boolean {
  if (domainSso.kind === 'misconfigured') return true;
  return domainSso.kind === 'ok' && domainSso.enforcement === 'required';
}

/**
 * Whether a personal grant may still mint, from its stored SSO proof and the two live answers.
 * A grant carrying a proof keeps its original-connection check whatever the mode: a dead
 * connection refuses, and an unresolved or failed connection read is retryable, never a pass
 * (`originalConnectionLive`). The domain check runs only where the domain requires SSO: a proof
 * naming that domain's live authority passes; a mismatch is logged for the cohort count (flow,
 * mode, and whether any proof was carried — never the address, the account or the domain) and
 * then allowed under `observe` or refused under `enforce`; a failed domain read logs and allows
 * under `observe` and is retryable under `enforce`. Every other domain answer allows.
 */
export function personalGrantSsoAllows(
  personal: PersonalGrantSso,
  proof: PersonalProof,
  meta: { flow: PersonalGrantFlow; clientKind: 'first_party' | 'third_party' }
): boolean {
  // `undefined` keeps `originalConnectionLive`'s own meaning: a caller that resolved no
  // connection authority (it holds no authority port) skips this check. The grant store always
  // resolves one, answering `null` where its binding read found no grant, so a proof the
  // transaction then finds is retryable rather than a silent pass.
  if (!originalConnectionLive(personal.sessionSso, proof)) return false;
  const { domainSso, mode } = personal;
  if (domainSso === undefined || domainSso === null) return true;
  if (domainSso.kind === 'unavailable') {
    if (mode === 'enforce') orgAuthorityUnavailable();
    console.warn(
      JSON.stringify({
        event: 'uts.grant.personal_domain_sso_unavailable',
        flow: meta.flow,
        mode,
        hasProof: proof.connection !== null,
        clientKind: meta.clientKind,
      })
    );
    return true;
  }
  if (!domainRequiresSso(domainSso)) return true;
  if (domainSso.kind === 'ok' && proofMatches(domainSso, proof)) return true;
  console.warn(
    JSON.stringify({
      event: 'uts.grant.personal_domain_sso_mismatch',
      flow: meta.flow,
      mode,
      hasProof: proof.connection !== null,
      clientKind: meta.clientKind,
    })
  );
  return mode === 'observe';
}
