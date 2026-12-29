import 'server-only';
type OAuthAccountLike = {
  type?: string;
  provider: string;
  providerAccountId: string;
  id_token?: string | null;
};
import { randomUUID } from 'node:crypto';
import type { AuthProviderId } from '@kilocode/db/schema-types';
import {
  UTS_ANACONDA_ISSUER,
  UTS_APPLE_ISSUER,
  UTS_DISCORD_ISSUER,
  UTS_GITHUB_ISSUER,
  UTS_GITLAB_ISSUER,
  UTS_GOOGLE_ISSUER,
  UTS_LINKEDIN_ISSUER,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { and, eq, gt, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import {
  kilocode_users,
  user_auth_provider,
  uts_auth_import_handoffs as handoffs,
  uts_mailbox_proof_corrections,
} from '@kilocode/db/schema';
import {
  hasPendingDeletionRequest,
  isBlockedAccount,
} from '@kilocode/web-shared/lib/user/account-status';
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
import { verifiedProviderEmail } from '@kilocode/web-shared/lib/user/verified-provider-email';
import { webAccountCopyEnabled } from '@kilocode/web-shared/lib/uts-bff/account-import-config';
import { webAuthorityEnabled } from '@kilocode/web-shared/lib/uts-bff/web-authority-events';
import {
  advanceUserAuthorityVersion,
  revokeInternalReadProxyForSubjects,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { enqueueUtsAccountImport } from '@kilocode/web-shared/lib/uts-bff/account-import-outbox';
import { utsBrowserSessionServingEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  MAILBOX_OBSERVATION_WINDOW_MS,
  googleEmailIsAuthoritative,
  utsAuthMethodObservationSchema,
  utsAuthMethodProofSchema,
  WORKOS_PROOF_ISSUER,
  type UtsAuthMethodObservation,
} from '@kilocode/web-shared/lib/uts-bff/auth-method-proof';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { z } from 'zod';

type Method = { provider: AuthProviderId; provider_account_id: string };

const registrations = {
  google: { issuer: UTS_GOOGLE_ISSUER, clientId: GOOGLE_CLIENT_ID },
  github: { issuer: UTS_GITHUB_ISSUER, clientId: GITHUB_CLIENT_ID },
  gitlab: { issuer: UTS_GITLAB_ISSUER, clientId: GITLAB_CLIENT_ID },
  discord: { issuer: UTS_DISCORD_ISSUER, clientId: DISCORD_OAUTH_CLIENT_ID },
  apple: { issuer: UTS_APPLE_ISSUER, clientId: APPLE_CLIENT_ID },
  openai: { issuer: OPENAI_ISSUER, clientId: OPENAI_CLIENT_ID },
  claude: { issuer: CLAUDE_OIDC_ISSUER, clientId: CLAUDE_SIGN_IN_CLIENT_ID },
  anaconda: { issuer: UTS_ANACONDA_ISSUER, clientId: ANACONDA_CLIENT_ID },
  linkedin: { issuer: UTS_LINKEDIN_ISSUER, clientId: LINKEDIN_CLIENT_ID },
  workos: { issuer: WORKOS_PROOF_ISSUER, clientId: WORKOS_CLIENT_ID },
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
  return webAccountCopyEnabled();
}

type Receipt = {
  observedAt: string;
  receiptOrder?: string;
  sourceEnvironment?: UtsEnvironment;
};
const oauthReceipts = new WeakMap<
  OAuthAccountLike,
  { id: string; result: Promise<Receipt | undefined> }
>();

/** Starts the primary receipt, but does not wait on it in the auth response path. */
export function noteUtsAuthMethodReceipt(account: OAuthAccountLike | null): string | undefined {
  const environment = utsBrowserSessionServingEnvironment();
  if (account?.type !== 'oauth' || !readProofEnabled() || environment === null) return;
  const provider = utsAuthMethodProofSchema.shape.provider.safeParse(account.provider).data;
  if (!provider) return;
  const observedAt = new Date().toISOString();
  const id = randomUUID();
  const method =
    provider === 'openai' || provider === 'claude'
      ? `${registrations[provider].issuer}#${account.providerAccountId}`
      : account.providerAccountId;
  const result = db
    .transaction(async tx => {
      const { rows } = await tx.execute<{ receipt: string }>(sql`
      SELECT nextval('web_uts_import.uts_auth_import_receipt_seq')::text AS receipt
    `);
      const receiptOrder = rows[0]?.receipt;
      if (receiptOrder === undefined) return undefined;
      const identity = and(
        eq(user_auth_provider.provider, provider),
        eq(user_auth_provider.provider_account_id, method)
      );
      const [linked] = await tx
        .select({ userId: user_auth_provider.kilo_user_id })
        .from(user_auth_provider)
        .where(identity);
      if (linked && (await lockProofOwner(tx, linked.userId))) {
        const ownerMethod = and(identity, eq(user_auth_provider.kilo_user_id, linked.userId));
        const [stillLinked] = await tx
          .select({ userId: user_auth_provider.kilo_user_id })
          .from(user_auth_provider)
          .where(ownerMethod)
          .for('key share');
        if (stillLinked) {
          const hold = {
            user_id: linked.userId,
            receipt_provider: provider,
            receipt_method: method,
            receipt_at: observedAt,
            receipt_order: receiptOrder,
            hold_until: sql`now() + ${MAILBOX_OBSERVATION_WINDOW_MS} * interval '1 millisecond'`,
          };
          await tx
            .insert(handoffs)
            .values({ id, expires_at: sql`now() + interval '20 minutes'`, ...hold })
            .onConflictDoUpdate({
              target: handoffs.id,
              set: hold,
              setWhere: and(
                eq(handoffs.cancelled, false),
                or(isNull(handoffs.user_id), eq(handoffs.user_id, linked.userId)),
                isNull(handoffs.receipt_at)
              ),
            });
        }
      }
      return { observedAt, receiptOrder, sourceEnvironment: environment };
    })
    .catch(() => undefined);
  oauthReceipts.set(account, { id, result });
  return id;
}

export function utsAuthMethodReceipt(
  account: OAuthAccountLike
): Promise<Receipt | undefined> | undefined {
  return oauthReceipts.get(account)?.result;
}

export function utsAuthReceiptHandoffId(account: OAuthAccountLike): string | undefined {
  return oauthReceipts.get(account)?.id;
}

export async function observeUtsAuthMethod(
  method: Method,
  account: OAuthAccountLike,
  profile: unknown,
  githubEmails: () => Promise<unknown>,
  receipt: Receipt,
  /** The client that authenticated the callback, when it can differ from the env registration. */
  clientIdOverride?: string
): Promise<UtsAuthMethodObservation | undefined> {
  const provider = method.provider;
  if (
    !readProofEnabled() ||
    provider === 'passkey' ||
    provider === 'email' ||
    provider === 'fake-login'
  )
    return undefined;

  const registration = {
    ...registrations[provider],
    ...(clientIdOverride === undefined ? {} : { clientId: clientIdOverride }),
  };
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
      account_deletion_requested_at: kilocode_users.account_deletion_requested_at,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, userId))
    .for('no key update');
  return !!owner && !hasPendingDeletionRequest(owner) && !isBlockedAccount(owner);
}

function observationSupersedes(
  previous: UtsAuthMethodObservation,
  current: UtsAuthMethodObservation,
  previousMailbox: string | null,
  currentMailbox: string | null
): boolean {
  if (current.receiptOrder && current.receiptOrder === previous.receiptOrder) return false;
  const elapsed = Date.parse(current.observedAt) - Date.parse(previous.observedAt);
  // The bounded provider fetch can overlap another callback, and asynchronous sequence
  // reservations from different processes can arrive inverted. In that window a withdrawal
  // beats an assertion; a later, unambiguous affirmative observation can restore it.
  if (
    Math.abs(elapsed) <= MAILBOX_OBSERVATION_WINDOW_MS &&
    (previousMailbox === null) !== (currentMailbox === null)
  )
    return currentMailbox === null;
  return (
    elapsed > 0 ||
    (elapsed === 0 &&
      current.receiptOrder !== undefined &&
      BigInt(current.receiptOrder) > BigInt(previous.receiptOrder ?? 0))
  );
}

function effectiveMethodMailbox(
  observation: UtsAuthMethodObservation | undefined,
  mailbox: string
): string | null {
  const proof = utsAuthMethodProofSchema.safeParse(observation).data;
  if (!proof?.verifiedEmail || getDeliveredEmailAddress(proof.verifiedEmail) !== mailbox)
    return null;
  if (
    proof.provider === 'google' &&
    !googleEmailIsAuthoritative(mailbox, Boolean(proof.googleHostedDomain))
  )
    return null;
  return mailbox;
}

async function persistAcceptedProof(
  tx: DrizzleTransaction,
  { userId, method, acceptedAt, enqueue }: Settlement,
  observed?: UtsAuthMethodObservation
): Promise<void> {
  if (observed !== undefined) {
    const asserted = utsAuthMethodProofSchema.safeParse(observed).data;
    if (
      !asserted ||
      (asserted.provider === method.provider &&
        asserted.providerAccountId === method.provider_account_id)
    ) {
      const key = and(
        eq(user_auth_provider.kilo_user_id, userId),
        eq(user_auth_provider.provider, method.provider),
        eq(user_auth_provider.provider_account_id, method.provider_account_id),
        sql`date_trunc('milliseconds', ${user_auth_provider.created_at}) <= ${acceptedAt}::timestamptz`
      );
      const [row] = await tx
        .select({
          email: user_auth_provider.email,
          proof: user_auth_provider.uts_import_proof,
          hostedDomain: user_auth_provider.hosted_domain,
        })
        .from(user_auth_provider)
        .where(key)
        .for('update');
      if (row) {
        const mailbox = getDeliveredEmailAddress(row.email);
        const previous = utsAuthMethodObservationSchema.safeParse(row.proof).data;
        const current = asserted
          ? {
              ...asserted,
              verifiedEmail:
                asserted.verifiedEmail &&
                getDeliveredEmailAddress(asserted.verifiedEmail) === mailbox
                  ? mailbox
                  : null,
            }
          : {
              observedAt: observed.observedAt,
              receiptOrder: observed.receiptOrder,
              sourceEnvironment: observed.sourceEnvironment,
            };
        // A proofless legacy row carries the same verified-mailbox credit the
        // export grants it (`verifiedProviderEmail`): Google-authoritative
        // addresses and the providers whose writers always verified the
        // stored address (Anaconda, email). Reconstructing only Google here
        // missed Anaconda withdrawals, which then skipped the correction,
        // invalidating-version advance, and read-proxy revocation below.
        const previousMailbox = !row.proof
          ? verifiedProviderEmail({
              provider: method.provider,
              email: row.email,
              hosted_domain: row.hostedDomain,
            })
          : effectiveMethodMailbox(previous, mailbox);
        const currentMailbox = effectiveMethodMailbox(current, mailbox);
        if (
          !previous ||
          observationSupersedes(previous, current, previousMailbox, currentMailbox)
        ) {
          if (previousMailbox !== null && currentMailbox === null) {
            await tx.insert(uts_mailbox_proof_corrections).values({
              user_id: userId,
              provider: method.provider,
              provider_account_id: method.provider_account_id,
              expected_verified_email: previousMailbox,
              observed_at: current.observedAt,
            });
          }
          await tx.update(user_auth_provider).set({ uts_import_proof: current }).where(key);
          const prior = utsAuthMethodProofSchema.safeParse(previous).data;
          const proofChanged =
            !previous ||
            previousMailbox !== currentMailbox ||
            prior?.issuer !== asserted?.issuer ||
            prior?.clientId !== asserted?.clientId ||
            prior?.subject !== asserted?.subject ||
            prior?.sourceEnvironment !== asserted?.sourceEnvironment ||
            prior?.googleHostedDomain !== asserted?.googleHostedDomain ||
            prior?.appleTeamId !== asserted?.appleTeamId ||
            prior?.workosConnectionId !== asserted?.workosConnectionId ||
            prior?.workosOrganizationId !== asserted?.workosOrganizationId;
          if (webAccountCopyEnabled() && proofChanged) {
            await advanceUserAuthorityVersion(tx, userId, {
              invalidates: previousMailbox !== null && currentMailbox === null,
            });
          }
          // Mirror UTS's `methodNarrowed` recovery condition across both account-copy and legacy
          // authority modes (including receipt-only prior proofs where `prior` is undefined).
          if (webAuthorityEnabled() && proofChanged) {
            const methodNarrowed =
              (previousMailbox !== null && previousMailbox !== currentMailbox) ||
              (asserted?.workosConnectionId !== undefined &&
                prior?.workosConnectionId !== asserted.workosConnectionId) ||
              (prior?.workosConnectionId !== undefined &&
                prior.workosConnectionId !== asserted?.workosConnectionId);
            if (methodNarrowed) {
              await revokeInternalReadProxyForSubjects(tx, [userId], 'permission_revoked');
            }
          }
        }
      }
    }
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
    const accepted = 'settlement' in update ? update.settlement : undefined;
    // Admission can finish before the nonblocking receipt reservation reaches Postgres.
    // Establish the same fence in this case before making the existing row dispatchable.
    const reserve = accepted
      ? await tx
          .select({ id: user_auth_provider.provider_account_id })
          .from(user_auth_provider)
          .where(
            and(
              eq(user_auth_provider.kilo_user_id, accepted.userId),
              eq(user_auth_provider.provider, accepted.method.provider),
              eq(user_auth_provider.provider_account_id, accepted.method.provider_account_id)
            )
          )
          .for('key share')
      : [];
    const hold =
      accepted && reserve.length
        ? {
            receipt_provider: accepted.method.provider,
            receipt_method: accepted.method.provider_account_id,
            receipt_at: accepted.acceptedAt,
            hold_until: sql`now() + ${MAILBOX_OBSERVATION_WINDOW_MS} * interval '1 millisecond'`,
          }
        : {};
    await tx
      .insert(handoffs)
      .values({
        id,
        user_id: userId,
        expires_at: sql`now() + interval '20 minutes'`,
        ...hold,
        ...update,
      })
      .onConflictDoUpdate({
        target: handoffs.id,
        set: {
          user_id: userId ?? sql`${handoffs.user_id}`,
          ...update,
          ...(accepted && reserve.length
            ? {
                receipt_provider: sql`COALESCE(${handoffs.receipt_provider}, ${accepted.method.provider})`,
                receipt_method: sql`COALESCE(${handoffs.receipt_method}, ${accepted.method.provider_account_id})`,
                receipt_at: sql`COALESCE(${handoffs.receipt_at}, ${accepted.acceptedAt}::timestamptz)`,
                hold_until: sql`COALESCE(${handoffs.hold_until}, now() + ${MAILBOX_OBSERVATION_WINDOW_MS} * interval '1 millisecond')`,
              }
            : {}),
        },
        setWhere: and(
          gt(handoffs.expires_at, now),
          eq(handoffs.cancelled, false),
          userId === null ? undefined : or(isNull(handoffs.user_id), eq(handoffs.user_id, userId)),
          isNull('observation' in update ? handoffs.observation : handoffs.settlement)
        ),
      });
  });
  await settleHandoff(id);
}

async function settleHandoff(id: string, expired = false): Promise<void> {
  // Keep both halves retryable if the joined write fails. Lock user before handoff, as deletion does.
  const settle = async (tx: DrizzleTransaction) => {
    const [candidate] = await tx
      .select({
        userId: handoffs.user_id,
        settlement: handoffs.settlement,
        observation: handoffs.observation,
      })
      .from(handoffs)
      .where(eq(handoffs.id, id));
    if (!candidate?.userId) return;
    if (!(await lockProofOwner(tx, candidate.userId))) return;
    const candidateSettlement = settlementSchema.safeParse(candidate.settlement).data;
    if (!candidateSettlement || (!expired && !candidate.observation)) return;
    const [acceptedMethod] = await tx
      .select({ owner: user_auth_provider.kilo_user_id })
      .from(user_auth_provider)
      .where(
        and(
          eq(user_auth_provider.kilo_user_id, candidate.userId),
          eq(user_auth_provider.provider, candidateSettlement.method.provider),
          eq(
            user_auth_provider.provider_account_id,
            candidateSettlement.method.provider_account_id
          ),
          sql`date_trunc('milliseconds', ${user_auth_provider.created_at}) <= ${candidateSettlement.acceptedAt}::timestamptz`
        )
      )
      .for('update');
    if (!acceptedMethod) return;
    const [row] = await tx
      .select()
      .from(handoffs)
      .where(
        and(
          eq(handoffs.id, id),
          eq(handoffs.user_id, candidate.userId),
          eq(handoffs.cancelled, false),
          expired ? sql`${handoffs.expires_at} <= now()` : gt(handoffs.expires_at, sql`now()`)
        )
      )
      .for('update');
    const settlement = settlementSchema.safeParse(row?.settlement).data;
    const expiry = row?.receipt_at
      ? new Date(row.receipt_at).toISOString()
      : settlement?.acceptedAt;
    const proof =
      expired && expiry
        ? { observedAt: expiry, receiptOrder: row?.receipt_order ?? undefined }
        : utsAuthMethodObservationSchema.safeParse(row?.observation).data;
    if (!settlement || !proof || row?.user_id !== settlement.userId) return;
    await persistAcceptedProof(tx, settlement, proof);
    if (expired) {
      await tx
        .update(handoffs)
        .set({
          cancelled: true,
          user_id: null,
          observation: null,
          settlement: null,
          receipt_provider: null,
          receipt_method: null,
          receipt_at: null,
          receipt_order: null,
          hold_until: null,
          expires_at: sql`now() + interval '20 minutes'`,
        })
        .where(eq(handoffs.id, id));
    } else await tx.delete(handoffs).where(eq(handoffs.id, id));
  };
  if (webAccountCopyEnabled()) await withWebAuthorityWriter(settle);
  else await db.transaction(settle);
}

export async function settleExpiredUtsAuthHandoffs(): Promise<void> {
  // Rotate the batch before acquiring owner locks, even if a receipt cannot settle.
  const rows = await db.transaction(async tx => {
    const attemptOrder = sql`coalesce(${handoffs.settlement_attempted_at}, ${handoffs.expires_at})`;
    const batch = await tx
      .select({ id: handoffs.id })
      .from(handoffs)
      .where(
        and(
          isNotNull(handoffs.settlement),
          sql`${attemptOrder} <= now() AND ${handoffs.expires_at} <= now()`
        )
      )
      .orderBy(attemptOrder, handoffs.id)
      .limit(32)
      .for('update', { skipLocked: true });
    if (batch.length)
      await tx
        .update(handoffs)
        .set({ settlement_attempted_at: sql`statement_timestamp()` })
        .where(
          inArray(
            handoffs.id,
            batch.map(({ id }) => id)
          )
        );
    return batch;
  });
  for (const { id } of rows) {
    await settleHandoff(id, true).catch(() =>
      warnExceptInTest('Could not settle an expired Web account import observation')
    );
  }
}

export async function discardUtsAuthHandoff(id: string | undefined): Promise<void> {
  if (!id) return;
  await runAfterResponse(async () => {
    try {
      const cancelled = {
        cancelled: true,
        observation: null,
        settlement: null,
        user_id: null,
        receipt_provider: null,
        receipt_method: null,
        receipt_at: null,
        receipt_order: null,
        hold_until: null,
      };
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

/** Records the proof UTS observed in its own authenticated callback for this exact method. */
export async function persistUtsSignInProof(
  tx: DrizzleTransaction,
  userId: string,
  method: Method,
  proof: UtsAuthMethodObservation
): Promise<void> {
  if (await lockProofOwner(tx, userId))
    await persistAcceptedProof(
      tx,
      { userId, method, acceptedAt: new Date().toISOString(), enqueue: false },
      proof
    );
}

/** Registers post-response work only once legacy auth has accepted the operation. */
export async function recordAcceptedUtsAccountImport(
  userId: string,
  method: Method,
  observation?: UtsAuthMethodObservation | ReadObservation | string,
  directReceiptId?: string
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
    if (typeof observation === 'string') {
      try {
        if (record) await advanceHandoff(observation, userId, { settlement });
      } catch {
        warnExceptInTest('Could not record an accepted Web sign-in for account import');
      } finally {
        if (enqueue)
          await enqueueUtsAccountImport(userId).catch(() =>
            warnExceptInTest('Could not enqueue an accepted Web sign-in for account import')
          );
      }
      return;
    }
    if (record && directReceiptId && typeof observation === 'function') {
      try {
        await advanceHandoff(directReceiptId, userId, { settlement });
        const proof = await observation();
        if (proof) await advanceHandoff(directReceiptId, userId, { observation: proof });
      } catch {
        warnExceptInTest('Could not record an accepted Web sign-in for account import');
      } finally {
        if (enqueue)
          await enqueueUtsAccountImport(userId).catch(() =>
            warnExceptInTest('Could not enqueue an accepted Web sign-in for account import')
          );
      }
      return;
    }
    try {
      const proof =
        record && typeof observation === 'function'
          ? await observation()
          : record && typeof observation === 'object'
            ? observation
            : undefined;
      const persist = async (tx: DrizzleTransaction) => {
        if (!proof || (await lockProofOwner(tx, userId))) {
          await persistAcceptedProof(tx, settlement, proof);
        } else if (enqueue) await enqueueUtsAccountImport(userId, tx);
      };
      if (webAccountCopyEnabled()) await withWebAuthorityWriter(persist);
      else await db.transaction(persist);
    } catch {
      if (enqueue) await enqueueUtsAccountImport(userId).catch(() => undefined);
      warnExceptInTest('Could not record an accepted Web sign-in for account import');
    }
  });
}
