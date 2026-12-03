import 'server-only';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  createUtsAccountOperator,
  canAttestPortableImport,
  GuidedClaimRequestSchema,
  UTS_EXACT_IMPORT_REPLAY,
  UTS_EXACT_MAILBOX_REPLAY,
  UTS_EXACT_PORTABLE_REPLAY,
  UtsGuidedProviderSchema,
  type UtsGuidedProvider as Provider,
  type AccountImportRequest,
  type ImportReplayMode,
  type GuidedImportEvidence,
} from '@kilocode/uts-contracts';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import { sendSignInCodeEmail } from '@kilocode/web-shared/lib/email';
import { getDeliveredEmailAddress } from '@kilocode/web-shared/lib/email-address';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { readLegacyMigrationSession } from '@kilocode/web-shared/lib/user/server';
import {
  loadGuidedUtsAccountSnapshot,
  type GuidedSnapshotReview,
  type GuidedSnapshotAuthority,
} from '@kilocode/web-shared/lib/uts-bff/account-snapshot';
import type { GuidedWorkosBinding } from '@kilocode/web-shared/lib/uts-bff/guided-method-key';
import {
  reserveGuidedSubjects,
  settleGuidedSubjectReservation,
} from '@kilocode/web-shared/lib/uts-bff/guided-subject-owner';
import {
  consumeSignInMethodChangeCode,
  createSignInMethodChangeCode,
  deleteSignInMethodChangeCode,
  type SignInMethodChangeCodeBinding,
} from './sign-in-method-change-email-code';
import {
  claimGuidedProvider,
  guidedUtsConnection,
  prepareGuidedResume,
  startGuidedProvider,
} from './guided-migration-client';
import {
  createGuidedPasskeyOptions,
  PasskeyVerificationError,
  verifyGuidedPasskey,
} from './passkey';
import { authenticationResponseSchema } from './passkey-response';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import type { PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/server';
import { guidedMigrationEnvironment } from './guided-migration-config';
import { readGuidedPreviousProof } from './guided-previous-proof';
import {
  readGuidedWebDestination,
  safeGuidedWebDestination,
  storeGuidedWebDestination,
} from './guided-web-destination';

export function guidedImportReplayMode(
  snapshot: AccountImportRequest,
  hasReplacements: boolean,
  confirmedPrimary: boolean
): ImportReplayMode | undefined {
  if (
    confirmedPrimary &&
    snapshot.sso_authority === null &&
    !snapshot.verified_identities.some(
      method =>
        method.provider === 'email' ||
        (hasReplacements && method.verified_email === snapshot.primary_email)
    )
  ) {
    // The mailbox receipt also verifies every requested alias; it never installs an email method.
    return UTS_EXACT_MAILBOX_REPLAY;
  }
  if (hasReplacements) return UTS_EXACT_IMPORT_REPLAY;
  return canAttestPortableImport(snapshot) ? UTS_EXACT_PORTABLE_REPLAY : undefined;
}

const TEN_MINUTES = 600_000;
const replacementSchema = z.object({
  provider: UtsGuidedProviderSchema,
  oldSubject: z.string().min(1),
  subject: z.string().min(1).max(512),
  issuer: z.url(),
  registration: z.string().min(1).max(512),
  intentId: z.uuid().optional(),
  workosConnectionId: z.string().min(1).max(255).optional(),
  workosOrganizationId: z.string().min(1).max(255).optional(),
});
const registration = z.string().min(1).max(512);
const activeSchema = z.discriminatedUnion('phase', [
  z.object({ phase: z.literal('starting') }),
  z.object({
    phase: z.enum(['launched', 'claiming']),
    registration,
    completionToken: GuidedClaimRequestSchema.shape.completion_token.optional(),
    workosConnectionId: z.string().min(1).max(255).optional(),
  }),
]);
const flowSchema = z.object({
  id: z.uuid(),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  expiresAt: z.number().int(),
  confirmed: z.boolean(),
  passkeyChallengeId: z.uuid().optional(),
  provedPasskeyId: z.string().optional(),
  challengeId: z.uuid().optional(),
  replacements: z.array(replacementSchema).max(32),
  attempt: z
    .object({
      id: z.uuid(),
      provider: UtsGuidedProviderSchema,
      oldSubject: z.string().min(1),
      importBound: z.literal(true).optional(),
      state: activeSchema,
    })
    .optional(),
  destination: z.string().max(4096).optional(),
  claimedAttemptId: z.uuid().optional(),
  resumeToken: GuidedClaimRequestSchema.shape.completion_token.optional(),
  importing: z.boolean().optional(),
  replayingImport: z.literal(true).optional(),
  done: z.boolean().optional(),
});
type Flow = z.infer<typeof flowSchema>;

const compareAndSet = `
local current = redis.call('GET', KEYS[1])
if (current or '') ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
return 1
`;

type Context = {
  userId: string;
  sessionId: string;
  provider: string;
  expiresAt: number;
  methodKey?: string;
  passkeyId?: string;
  /** The binding and generation a passkey previous-method proof was made on. */
  proofAuthority?: { binding: string; generation: string };
  sessionPepper: string | null;
  workos?: GuidedWorkosBinding;
  authenticatedAt: number;
  email: string;
  key: string;
};

async function readContext(flowId?: string): Promise<Context | null> {
  if (guidedMigrationEnvironment() === null) return null;
  const previousProof = await readGuidedPreviousProof(flowId);
  const legacy = previousProof ?? (await readLegacyMigrationSession());
  const auth = legacy?.auth;
  if (
    !auth?.user ||
    !auth.webSessionId ||
    auth.authenticatedAt === undefined ||
    !legacy?.provider ||
    legacy.provider === 'fake-login'
  )
    return null;
  const expiresAt = auth.authenticatedAt * 1000 + TEN_MINUTES;
  const userId = auth.user.id;
  const key = `auth:uts-guided:${createHash('sha256')
    .update(JSON.stringify([userId, auth.webSessionId, flowId ?? null]))
    .digest('hex')}`;
  return {
    userId,
    sessionId: auth.webSessionId,
    sessionPepper: auth.webSessionPepper ?? null,
    provider: legacy.provider,
    methodKey: legacy.methodKey,
    passkeyId: previousProof?.passkeyId,
    proofAuthority: previousProof?.authority,
    workos: legacy.workos,
    expiresAt,
    authenticatedAt: auth.authenticatedAt * 1000,
    email: getDeliveredEmailAddress(auth.user.google_user_email),
    key,
  };
}

async function review(context: Context, flow?: Flow, tx?: DrizzleTransaction) {
  return loadGuidedUtsAccountSnapshot(
    context.userId,
    {
      replacements: flow?.replacements ?? [],
      confirmedPrimaryEmail: flow?.confirmed ? context.email : undefined,
      workos: context.workos,
    },
    tx
  );
}

function canProveGuidedPasskey(context: Context, current: GuidedSnapshotAuthority): boolean {
  return (
    current.hasPasskeys &&
    (current.company
      ? context.provider === 'workos' &&
        context.methodKey !== undefined &&
        current.methodKeys.includes(context.methodKey)
      : context.provider === 'passkey')
  );
}

function strongest(context: Context, current: GuidedSnapshotAuthority, flow?: Flow): boolean {
  const now = Date.now();
  if (context.authenticatedAt > now || context.expiresAt <= now) return false;
  if (current.hasPasskeys) {
    const proved = context.passkeyId ?? flow?.provedPasskeyId;
    return (
      canProveGuidedPasskey(context, current) &&
      proved !== undefined &&
      current.passkeyIds.includes(proved)
    );
  }
  if (current.company && context.provider !== 'workos') return false;
  return context.methodKey !== undefined && current.methodKeys.includes(context.methodKey);
}

function selectionKey(
  context: Context,
  current: GuidedSnapshotAuthority,
  pending: { provider: Provider; oldSubject: string }
) {
  return createHash('sha256')
    .update(
      JSON.stringify([context.key, current.fingerprint, pending.provider, pending.oldSubject])
    )
    .digest('hex');
}

function active(
  review: GuidedSnapshotReview
): review is Extract<GuidedSnapshotReview, { outcome: 'snapshot' | 'guided' }> {
  return review.outcome === 'guided' || review.outcome === 'snapshot';
}

async function open(flowId?: string) {
  const context = await readContext(flowId);
  if (!context) return null;
  if (context.expiresAt <= Date.now())
    return { context, account: await review(context), flow: undefined };
  const redis = await getRedisClient();
  let raw = await redis.get<string>(context.key);
  let flow: Flow | undefined;
  if (raw !== null) {
    try {
      flow = flowSchema.safeParse(JSON.parse(raw)).data;
    } catch {
      return null;
    }
    if (!flow || flow.expiresAt <= Date.now() || flow.expiresAt !== context.expiresAt) return null;
  }
  // Only restart unbound work before import can have been dispatched.
  if (flow && !flow.done && !flow.importing) {
    if (flow.replacements.some(replacement => !replacement.intentId)) {
      flow = { ...flow, replacements: [], claimedAttemptId: undefined, attempt: undefined };
    } else if (flow.attempt && !flow.attempt.importBound) {
      flow = { ...flow, attempt: undefined };
    }
  }
  let account = await review(context, flow);
  if (
    flow &&
    !flow.importing &&
    (!active(account) || account.current.fingerprint !== flow.fingerprint)
  ) {
    flow = undefined;
    account = await review(context);
  }
  const save = async (next: Flow) => {
    const ttl = next.expiresAt - Date.now();
    if (ttl <= 0) return false;
    const nextRaw = JSON.stringify(next);
    const stored = await redis.eval(compareAndSet, [context.key], [raw ?? '', nextRaw, ttl]);
    if (stored !== 1) return false;
    raw = nextRaw;
    return true;
  };
  return { context, account, flow, save };
}

type GuidedScreen =
  | {
      kind:
        | 'previous'
        | 'another'
        | 'company'
        | 'company-help'
        | 'passkey'
        | 'confirm'
        | 'ready'
        | 'unavailable'
        | 'settling';
    }
  | { kind: 'code' }
  | {
      kind: 'reconnect';
      provider: Provider;
      otherPending: number;
      hasAttempt: boolean;
      selection: string;
    }
  | { kind: 'passkey-proof'; companySelection?: string; canRestartProvider: boolean }
  | { kind: 'complete'; provider?: Provider; destination?: string };

export async function getGuidedMigrationScreen(
  flowId?: string
): Promise<GuidedScreen & { skipDestination?: string }> {
  const opened = await open(flowId).catch(() => 'unavailable' as const);
  if (opened === 'unavailable') return { kind: 'unavailable' };
  if (!opened) return { kind: 'previous' };
  const screen = guidedScreen(opened);
  if (flowId || screen.kind === 'complete') return screen;
  const skipDestination =
    opened.flow?.destination ??
    (await readGuidedWebDestination(opened.context.userId).catch(() => undefined));
  return skipDestination ? { ...screen, skipDestination } : screen;
}

function guidedScreen({
  context,
  account,
  flow,
}: {
  context: Context;
  account: GuidedSnapshotReview;
  flow?: Flow;
}): GuidedScreen {
  if (flow?.importing) return { kind: 'settling' };
  if (account.outcome === 'company')
    return {
      kind:
        account.status === 'required' && context.provider !== 'workos' ? 'company' : 'company-help',
    };
  if (account.outcome === 'passkey_review') return { kind: 'passkey' };
  if (flow?.attempt?.state.phase === 'claiming') return { kind: 'settling' };
  if (
    active(account) &&
    canProveGuidedPasskey(context, account.current) &&
    !strongest(context, account.current, flow)
  ) {
    const pending = account.outcome === 'guided' ? account.pending[0] : undefined;
    return {
      kind: 'passkey-proof',
      canRestartProvider: pending?.provider === 'workos' && flow?.attempt !== undefined,
      companySelection:
        pending?.provider === 'workos' && !flow?.attempt
          ? selectionKey(context, account.current, pending)
          : undefined,
    };
  }
  if (!active(account) || !strongest(context, account.current, flow))
    return { kind: active(account) && account.current.company ? 'company-help' : 'another' };
  if (flow?.done)
    return {
      kind: 'complete',
      provider: flow.replacements.at(-1)?.provider,
      destination: flow.destination,
    };
  const pending = account.outcome === 'guided' ? account.pending : [];
  const selected = pending[0];
  if (!flow?.confirmed && (selected || flow?.replacements.length || account.current.needsMailbox)) {
    return { kind: flow?.challengeId ? 'code' : 'confirm' };
  }
  return selected
    ? {
        kind: 'reconnect',
        provider: selected.provider,
        otherPending: pending.length - 1,
        hasAttempt: flow?.attempt !== undefined,
        selection: selectionKey(context, account.current, selected),
      }
    : { kind: 'ready' };
}

export async function shouldGuideLegacySignIn(userId: string, destination: string) {
  if (guidedMigrationEnvironment() === null) return false;
  try {
    const target = safeGuidedWebDestination(destination);
    if (!target) return false;
    const opened = await open();
    if (
      !opened?.save ||
      opened.context.userId !== userId ||
      (opened.account.outcome !== 'guided' &&
        opened.account.outcome !== 'passkey_review' &&
        !(opened.account.outcome === 'company' && opened.account.status === 'required'))
    )
      return false;
    const connection = guidedUtsConnection();
    if (
      !connection ||
      (await createUtsAccountOperator(connection).readGuidedImportStatus(userId))?.imported !==
        false
    )
      return false;
    const original = await readGuidedWebDestination(userId);
    if (!original) await storeGuidedWebDestination(userId, target);
    if (!active(opened.account)) return true;
    if (opened.flow) return true;
    return await opened.save({
      id: randomUUID(),
      expiresAt: opened.context.expiresAt,
      fingerprint: opened.account.current.fingerprint,
      confirmed: false,
      replacements: [],
      destination: original ?? target,
    });
  } catch {
    return false;
  }
}

export const guidedAction = z.discriminatedUnion('action', [
  z.object({ action: z.literal('send') }),
  z.object({ action: z.literal('verify'), code: z.string().regex(/^\d{6}$/) }),
  z.object({ action: z.literal('start'), selection: z.string().regex(/^[a-f0-9]{64}$/) }),
  z.object({ action: z.literal('cancel') }),
  z.object({
    action: z.literal('claim'),
    completionToken: GuidedClaimRequestSchema.shape.completion_token,
  }),
  z.object({ action: z.literal('finish') }),
  z.object({
    action: z.literal('retry'),
    completionToken: GuidedClaimRequestSchema.shape.completion_token.optional(),
  }),
  z.object({ action: z.literal('resume') }),
  z.object({ action: z.literal('passkey-options') }),
  z.object({
    action: z.literal('passkey-verify'),
    challengeId: z.uuid(),
    assertion: authenticationResponseSchema,
  }),
]);
export type GuidedResult =
  | {
      kind:
        | 'view'
        | 'another-method'
        | 'failed'
        | 'invalid-code'
        | 'timed-out'
        | 'conflict'
        | 'company-help'
        | 'settling';
    }
  | { kind: 'launch'; url: string; token: string }
  | {
      kind: 'resume';
      intentId: string;
      token: string;
      /** The Web app's own interrupted authorization, carried to the proved account's session. */
      webSignIn?: {
        state: string;
        owner: { userId: string; proof?: { binding: string; generation: string } };
      };
    }
  | {
      kind: 'passkey-options';
      challengeId: string;
      options: PublicKeyCredentialRequestOptionsJSON;
    };

export async function handleGuidedMigrationAction(
  action: z.infer<typeof guidedAction>,
  flowId?: string
): Promise<GuidedResult> {
  const opened = await open(flowId);
  if (!opened?.save) return { kind: 'another-method' };
  const { context, account, save } = opened;
  if (
    opened.flow?.importing &&
    (action.action !== 'retry' ||
      !active(account) ||
      account.current.fingerprint !== opened.flow.fingerprint ||
      !strongest(context, account.current, opened.flow))
  )
    return { kind: 'settling' };
  if (!active(account))
    return { kind: account.outcome === 'identity_taken' ? 'conflict' : 'another-method' };
  const pending = account.outcome === 'guided' ? account.pending[0] : undefined;
  let flow: Flow = opened.flow ?? {
    id: randomUUID(),
    fingerprint: account.current.fingerprint,
    expiresAt: context.expiresAt,
    confirmed: false,
    replacements: [],
    destination: flowId ? undefined : await readGuidedWebDestination(context.userId),
  };
  const companyFirst = Boolean(
    account.current.company &&
    context.provider === 'workos' &&
    context.methodKey &&
    account.current.methodKeys.includes(context.methodKey) &&
    pending?.provider === 'workos' &&
    (action.action === 'start' ||
      action.action === 'cancel' ||
      action.action === 'claim' ||
      (action.action === 'retry' &&
        flow.attempt &&
        (action.completionToken !== undefined || flow.attempt.state.phase === 'claiming')))
  );
  if (action.action === 'passkey-options' || action.action === 'passkey-verify') {
    if (!canProveGuidedPasskey(context, account.current)) return { kind: 'another-method' };
    if (action.action === 'passkey-options') {
      const { options, challengeId } = await createGuidedPasskeyOptions();
      return (await save({ ...flow, passkeyChallengeId: challengeId }))
        ? { kind: 'passkey-options', challengeId, options }
        : { kind: 'settling' };
    }
    if (action.challengeId !== flow.passkeyChallengeId || !NEXTAUTH_URL) return { kind: 'failed' };
    const owner = await verifyGuidedPasskey(
      action.challengeId,
      action.assertion,
      new URL(NEXTAUTH_URL).origin,
      context.userId
    ).catch(error => {
      if (error instanceof PasskeyVerificationError) return null;
      throw error;
    });
    if (!owner || !account.current.passkeyIds.includes(owner)) return { kind: 'failed' };
    return {
      kind: (await save({ ...flow, provedPasskeyId: owner, passkeyChallengeId: undefined }))
        ? 'view'
        : 'settling',
    };
  }
  if (!strongest(context, account.current, flow) && !companyFirst)
    return { kind: 'another-method' };
  if (flow.done) {
    if (action.action !== 'resume') return { kind: action.action === 'claim' ? 'failed' : 'view' };
    if (!flowId || account.current.fingerprint !== flow.fingerprint) return { kind: 'failed' };
    const resumeToken = flow.resumeToken ?? randomBytes(32).toString('base64url');
    if (!flow.resumeToken && !(await save({ ...flow, resumeToken }))) return { kind: 'settling' };
    const intentId = flow.claimedAttemptId ?? flow.id;
    const prepared = await prepareGuidedResume({
      flow_id: flowId,
      intent_id: intentId,
      app_user_id: context.userId,
      resume_token: resumeToken,
      kind: flow.claimedAttemptId ? 'provider' : 'mailbox',
    });
    if (prepared?.status === 'prepared') {
      return {
        kind: 'resume',
        intentId,
        token: resumeToken,
        ...(prepared.web_authorization_state === undefined
          ? {}
          : {
              webSignIn: {
                state: prepared.web_authorization_state,
                owner: { userId: context.userId, proof: context.proofAuthority },
              },
            }),
      };
    }
    return { kind: prepared?.status === 'denied' ? 'failed' : 'settling' };
  }
  if (action.action === 'resume') return { kind: 'failed' };
  if (action.action === 'cancel') {
    if (!flow.attempt || flow.attempt.state.phase === 'claiming') return { kind: 'failed' };
    return { kind: (await save({ ...flow, attempt: undefined })) ? 'view' : 'failed' };
  }
  if (action.action === 'send' || action.action === 'verify') {
    if (
      flow.confirmed ||
      (!pending && flow.replacements.length === 0 && !account.current.needsMailbox)
    )
      return { kind: 'failed' };
    const binding: SignInMethodChangeCodeBinding = {
      userId: context.userId,
      email: account.current.primaryEmail,
      provider: 'email',
      webSessionId: context.sessionId,
      change: 'guided_account_migration',
      migrationIntentId: flow.id,
    };
    if (action.action === 'verify') {
      if (!flow.challengeId) return { kind: 'timed-out' };
      const verified = await consumeSignInMethodChangeCode(binding, action.code, flow.challengeId);
      if (verified !== 'ok') return { kind: 'invalid-code' };
      return { kind: (await save({ ...flow, confirmed: true })) ? 'view' : 'failed' };
    }
    const created = await createSignInMethodChangeCode(binding);
    if (created.status !== 'created') return { kind: 'invalid-code' };
    if (!(await save({ ...flow, challengeId: created.challengeId }))) {
      await deleteSignInMethodChangeCode(created.challengeId);
      return { kind: 'failed' };
    }
    let delivered = false;
    try {
      delivered = (await sendSignInCodeEmail(binding.email, created.code)).sent;
    } finally {
      if (!delivered) {
        await deleteSignInMethodChangeCode(created.challengeId);
        await save({ ...flow, challengeId: undefined });
      }
    }
    return { kind: delivered ? 'view' : 'failed' };
  }
  if (action.action === 'start') {
    if (
      !pending ||
      (!flow.confirmed && !companyFirst) ||
      flow.attempt ||
      action.selection !== selectionKey(context, account.current, pending)
    )
      return { kind: 'failed' };
    const attempt = { ...pending, id: randomUUID(), importBound: true as const };
    if (!(await save({ ...flow, attempt: { ...attempt, state: { phase: 'starting' } } })))
      return { kind: 'failed' };
    const started = await startGuidedProvider(
      attempt.id,
      attempt.provider,
      flow.expiresAt,
      account.current.company,
      flowId,
      {
        app_user_id: context.userId,
        web_flow_id: flow.id,
        legacy_provider_subject: attempt.oldSubject,
      }
    );
    if (!started) {
      await save({ ...flow, attempt: undefined });
      return { kind: attempt.provider === 'workos' ? 'company-help' : 'failed' };
    }
    if (
      !(await save({
        ...flow,
        attempt: {
          ...attempt,
          state: {
            phase: 'launched',
            registration: started.registration,
            workosConnectionId: started.workos_connection_id,
          },
        },
      }))
    )
      return { kind: 'failed' };
    return { kind: 'launch', url: started.launch_url, token: started.launch_token };
  }
  if (
    action.action === 'claim' ||
    (action.action === 'retry' &&
      flow.attempt &&
      (action.completionToken !== undefined || flow.attempt.state.phase === 'claiming'))
  ) {
    const attempt = flow.attempt;
    if (
      !attempt ||
      !attempt.importBound ||
      attempt.state.phase === 'starting' ||
      (!flow.confirmed && !companyFirst) ||
      pending?.provider !== attempt.provider ||
      pending.oldSubject !== attempt.oldSubject
    )
      return { kind: 'failed' };
    const completionToken =
      action.completionToken ??
      (action.action === 'retry' ? attempt.state.completionToken : undefined);
    if (
      !completionToken ||
      (attempt.state.completionToken && attempt.state.completionToken !== completionToken)
    )
      return { kind: 'failed' };
    if (
      attempt.state.phase === 'launched' &&
      !(await save({
        ...flow,
        attempt: { ...attempt, state: { ...attempt.state, phase: 'claiming', completionToken } },
      }))
    )
      return { kind: 'settling' };
    const observation = await claimGuidedProvider(attempt.id, completionToken);
    if (!observation || observation.status === 'unavailable' || observation.status === 'pending')
      return { kind: 'settling' };
    if (
      observation?.status !== 'verified' ||
      observation.provider !== attempt.provider ||
      observation.registration !== attempt.state.registration ||
      (attempt.provider === 'workos' &&
        (!account.current.company ||
          !attempt.state.workosConnectionId ||
          observation.workos_connection_id !== attempt.state.workosConnectionId ||
          observation.workos_organization_id !== account.current.company.workosOrganizationId))
    ) {
      await save({
        ...flow,
        attempt:
          observation?.status === 'denied' || observation?.status === 'verified'
            ? undefined
            : {
                ...attempt,
                state: { ...attempt.state, phase: 'launched', completionToken: undefined },
              },
      });
      return { kind: 'failed' };
    }
    flow = {
      ...flow,
      attempt: undefined,
      claimedAttemptId: attempt.id,
      replacements: [
        ...flow.replacements,
        {
          intentId: attempt.id,
          provider: attempt.provider,
          oldSubject: attempt.oldSubject,
          subject: observation.subject,
          issuer: observation.issuer,
          registration: observation.registration,
          workosConnectionId: attempt.state.workosConnectionId,
          workosOrganizationId: observation.workos_organization_id,
        },
      ],
    };
    const fresh = await readContext(flowId);
    if (!fresh || fresh.key !== context.key) return { kind: 'failed' };
    const afterClaim = await review(fresh, flow);
    if (afterClaim.outcome === 'identity_taken') {
      const replacements = flow.replacements.slice(0, -1);
      await save({ ...flow, replacements, claimedAttemptId: replacements.at(-1)?.intentId });
      return { kind: 'conflict' };
    }
    if (
      !active(afterClaim) ||
      afterClaim.current.fingerprint !== flow.fingerprint ||
      (!strongest(fresh, afterClaim.current, flow) && !companyFirst)
    )
      return { kind: 'failed' };
    if (!(await save(flow))) return { kind: 'settling' };
    if (
      afterClaim.outcome === 'guided' ||
      !flow.confirmed ||
      !strongest(fresh, afterClaim.current, flow)
    )
      return { kind: 'view' };
  }
  if (flow.attempt) return { kind: 'failed' };
  const attempts: GuidedImportEvidence['attempts'] = [];
  for (const replacement of flow.replacements) {
    if (!replacement.intentId) return { kind: flow.importing ? 'settling' : 'another-method' };
    attempts.push({
      intent_id: replacement.intentId,
      provider: replacement.provider,
      legacy_provider_subject: replacement.oldSubject,
      registration: replacement.registration,
      issuer: replacement.issuer,
    });
  }
  const fresh = await readContext(flowId);
  if (!fresh || fresh.key !== context.key) return { kind: 'failed' };
  const connection = guidedUtsConnection();
  if (!connection || (!flow.importing && !(await save({ ...flow, importing: true }))))
    return { kind: 'settling' };
  const snapshot = await reserveGuidedSubjects(
    fresh.userId,
    flow.id,
    flow.replacements,
    fresh.sessionPepper,
    async tx => {
      const final = await review(fresh, flow, tx);
      if (final.outcome === 'identity_taken') return 'conflict';
      if (
        final.outcome !== 'snapshot' ||
        final.current.fingerprint !== flow.fingerprint ||
        !strongest(fresh, final.current, flow) ||
        (flow.replacements.length > 0 && !flow.confirmed)
      )
        return 'stale';
      const hasExactAliases = flow.replacements.every(replacement =>
        final.snapshot.verified_identities.some(
          identity =>
            identity.provider === replacement.provider &&
            identity.provider_subject === replacement.subject &&
            identity.legacy_provider_subject === replacement.oldSubject &&
            (replacement.provider !== 'workos' ||
              identity.workos_connection_id === replacement.workosConnectionId)
        )
      );
      return hasExactAliases ? final.snapshot : 'stale';
    }
  );
  if (snapshot === 'conflict' || snapshot === 'stale') {
    if (flow.importing) return { kind: 'settling' };
    if (!(await save({ ...flow, importing: false }))) return { kind: 'settling' };
    return { kind: snapshot === 'conflict' ? 'conflict' : 'another-method' };
  }
  if (snapshot === 'held') return { kind: 'settling' };
  const exactReplay = guidedImportReplayMode(
    snapshot,
    flow.replacements.length > 0,
    flow.confirmed && fresh.email === snapshot.primary_email
  );
  if (flow.importing && attempts.length > 0 && !flow.replayingImport) {
    if (!(await save({ ...flow, replayingImport: true }))) return { kind: 'settling' };
  }
  const result = await createUtsAccountOperator(connection).importAccount(snapshot, {
    exactReplay,
    guidedImport: attempts.length > 0 ? { web_flow_id: flow.id, attempts } : undefined,
  });
  const done =
    (result.outcome === 'imported' && exactReplay !== UTS_EXACT_MAILBOX_REPLAY) ||
    (exactReplay !== undefined &&
      (result.outcome === 'imported' || result.outcome === 'already_imported') &&
      result.replay_attestation === exactReplay);
  // A later negative result does not establish that the first delivery did not apply.
  if (flow.importing && flow.replacements.length > 0 && !done) return { kind: 'settling' };
  if (flow.replacements.length > 0) {
    await settleGuidedSubjectReservation(
      context.userId,
      flow.id,
      done
        ? 'confirmed'
        : result.outcome === 'unsupported_snapshot'
          ? 'not_dispatched'
          : 'quarantined'
    );
  }
  if (
    result.outcome === 'unavailable' ||
    result.outcome === 'retry_later' ||
    ((result.outcome === 'already_imported' || result.outcome === 'imported') && !done)
  )
    return { kind: 'settling' };
  if (!(await save({ ...flow, importing: false, replayingImport: undefined, done })))
    return { kind: 'settling' };
  if (done) return { kind: 'view' };
  if (
    result.outcome === 'refused' &&
    (result.error === 'identity_taken' || result.error === 'email_taken')
  )
    return { kind: 'conflict' };
  return { kind: 'failed' };
}
