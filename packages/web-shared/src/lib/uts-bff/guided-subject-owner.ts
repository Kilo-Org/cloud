import 'server-only';
import { and, eq, isNull, sql } from 'drizzle-orm';
import {
  kilocode_users,
  user_auth_provider,
  uts_guided_subject_reservations,
} from '@kilocode/db/schema';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { CLAUDE_OIDC_ISSUER } from '@kilocode/web-shared/lib/auth/claude/config';
import { OPENAI_ISSUER } from '@kilocode/web-shared/lib/auth/openai/config';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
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

type LegacySubject = {
  provider: Exclude<UtsGuidedProvider, 'anthropic'> | 'claude';
  subject: string;
};

function resolveLegacySubject(observation: GuidedProviderSubject): LegacySubject | null {
  const { provider, issuer, subject } = observation;
  if (provider === 'anthropic')
    return issuer === CLAUDE_OIDC_ISSUER
      ? { provider: 'claude', subject: `${issuer}#${subject}` }
      : null;
  if (provider === 'openai')
    return issuer === OPENAI_ISSUER ? { provider, subject: `${issuer}#${subject}` } : null;
  return { provider, subject };
}

function matchesCurrentWebRegistration({
  provider,
  issuer,
  registration,
}: GuidedProviderSubject): boolean {
  switch (provider) {
    case 'anthropic':
      return issuer === CLAUDE_OIDC_ISSUER && registration === process.env.CLAUDE_SIGN_IN_CLIENT_ID;
    case 'openai':
      return issuer === OPENAI_ISSUER && registration === process.env.OPENAI_CLIENT_ID;
    case 'apple':
      return (
        issuer === 'https://appleid.apple.com' &&
        registration === process.env.APPLE_CLIENT_ID &&
        Boolean(
          process.env.APPLE_TEAM_ID &&
          process.env.APPLE_TEAM_ID === process.env.UTS_ACCOUNT_IMPORT_APPLE_TEAM_ID
        )
      );
    case 'anaconda':
      return (
        issuer === 'https://auth.anaconda.com/api/auth' &&
        registration === process.env.ANACONDA_CLIENT_ID
      );
    case 'linkedin':
      return (
        issuer === 'https://www.linkedin.com/oauth' &&
        registration === process.env.LINKEDIN_CLIENT_ID
      );
    case 'gitlab':
      return issuer === 'https://gitlab.com';
    case 'workos':
      return issuer === 'https://api.workos.com' && registration === process.env.WORKOS_CLIENT_ID;
  }
}

export async function guidedSubjectOwnedElsewhere(
  tx: DrizzleTransaction,
  userId: string,
  observation: GuidedProviderSubject
): Promise<boolean> {
  const legacy = resolveLegacySubject(observation);
  if (!legacy) return false;
  const holder = await tx.query.user_auth_provider.findFirst({
    where: and(
      eq(user_auth_provider.provider, legacy.provider),
      eq(user_auth_provider.provider_account_id, legacy.subject)
    ),
    columns: { kilo_user_id: true, uts_import_proof: true },
  });
  if (!holder || holder.kilo_user_id === userId) return false;
  if (matchesCurrentWebRegistration(observation)) return true;

  const proof = utsAuthMethodProofSchema.safeParse(holder.uts_import_proof).data;
  if (
    !proof ||
    proof.provider !== legacy.provider ||
    proof.providerAccountId !== legacy.subject ||
    proof.subject !== observation.subject ||
    proof.issuer !== observation.issuer ||
    proof.clientId !== observation.registration
  )
    return false;
  if (observation.provider === 'workos')
    return (
      proof.workosConnectionId === observation.workosConnectionId &&
      proof.workosOrganizationId === observation.workosOrganizationId
    );
  return (
    observation.provider !== 'apple' ||
    (proof.appleTeamId !== undefined &&
      proof.appleTeamId === process.env.UTS_ACCOUNT_IMPORT_APPLE_TEAM_ID)
  );
}

export async function reserveGuidedSubjects<T extends object>(
  userId: string,
  attemptId: string,
  observations: readonly GuidedProviderSubject[],
  sessionPepper: string | null,
  revalidate: (tx: DrizzleTransaction) => Promise<T | 'stale' | 'conflict'>
) {
  return db.transaction(async tx => {
    const digests = new Set<string>();
    for (const observation of observations) {
      const legacy = resolveLegacySubject(observation);
      if (!legacy || !matchesCurrentWebRegistration(observation)) continue;
      const { rows } = await tx.execute<{ digest: string }>(
        sql`SELECT public.uts_guided_subject_digest(${legacy.provider}, ${legacy.subject}) AS digest`
      );
      const row = rows[0];
      if (!row) throw new Error('Guided subject digest could not be derived');
      digests.add(row.digest);
    }
    const ordered = [...digests].sort();
    for (const digest of ordered) {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${digest}, 0))`);
    }
    const [user] = await tx
      .select({
        blocked_reason: kilocode_users.blocked_reason,
        blocked_at: kilocode_users.blocked_at,
        deleting: kilocode_users.account_deletion_requested_at,
        sessionPepper: kilocode_users.web_session_pepper,
      })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, userId))
      .for('share');
    if (!user || isBlockedAccount(user) || user.deleting || user.sessionPepper !== sessionPepper)
      return 'stale' as const;
    const newDigests: string[] = [];
    let replayed = false;
    for (const digest of ordered) {
      const [holder] = await tx
        .select({
          kilo_user_id: uts_guided_subject_reservations.kilo_user_id,
          attempt_id: uts_guided_subject_reservations.attempt_id,
          confirmed_at: uts_guided_subject_reservations.confirmed_at,
        })
        .from(uts_guided_subject_reservations)
        .where(eq(uts_guided_subject_reservations.subject_digest, digest))
        .for('update');
      if (!holder) {
        newDigests.push(digest);
      } else if (holder.kilo_user_id !== userId) {
        return 'conflict' as const;
      } else if (holder.confirmed_at === null) {
        if (holder.attempt_id !== attemptId) return 'held' as const;
        replayed = true;
      }
    }
    for (const subject of observations) {
      if (await guidedSubjectOwnedElsewhere(tx, userId, subject)) return 'conflict' as const;
    }
    const current = await revalidate(tx);
    if (current === 'stale' || current === 'conflict') return current;
    if (newDigests.length > 0) {
      await tx.insert(uts_guided_subject_reservations).values(
        newDigests.map(subject_digest => ({
          subject_digest,
          kilo_user_id: userId,
          attempt_id: attemptId,
          dispatch_replayed: replayed,
        }))
      );
    }
    if (replayed)
      await tx
        .update(uts_guided_subject_reservations)
        .set({ dispatch_replayed: true })
        .where(
          and(
            eq(uts_guided_subject_reservations.kilo_user_id, userId),
            eq(uts_guided_subject_reservations.attempt_id, attemptId)
          )
        );
    return current;
  });
}

export async function settleGuidedSubjectReservation(
  userId: string,
  attemptId: string,
  outcome: 'confirmed' | 'not_dispatched' | 'quarantined'
) {
  const rows = and(
    eq(uts_guided_subject_reservations.kilo_user_id, userId),
    eq(uts_guided_subject_reservations.attempt_id, attemptId),
    isNull(uts_guided_subject_reservations.confirmed_at)
  );
  if (outcome === 'confirmed') {
    await db
      .update(uts_guided_subject_reservations)
      .set({ confirmed_at: sql`now()`, quarantined_at: null })
      .where(rows);
  } else if (outcome === 'not_dispatched') {
    await db
      .delete(uts_guided_subject_reservations)
      .where(
        and(
          rows,
          eq(uts_guided_subject_reservations.dispatch_replayed, false),
          isNull(uts_guided_subject_reservations.quarantined_at)
        )
      );
  } else {
    await db
      .update(uts_guided_subject_reservations)
      .set({ quarantined_at: sql`now()` })
      .where(rows);
  }
}
