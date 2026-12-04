import { verifyServiceToken, webStsDeployment } from '@/lib/internal-api-auth';
import type { AuthProviderId } from '@kilocode/db/schema-types';
import {
  kilocode_users as users, passkey_credentials as passkeys, user_auth_provider as methods,
  organization_memberships,
  uts_mailbox_proof_corrections, uts_web_authority_intents, uts_web_authority_outbox,
} from '@kilocode/db/schema';
import {
  UTS_SIGN_IN_RESOLVE_SCOPE, UtsSignInResolveRequestSchema,
  type UtsSignInResolveRequest, type UtsSignInResolveResponse,
} from '@kilocode/uts-contracts';
import { CLAUDE_OIDC_ISSUER } from '@kilocode/web-shared/lib/auth/claude/config';
import { OPENAI_ISSUER } from '@kilocode/web-shared/lib/auth/openai/config';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { getDeliveredEmailAddress, getLowerDomainFromEmail, normalizeEmail } from '@kilocode/web-shared/lib/email-address';
import { resolveSsoAuthorityForDomain } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { getWebCopyRpId, webAccountCopyEnabled } from '@kilocode/web-shared/lib/uts-bff/account-import-config';
import { webCopySubject } from '@kilocode/web-shared/lib/uts-bff/account-import-marker';
import { webMirrorAccountOperator } from '@kilocode/web-shared/lib/uts-bff/account-operator';
import { loadWebAccountMirror } from '@kilocode/web-shared/lib/uts-bff/account-snapshot';
import {
  advanceUserAuthorityVersion, credentialRemovalAuthorityEvent, enqueueUserAuthority,
  readUserAuthorityVersion, withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { and, eq, ne, or, sql } from 'drizzle-orm';

const headers = { 'Cache-Control': 'no-store' };
const grants = [{ scope: UTS_SIGN_IN_RESOLVE_SCOPE, workload: 'uts', caller: 'uts' }];
const missing = { outcome: 'missing' } as const;
const refused = { outcome: 'refused' } as const;
const retry = { outcome: 'retry' } as const;
const emailInUse = { outcome: 'email_in_use' } as const;

function primaryMailboxIndex(email: string) {
  return or(eq(sql`lower(${users.google_user_email})`, email), eq(users.normalized_email, normalizeEmail(email)));
}

function exactKey(input: Exclude<UtsSignInResolveRequest, { provider: 'email' | 'passkey' }>) {
  const provider: AuthProviderId = input.provider === 'anthropic' ? 'claude' : input.provider;
  const subject = provider === 'claude' ? `${CLAUDE_OIDC_ISSUER}#${input.subject}` :
    provider === 'openai' ? `${OPENAI_ISSUER}#${input.subject}` : input.subject;
  return and(eq(methods.provider, provider), eq(methods.provider_account_id, subject));
}

async function collisionOutcome(email: string) {
  const existing = await db.query.kilocode_users.findFirst({
    where: primaryMailboxIndex(getDeliveredEmailAddress(email)), columns: { id: true },
  });
  return existing ? emailInUse : missing;
}

async function pendingAuthority(tx: DrizzleTransaction, subject: string) {
  const intent = await tx.query.uts_web_authority_intents.findFirst({
    where: eq(uts_web_authority_intents.subject, subject), columns: { intent_id: true },
  });
  if (intent) return true;
  const effects = uts_web_authority_outbox;
  const pending = await tx.query.uts_web_authority_outbox.findFirst({
    where: and(eq(effects.stream, 'user'), eq(effects.subject, subject), ne(effects.kind, 'membership')),
    columns: { operation_id: true },
  });
  return pending !== undefined;
}

class MailboxImportRollback extends Error {
  constructor(readonly result: typeof refused | typeof retry) {
    super(result.outcome);
  }
}

async function enrollMailbox(email: string): Promise<UtsSignInResolveResponse> {
  const operator = webMirrorAccountOperator();
  if (!operator) return retry;
  let attempted: { subject: string; version: number } | undefined;
  try {
    return await withWebAuthorityWriter(async tx => {
      const candidates = await tx.select({ id: users.id, email: users.google_user_email })
        .from(users).where(primaryMailboxIndex(email)).orderBy(users.id).limit(2).for('update');
      if (candidates.length === 0) return missing;
      if (candidates.length !== 1 || getDeliveredEmailAddress(candidates[0].email) !== email) return refused;
      const subject = candidates[0].id;
      const user = await tx.query.kilocode_users.findFirst({
        where: and(eq(users.id, subject), webCopySubject(users.id, users.is_bot)),
        columns: { blocked_at: true, blocked_reason: true, account_deletion_requested_at: true },
      });
      if (!user || isBlockedAccount(user) || user.account_deletion_requested_at) return refused;
      const version = await readUserAuthorityVersion(tx, subject);
      if (version?.deleted || version?.mailboxUnconfirmed) return refused;
      if (await pendingAuthority(tx, subject)) return retry;
      const correction = await tx.query.uts_mailbox_proof_corrections.findFirst({
        where: eq(uts_mailbox_proof_corrections.user_id, subject), columns: { id: true },
      });
      const domain = getLowerDomainFromEmail(email);
      if (correction || !domain || (await resolveSsoAuthorityForDomain(domain, tx)).status !== 'not_required')
        return refused;
      const inserted = await tx.insert(methods).values({
        provider: 'email', provider_account_id: email, kilo_user_id: subject, email, avatar_url: '',
      }).onConflictDoNothing().returning({ owner: methods.kilo_user_id });
      if (inserted.length === 0) {
        const existing = await tx.query.user_auth_provider.findFirst({
          where: and(eq(methods.provider, 'email'), eq(methods.provider_account_id, email)),
          columns: { kilo_user_id: true, email: true },
        });
        if (existing?.kilo_user_id !== subject || getDeliveredEmailAddress(existing.email) !== email)
          return refused;
      } else {
        await advanceUserAuthorityVersion(tx, subject);
      }
      const source = await loadWebAccountMirror(subject, undefined, tx);
      if (source.outcome !== 'snapshot' || source.snapshot.status !== 'active' ||
        !source.snapshot.verified_identities.some(row => row.provider === 'email' && row.provider_subject === email))
        throw new MailboxImportRollback(source.outcome === 'temporarily_unavailable' ? retry : refused);
      if (inserted.length !== 0) attempted = { subject, version: source.snapshot.source_version };
      const { result } = await operator.deliverAccountImport(source.snapshot);
      if (result.outcome === 'imported' || result.outcome === 'already_imported')
        return { outcome: 'ready', accountId: subject };
      if (result.outcome === 'unavailable') throw new MailboxImportRollback(retry);
      attempted = undefined;
      throw new MailboxImportRollback(result.outcome === 'retry_later' ||
        (result.outcome === 'refused' && result.error === 'stale') ? retry : refused);
    });
  } catch (error) {
    if (attempted) {
      const { subject, version } = attempted;
      await withWebAuthorityWriter(async tx => {
        await tx.select({ id: users.id }).from(users).where(eq(users.id, subject)).for('update');
        const [live] = await tx.select({ id: methods.kilo_user_id }).from(methods).where(and(
          eq(methods.kilo_user_id, subject), eq(methods.provider, 'email'), eq(methods.provider_account_id, email)
        ));
        await advanceUserAuthorityVersion(tx, subject, { newerThan: version });
        if (!live) {
          await enqueueUserAuthority(tx, subject, credentialRemovalAuthorityEvent(
            { kind: 'identity', provider: 'email', provider_subject: email }, 'system:mailbox-copy'
          ));
        }
      });
    }
    if (error instanceof MailboxImportRollback) return error.result;
    throw error;
  }
}

async function resolve(input: UtsSignInResolveRequest): Promise<UtsSignInResolveResponse> {
  if (input.provider === 'email') return enrollMailbox(getDeliveredEmailAddress(input.subject));
  let id: string | undefined;
  if (input.provider === 'passkey') {
    if (input.rpId !== getWebCopyRpId()) return refused;
    const key = await db.query.passkey_credentials.findFirst({
      where: eq(passkeys.credential_id, input.subject), columns: { kilo_user_id: true },
    });
    id = key?.kilo_user_id;
  } else {
    // Provider e-mail is only a collision hint when the exact key is absent. It never names an owner.
    const method = await db.query.user_auth_provider.findFirst({
      where: exactKey(input), columns: { kilo_user_id: true },
    });
    if ((!method || input.provider === 'linkedin') && input.provider !== 'workos' && input.emailHint) {
      if (method || (await collisionOutcome(input.emailHint)).outcome === 'email_in_use') return emailInUse;
    }
    if (input.provider === 'linkedin' && method) return refused;
    id = method?.kilo_user_id;
  }
  if (id === undefined) return missing;
  const subject = id;
  const source = await loadWebAccountMirror(subject);
  if (source.outcome === 'temporarily_unavailable') return retry;
  if (source.outcome !== 'snapshot' || source.snapshot.status !== 'active') return refused;
  const snapshot = source.snapshot;
  if (input.provider === 'passkey') {
    const key = snapshot.passkeys.find(row => row.credential_id === input.subject);
    if (!key || input.rpId !== snapshot.rp_id || snapshot.sso_authority !== null) return refused;
    if (input.phase === 'verify') return {
      outcome: 'credential', accountId: subject, publicKey: key.public_key,
      userHandle: key.user_handle, signCount: key.sign_count,
    };
  } else {
    const exact = snapshot.verified_identities.some(row => row.provider === input.provider &&
      row.provider_subject === input.subject);
    if (!exact) return refused;
    const sso = snapshot.sso_authority;
    if (input.provider === 'workos') {
      if (sso === null || sso.workos_connection_id !== input.connection ||
        sso.workos_organization_id !== input.organization || getLowerDomainFromEmail(snapshot.primary_email) !== input.domain) return refused;
    } else if (sso !== null) return refused;
  }
  const ready = () => db.transaction(async tx => {
    const user = await tx.query.kilocode_users.findFirst({
      where: and(eq(users.id, subject), webCopySubject(users.id, users.is_bot)),
      columns: { blocked_at: true, blocked_reason: true, updated_at: true, account_deletion_requested_at: true },
    });
    if (!user || isBlockedAccount(user) || user.account_deletion_requested_at) return false;
    const version = await readUserAuthorityVersion(tx, subject);
    if (version?.deleted || version?.mailboxUnconfirmed ||
      (version?.version ?? Date.parse(user.updated_at)) !== snapshot.source_version ||
      await pendingAuthority(tx, subject)) return false;
    const domain = getLowerDomainFromEmail(snapshot.primary_email);
    if (domain === null) return false;
    const policy = await resolveSsoAuthorityForDomain(domain, tx);
    if (snapshot.sso_authority === null) return policy.status === 'not_required';
    const sso = snapshot.sso_authority;
    if (policy.status !== 'required' || policy.sourceOrganizationId !== sso.app_organization_id) return false;
    const members = organization_memberships;
    const membership = await tx.query.organization_memberships.findFirst({
      where: and(eq(members.organization_id, sso.app_organization_id), eq(members.kilo_user_id, subject)),
      columns: { role: true },
    });
    return membership?.role === sso.role;
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  if (!(await ready())) return retry;
  const operator = webMirrorAccountOperator();
  if (!operator) return retry;
  const { result } = await operator.deliverAccountImport(snapshot);
  if (result.outcome === 'unavailable' || result.outcome === 'retry_later' ||
    (result.outcome === 'refused' && result.error === 'stale')) return retry;
  if (result.outcome !== 'imported' && result.outcome !== 'already_imported') return refused;
  return (await ready()) ? { outcome: 'ready', accountId: subject } : retry;
}

export async function POST(request: Request): Promise<Response> {
  const deployment = await webStsDeployment();
  if (!deployment) return Response.json(retry, { status: 503, headers });
  const auth = await verifyServiceToken(request, deployment, grants,
    `${deployment.origin}/.well-known/oauth-protected-resource/api/internal`);
  if (!auth.ok) return auth.response;
  const parsed = UtsSignInResolveRequestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_request' }, { status: 400, headers });
  if (!webAccountCopyEnabled()) return new Response(null, { status: 404, headers });
  try {
    return Response.json(await resolve(parsed.data), { headers });
  } catch {
    return Response.json(retry, { status: 503, headers });
  }
}
