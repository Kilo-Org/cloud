import 'server-only';
import type { Account } from 'next-auth';
import type { AuthProviderId } from '@kilocode/db/schema-types';
import { and, eq, sql } from 'drizzle-orm';
import { user_auth_provider } from '@kilocode/db/schema';
import {
  ANACONDA_CLIENT_ID,
  APPLE_CLIENT_ID,
  APPLE_TEAM_ID,
  DISCORD_OAUTH_CLIENT_ID,
  GITHUB_CLIENT_ID,
  GITLAB_CLIENT_ID,
  GOOGLE_CLIENT_ID,
  LINKEDIN_CLIENT_ID,
  OPENAI_CLIENT_ID,
  WORKOS_CLIENT_ID,
} from '@kilocode/web-shared/lib/config.server';
import { OPENAI_ISSUER } from '@kilocode/web-shared/lib/auth/openai/config';
import {
  CLAUDE_OIDC_ISSUER,
  CLAUDE_SIGN_IN_CLIENT_ID,
} from '@kilocode/web-shared/lib/auth/claude/config';
import { hosted_domain_specials } from '@kilocode/web-shared/lib/auth/constants';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getDeliveredEmailAddress } from '@kilocode/web-shared/lib/email-address';
import { enqueueUtsAccountImport } from '@kilocode/web-shared/lib/uts-bff/account-import-outbox';
import { utsBrowserSessionServingEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  utsAuthMethodProofSchema,
  type UtsAuthMethodObservation,
} from '@kilocode/web-shared/lib/uts-bff/auth-method-proof';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { z } from 'zod';

type Method = { provider: AuthProviderId; provider_account_id: string };

const registrations = {
  google: { issuer: 'https://accounts.google.com', clientId: GOOGLE_CLIENT_ID },
  github: { issuer: 'https://github.com/login/oauth', clientId: GITHUB_CLIENT_ID },
  gitlab: { issuer: 'https://gitlab.com', clientId: GITLAB_CLIENT_ID },
  discord: { issuer: 'https://discord.com', clientId: DISCORD_OAUTH_CLIENT_ID },
  apple: { issuer: 'https://appleid.apple.com', clientId: APPLE_CLIENT_ID },
  openai: { issuer: OPENAI_ISSUER, clientId: OPENAI_CLIENT_ID },
  claude: { issuer: CLAUDE_OIDC_ISSUER, clientId: CLAUDE_SIGN_IN_CLIENT_ID },
  anaconda: { issuer: 'https://auth.anaconda.com/api/auth', clientId: ANACONDA_CLIENT_ID },
  linkedin: { issuer: 'https://www.linkedin.com/oauth', clientId: LINKEDIN_CLIENT_ID },
  workos: { issuer: 'https://api.workos.com', clientId: WORKOS_CLIENT_ID },
} satisfies Partial<Record<AuthProviderId, { issuer: string; clientId: string | undefined }>>;

const githubPrimarySchema = z.array(
  z.object({ email: z.email().max(320), primary: z.boolean(), verified: z.boolean() })
);

const authenticatedClaimSchema = z.object({
  id: z.unknown().optional(),
  sub: z.unknown().optional(),
  iss: z.unknown().optional(),
  email: z.unknown().optional(),
  email_verified: z.unknown().optional(),
  verified: z.unknown().optional(),
  hd: z.unknown().optional(),
  connection_id: z.unknown().optional(),
  organization_id: z.unknown().optional(),
});

export function verifiedGitHubPrimary(payload: unknown): string | null {
  const result = githubPrimarySchema.safeParse(payload);
  if (!result.success) return null;
  let email: string | null = null;
  let seenPrimary = false;
  for (const entry of result.data) {
    if (!entry.primary) continue;
    if (seenPrimary) return null;
    seenPrimary = true;
    if (entry.verified) email = getDeliveredEmailAddress(entry.email);
  }
  return email;
}

function readProofEnabled(): boolean {
  return (
    process.env.UTS_ACCOUNT_IMPORT_RECORD_PROOF === 'on' &&
    utsBrowserSessionServingEnvironment() !== null
  );
}

export async function observeUtsAuthMethod(
  method: Method,
  account: Account,
  profile: unknown,
  githubEmails: () => Promise<unknown>
): Promise<UtsAuthMethodObservation | undefined> {
  const provider = method.provider;
  if (
    !readProofEnabled() ||
    provider === 'passkey' ||
    provider === 'email' ||
    provider === 'fake-login'
  )
    return undefined;

  const observedAt = new Date().toISOString();
  const registration = registrations[provider];
  const claims = authenticatedClaimSchema.safeParse(profile).data;
  if (account.provider !== provider || !registration.clientId || !claims) return { observedAt };
  if (
    (provider === 'google' ||
      provider === 'apple' ||
      provider === 'openai' ||
      provider === 'claude' ||
      provider === 'anaconda') &&
    claims.iss !== registration.issuer
  ) {
    return { observedAt };
  }

  // NextAuth passes the authenticated raw profile separately from the mapped user. Keep the
  // original identifier, and require it to agree with the legacy mapping before using it.
  let subject: unknown;
  if (provider === 'github' || provider === 'gitlab') {
    const id = claims.id;
    if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) subject = String(id);
  } else if (provider === 'discord' || provider === 'workos') {
    subject = claims.id;
  } else {
    subject = claims.sub;
  }
  if (typeof subject !== 'string' || subject !== account.providerAccountId) return { observedAt };
  const expectedAccountId =
    provider === 'openai' || provider === 'claude' ? `${registration.issuer}#${subject}` : subject;
  if (expectedAccountId !== method.provider_account_id) return { observedAt };

  let verifiedEmail: string | null = null;
  if (provider === 'github') {
    verifiedEmail = verifiedGitHubPrimary(await githubEmails());
  } else if (
    // GitLab Web uses the REST profile, not the OIDC token which asserts email_verified.
    provider !== 'gitlab' &&
    provider !== 'workos' &&
    (provider === 'discord'
      ? claims.verified === true
      : claims.email_verified === true ||
        (provider === 'apple' && claims.email_verified === 'true'))
  ) {
    const email = z.email().max(320).safeParse(claims.email);
    if (email.success) verifiedEmail = getDeliveredEmailAddress(email.data);
  }

  const hd = claims.hd;
  const googleHostedDomain =
    typeof hd === 'string' && hd !== hosted_domain_specials.non_workspace_google_account
      ? (z.hostname().safeParse(hd).data ?? null)
      : null;
  const result = utsAuthMethodProofSchema.safeParse({
    provider,
    providerAccountId: method.provider_account_id,
    subject,
    ...registration,
    verifiedEmail,
    ...(provider === 'google' ? { googleHostedDomain } : {}),
    ...(provider === 'apple' ? { appleTeamId: APPLE_TEAM_ID } : {}),
    ...(provider === 'workos'
      ? { workosConnectionId: claims.connection_id, workosOrganizationId: claims.organization_id }
      : {}),
    observedAt,
  });
  return result.success ? result.data : { observedAt };
}

// Run only after legacy auth accepted the operation. Do not turn a proof/queue failure into an
// auth failure, or enqueue over the network from a callback. A later success can try again.
export async function recordAcceptedUtsAccountImport(
  userId: string,
  method: Method,
  observation?: UtsAuthMethodObservation | (() => Promise<UtsAuthMethodObservation | undefined>)
): Promise<void> {
  if (method.provider === 'fake-login') return;
  const record = observation !== undefined && readProofEnabled();
  const enqueue =
    process.env.UTS_ACCOUNT_IMPORT_LAZY === 'on' && utsBrowserSessionServingEnvironment() !== null;
  if (!record && !enqueue) return;

  const acceptedAt = new Date().toISOString();
  try {
    const observed = record
      ? typeof observation === 'function'
        ? await observation()
        : observation
      : undefined;
    if (observed !== undefined) {
      const asserted = utsAuthMethodProofSchema.safeParse(observed).data;
      const proof =
        asserted?.provider === method.provider &&
        asserted.providerAccountId === method.provider_account_id
          ? asserted
          : { observedAt: observed.observedAt };
      // Bind the observed address to the stored method's address without rewriting legacy email.
      const json = JSON.stringify(proof);
      const proofForMethod =
        'verifiedEmail' in proof && proof.verifiedEmail !== null
          ? sql`CASE WHEN lower(btrim(${user_auth_provider.email})) = ${proof.verifiedEmail}
                     THEN ${json}::jsonb
                     ELSE jsonb_set(${json}::jsonb, '{verifiedEmail}', 'null'::jsonb) END`
          : sql`${json}::jsonb`;
      await db
        .update(user_auth_provider)
        .set({ uts_import_proof: proofForMethod })
        .where(
          and(
            eq(user_auth_provider.kilo_user_id, userId),
            eq(user_auth_provider.provider, method.provider),
            eq(user_auth_provider.provider_account_id, method.provider_account_id),
            sql`date_trunc('milliseconds', ${user_auth_provider.created_at}) <= ${acceptedAt}::timestamptz`,
            sql`(${user_auth_provider.uts_import_proof}->>'observedAt' IS NULL OR
              ${user_auth_provider.uts_import_proof}->>'observedAt' <= ${proof.observedAt})`
          )
        );
    }
    if (enqueue) await enqueueUtsAccountImport(userId);
  } catch {
    warnExceptInTest('Could not record an accepted Web sign-in for account import');
  }
}
