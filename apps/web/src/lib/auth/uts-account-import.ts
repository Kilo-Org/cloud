import 'server-only';
import type { Account } from 'next-auth';
import type { AuthProviderId } from '@kilocode/db/schema-types';
import { and, eq, gt, isNull, or, sql } from 'drizzle-orm';
import {
  kilocode_users,
  user_auth_provider,
  uts_auth_import_handoffs as handoffs,
} from '@kilocode/db/schema';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { runAfterResponse } from '@/lib/after-response';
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
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { getDeliveredEmailAddress } from '@kilocode/web-shared/lib/email-address';
import { enqueueUtsAccountImport } from '@kilocode/web-shared/lib/uts-bff/account-import-outbox';
import { utsBrowserSessionServingEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  utsAuthMethodObservationSchema,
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

type Receipt = {
  observedAt: string;
  receiptOrder?: string;
  sourceEnvironment?: 'production' | 'staging' | 'development';
};
const oauthReceipts = new WeakMap<Account, Promise<Receipt | undefined>>();

/** Called upon receipt of NextAuth's authenticated provider result, before Web settlement. */
export function noteUtsAuthMethodReceipt(account: Account | null): void {
  const sourceEnvironment = utsBrowserSessionServingEnvironment();
  if (account?.type === 'oauth' && readProofEnabled() && sourceEnvironment !== null) {
    const observedAt = new Date().toISOString();
    // Reserve here, but only after-response work observes the result.
    oauthReceipts.set(
      account,
      db
        .execute<{ receipt: string }>(sql`
      SELECT nextval('web_uts_import.uts_auth_import_receipt_seq')::text AS receipt
    `)
        .then(({ rows }) => {
          const receiptOrder = rows[0]?.receipt;
          return receiptOrder === undefined
            ? undefined
            : { observedAt, receiptOrder, sourceEnvironment };
        })
        .catch(() => undefined)
    );
  }
}

export function utsAuthMethodReceipt(account: Account): Promise<Receipt | undefined> | undefined {
  return oauthReceipts.get(account);
}

export async function observeUtsAuthMethod(
  method: Method,
  account: Account,
  profile: unknown,
  githubEmails: () => Promise<unknown>,
  receipt: Receipt
): Promise<UtsAuthMethodObservation | undefined> {
  const provider = method.provider;
  if (
    !readProofEnabled() ||
    provider === 'passkey' ||
    provider === 'email' ||
    provider === 'fake-login'
  )
    return undefined;

  const registration = registrations[provider];
  const claims = authenticatedClaimSchema.safeParse(profile).data;
  if (account.provider !== provider || !registration.clientId || !claims) return receipt;
  if (
    (provider === 'google' ||
      provider === 'apple' ||
      provider === 'openai' ||
      provider === 'claude' ||
      provider === 'anaconda') &&
    claims.iss !== registration.issuer
  ) {
    return receipt;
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
  if (typeof subject !== 'string' || subject !== account.providerAccountId) return receipt;
  const expectedAccountId =
    provider === 'openai' || provider === 'claude' ? `${registration.issuer}#${subject}` : subject;
  if (expectedAccountId !== method.provider_account_id) return receipt;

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
    ...receipt,
  });
  return result.success ? result.data : receipt;
}

type ReadObservation = () => Promise<UtsAuthMethodObservation | undefined>;
const settlementSchema = z.strictObject({
  userId: z.string().min(1),
  method: z.strictObject({
    provider: utsAuthMethodProofSchema.shape.provider,
    provider_account_id: z.string().min(1),
  }),
  acceptedAt: z.iso.datetime(),
  enqueue: z.boolean(),
});
type Settlement = { userId: string; method: Method; acceptedAt: string; enqueue: boolean };
type HandoffUpdate = { observation: UtsAuthMethodObservation } | { settlement: Settlement };

function lazyEnabled(): boolean {
  return (
    process.env.UTS_ACCOUNT_IMPORT_LAZY === 'on' && utsBrowserSessionServingEnvironment() !== null
  );
}

async function lockProofOwner(tx: DrizzleTransaction, userId: string): Promise<boolean> {
  const [owner] = await tx
    .select({
      blocked_reason: kilocode_users.blocked_reason,
      blocked_at: kilocode_users.blocked_at,
      deleting: kilocode_users.account_deletion_requested_at,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, userId))
    .for('share');
  return !!owner && !owner.deleting && !isBlockedAccount(owner);
}

async function persistAcceptedProof(
  tx: DrizzleTransaction,
  { userId, method, acceptedAt, enqueue }: Settlement,
  observed?: UtsAuthMethodObservation
): Promise<void> {
  if (observed !== undefined) {
    const asserted = utsAuthMethodProofSchema.safeParse(observed).data;
    if (
      asserted &&
      (asserted.provider !== method.provider ||
        asserted.providerAccountId !== method.provider_account_id)
    )
      return;
    const proof = asserted ?? {
      observedAt: observed.observedAt,
      receiptOrder: observed.receiptOrder,
    };
    // Bind the observed address to the stored method without rewriting legacy email.
    const json = JSON.stringify(proof);
    const proofForMethod =
      'verifiedEmail' in proof && proof.verifiedEmail !== null
        ? sql`CASE WHEN lower(btrim(${user_auth_provider.email})) = ${proof.verifiedEmail}
                 THEN ${json}::jsonb
                 ELSE jsonb_set(${json}::jsonb, '{verifiedEmail}', 'null'::jsonb) END`
        : sql`${json}::jsonb`;
    const sequence = sql`${user_auth_provider.uts_import_proof}->>'receiptOrder'`;
    const olderProof =
      proof.receiptOrder === undefined
        ? sql`(${sequence} IS NULL AND (${user_auth_provider.uts_import_proof}->>'observedAt' IS NULL OR
        ${user_auth_provider.uts_import_proof}->>'observedAt' < ${proof.observedAt}))`
        : sql`(${sequence} IS NULL OR (${sequence})::numeric < ${proof.receiptOrder}::numeric)`;
    await tx
      .update(user_auth_provider)
      .set({ uts_import_proof: proofForMethod })
      .where(
        and(
          eq(user_auth_provider.kilo_user_id, userId),
          eq(user_auth_provider.provider, method.provider),
          eq(user_auth_provider.provider_account_id, method.provider_account_id),
          sql`date_trunc('milliseconds', ${user_auth_provider.created_at}) <= ${acceptedAt}::timestamptz`,
          olderProof
        )
      );
  }
  if (enqueue && lazyEnabled()) await enqueueUtsAccountImport(userId, tx);
}

// Provider observation and accepted session publication can land on different servers in
// either order. Only the writer that joins the two halves consumes the correlation.
async function advanceHandoff(
  id: string,
  userId: string | null,
  update: HandoffUpdate
): Promise<void> {
  await db.transaction(async tx => {
    if (userId !== null && !(await lockProofOwner(tx, userId))) return;
    const now = sql`now()`;
    await tx
      .insert(handoffs)
      .values({ id, user_id: userId, expires_at: sql`now() + interval '20 minutes'`, ...update })
      .onConflictDoUpdate({
        target: handoffs.id,
        set: { user_id: userId ?? sql`${handoffs.user_id}`, ...update },
        setWhere: and(
          gt(handoffs.expires_at, now),
          eq(handoffs.cancelled, false),
          userId === null ? undefined : or(isNull(handoffs.user_id), eq(handoffs.user_id, userId)),
          isNull('observation' in update ? handoffs.observation : handoffs.settlement)
        ),
      });
  });

  // Keep both halves retryable if the joined write fails. Lock user before handoff, as deletion does.
  await db.transaction(async tx => {
    const [candidate] = await tx
      .select({ userId: handoffs.user_id })
      .from(handoffs)
      .where(eq(handoffs.id, id));
    if (!candidate?.userId) return;
    if (!(await lockProofOwner(tx, candidate.userId))) return;
    const [row] = await tx
      .select()
      .from(handoffs)
      .where(
        and(
          eq(handoffs.id, id),
          eq(handoffs.user_id, candidate.userId),
          eq(handoffs.cancelled, false),
          gt(handoffs.expires_at, sql`now()`)
        )
      )
      .for('update');
    const settlement = settlementSchema.safeParse(row?.settlement).data;
    const proof = utsAuthMethodObservationSchema.safeParse(row?.observation).data;
    if (!settlement || !proof || row?.user_id !== settlement.userId) return;
    await persistAcceptedProof(tx, settlement, proof);
    await tx.delete(handoffs).where(eq(handoffs.id, id));
  });
}

export async function discardUtsAuthHandoff(id: string | undefined): Promise<void> {
  if (!id) return;
  await runAfterResponse(async () => {
    try {
      const cancelled = { cancelled: true, observation: null, settlement: null, user_id: null };
      await db
        .insert(handoffs)
        .values({ id, expires_at: sql`now() + interval '20 minutes'`, ...cancelled })
        .onConflictDoUpdate({ target: handoffs.id, set: cancelled });
    } catch {
      warnExceptInTest('Could not discard a refused Web account import observation');
    }
  });
}

export async function scheduleUtsAuthObservation(
  id: string,
  userId: string | null,
  read: ReadObservation
): Promise<void> {
  if (!readProofEnabled()) return;
  await runAfterResponse(async () => {
    try {
      const [row] = await db
        .select({ cancelled: handoffs.cancelled })
        .from(handoffs)
        .where(eq(handoffs.id, id));
      if (row?.cancelled) return;
      const observation = await read();
      if (observation !== undefined) await advanceHandoff(id, userId, { observation });
    } catch {
      warnExceptInTest('Could not stage an authenticated Web account import observation');
    }
  });
}

/** Registers post-response work only once legacy auth has accepted the operation. */
export async function recordAcceptedUtsAccountImport(
  userId: string,
  method: Method,
  observation?: UtsAuthMethodObservation | ReadObservation | string
): Promise<void> {
  if (method.provider === 'fake-login') return;
  const record = observation !== undefined && readProofEnabled();
  const enqueue = lazyEnabled();
  if (!record && !enqueue) return;

  const settlement = {
    userId,
    method: { provider: method.provider, provider_account_id: method.provider_account_id },
    acceptedAt: new Date().toISOString(),
    enqueue,
  };
  await runAfterResponse(async () => {
    if (enqueue && typeof observation === 'string') {
      try {
        await enqueueUtsAccountImport(userId);
      } catch {
        warnExceptInTest('Could not enqueue an accepted Web sign-in for account import');
      }
      if (!record) return;
    }
    try {
      if (record && typeof observation === 'string') {
        await advanceHandoff(observation, userId, { settlement });
      } else {
        const proof =
          record && typeof observation === 'function'
            ? await observation()
            : record && typeof observation === 'object'
              ? observation
              : undefined;
        await db.transaction(async tx => {
          if (!proof || (await lockProofOwner(tx, userId)))
            await persistAcceptedProof(tx, settlement, proof);
          else if (enqueue) await enqueueUtsAccountImport(userId, tx);
        });
      }
    } catch {
      if (enqueue && typeof observation !== 'string') {
        await enqueueUtsAccountImport(userId).catch(() => undefined);
      }
      warnExceptInTest('Could not record an accepted Web sign-in for account import');
    }
  });
}
