import 'server-only';
import { and, eq } from 'drizzle-orm';
import { user_auth_provider } from '@kilocode/db/schema';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { CLAUDE_OIDC_ISSUER } from '@kilocode/web-shared/lib/auth/claude/config';
import { OPENAI_ISSUER } from '@kilocode/web-shared/lib/auth/openai/config';
import type { UtsGuidedProvider } from '@kilocode/uts-contracts';
import { utsAuthMethodProofSchema } from './auth-method-proof';

export type GuidedProviderSubject = {
  provider: UtsGuidedProvider;
  subject: string;
  issuer: string;
  registration: string;
  workosConnectionId?: string;
  workosOrganizationId?: string;
};

export async function guidedSubjectOwnedElsewhere(
  tx: DrizzleTransaction,
  userId: string,
  replacement: GuidedProviderSubject
): Promise<boolean> {
  const { provider, subject, issuer, registration } = replacement;
  const legacyProvider = provider === 'anthropic' ? 'claude' : provider;
  const expectedIssuer = provider === 'anthropic' ? CLAUDE_OIDC_ISSUER : OPENAI_ISSUER;
  const prefixed = provider === 'anthropic' || provider === 'openai';
  if (prefixed && issuer !== expectedIssuer) return false;
  const legacySubject = prefixed ? `${expectedIssuer}#${subject}` : subject;
  const holder = await tx.query.user_auth_provider.findFirst({
    where: and(
      eq(user_auth_provider.provider, legacyProvider),
      eq(user_auth_provider.provider_account_id, legacySubject)
    ),
    columns: { kilo_user_id: true, uts_import_proof: true },
  });
  if (!holder || holder.kilo_user_id === userId) return false;

  if (provider === 'gitlab') return issuer === 'https://gitlab.com';
  if (provider === 'anthropic') return registration === process.env.CLAUDE_SIGN_IN_CLIENT_ID;
  if (provider === 'openai') return registration === process.env.OPENAI_CLIENT_ID;
  if (
    provider === 'apple' &&
    issuer === 'https://appleid.apple.com' &&
    registration === process.env.APPLE_CLIENT_ID &&
    process.env.APPLE_TEAM_ID &&
    process.env.APPLE_TEAM_ID === process.env.UTS_ACCOUNT_IMPORT_APPLE_TEAM_ID
  )
    return true;
  if (
    provider === 'anaconda' &&
    issuer === 'https://auth.anaconda.com/api/auth' &&
    registration === process.env.ANACONDA_CLIENT_ID
  )
    return true;
  if (
    provider === 'linkedin' &&
    issuer === 'https://www.linkedin.com/oauth' &&
    registration === process.env.LINKEDIN_CLIENT_ID
  )
    return true;

  const proof = utsAuthMethodProofSchema.safeParse(holder.uts_import_proof).data;
  if (
    !proof ||
    proof.provider !== legacyProvider ||
    proof.providerAccountId !== legacySubject ||
    proof.subject !== subject ||
    proof.issuer !== issuer ||
    proof.clientId !== registration
  )
    return false;
  if (provider === 'workos') {
    return (
      proof.workosConnectionId === replacement.workosConnectionId &&
      proof.workosOrganizationId === replacement.workosOrganizationId
    );
  }
  return (
    provider !== 'apple' ||
    (proof.appleTeamId !== undefined &&
      proof.appleTeamId === process.env.UTS_ACCOUNT_IMPORT_APPLE_TEAM_ID)
  );
}
