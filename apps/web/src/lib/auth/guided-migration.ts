import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  createUtsAccountOperator,
  GuidedClaimRequestSchema,
  UtsGuidedProviderSchema,
  type UtsGuidedProvider as Provider,
} from '@kilocode/uts-contracts';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import { sendSignInCodeEmail } from '@kilocode/web-shared/lib/email';
import { getDeliveredEmailAddress } from '@kilocode/web-shared/lib/email-address';
import { readLegacyMigrationSession } from '@kilocode/web-shared/lib/user/server';
import {
  loadGuidedUtsAccountSnapshot,
  type GuidedSnapshotReview,
  type GuidedSnapshotAuthority,
} from '@kilocode/web-shared/lib/uts-bff/account-snapshot';
import type { GuidedWorkosBinding } from '@kilocode/web-shared/lib/uts-bff/guided-method-key';
import {
  consumeSignInMethodChangeCode,
  createSignInMethodChangeCode,
  deleteSignInMethodChangeCode,
  type SignInMethodChangeCodeBinding,
} from './sign-in-method-change-email-code';
import {
  claimGuidedProvider,
  guidedUtsConnection,
  startGuidedProvider,
} from './guided-migration-client';
import { guidedMigrationEnvironment } from './guided-migration-config';

const TEN_MINUTES = 600_000;
const replacementSchema = z.object({
  provider: UtsGuidedProviderSchema,
  oldSubject: z.string().min(1),
  subject: z.string().min(1).max(512),
  workosConnectionId: z.string().min(1).max(255).optional(),
});
const registration = z.string().min(1).max(512);
const activeSchema = z.discriminatedUnion('phase', [
  z.object({ phase: z.literal('starting') }),
  z.object({
    phase: z.enum(['launched', 'claiming']),
    registration,
    workosConnectionId: z.string().min(1).max(255).optional(),
  }),
]);
const flowSchema = z.object({
  id: z.uuid(),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  expiresAt: z.number().int(),
  confirmed: z.boolean(),
  challengeId: z.uuid().optional(),
  replacements: z.array(replacementSchema).max(32),
  attempt: z
    .object({
      id: z.uuid(),
      provider: UtsGuidedProviderSchema,
      oldSubject: z.string().min(1),
      state: activeSchema,
    })
    .optional(),
  importing: z.boolean().optional(),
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
  workos?: GuidedWorkosBinding;
  authenticatedAt: number;
  email: string;
  key: string;
};

async function readContext(): Promise<Context | null> {
  if (guidedMigrationEnvironment() === null) return null;
  const legacy = await readLegacyMigrationSession();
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
    .update(JSON.stringify([userId, auth.webSessionId]))
    .digest('hex')}`;
  return {
    userId,
    sessionId: auth.webSessionId,
    provider: legacy.provider,
    methodKey: legacy.methodKey,
    workos: legacy.workos,
    expiresAt,
    authenticatedAt: auth.authenticatedAt * 1000,
    email: getDeliveredEmailAddress(auth.user.google_user_email),
    key,
  };
}

async function review(context: Context, flow?: Flow) {
  return loadGuidedUtsAccountSnapshot(context.userId, {
    replacements: flow?.replacements ?? [],
    confirmedPrimaryEmail: flow?.confirmed ? context.email : undefined,
    workos: context.workos,
  });
}

function strongest(context: Context, current: GuidedSnapshotAuthority): boolean {
  const now = Date.now();
  if (context.authenticatedAt > now || context.expiresAt <= now) return false;
  if (current.hasPasskeys) return context.provider === 'passkey';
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

async function open() {
  const context = await readContext();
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
  let account = await review(context, flow);
  if (flow && (!active(account) || account.current.fingerprint !== flow.fingerprint)) {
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

export type GuidedMigrationScreen =
  | {
      kind:
        | 'previous'
        | 'another'
        | 'company'
        | 'company-help'
        | 'passkey'
        | 'confirm'
        | 'ready'
        | 'unavailable';
    }
  | { kind: 'code' }
  | {
      kind: 'reconnect';
      provider: Provider;
      otherPending: number;
      hasAttempt: boolean;
      selection: string;
    }
  | { kind: 'complete'; provider?: Provider };

export async function getGuidedMigrationScreen(): Promise<GuidedMigrationScreen> {
  const opened = await open().catch(() => 'unavailable' as const);
  if (opened === 'unavailable') return { kind: 'unavailable' };
  if (!opened) return { kind: 'previous' };
  const { context, account, flow } = opened;
  if (account.outcome === 'company')
    return {
      kind:
        account.status === 'required' && context.provider !== 'workos' ? 'company' : 'company-help',
    };
  if (account.outcome === 'passkey_review') return { kind: 'passkey' };
  if (!active(account) || !strongest(context, account.current))
    return { kind: active(account) && account.current.company ? 'company-help' : 'another' };
  if (flow?.done) return { kind: 'complete', provider: flow.replacements.at(-1)?.provider };
  const pending = account.outcome === 'guided' ? account.pending : [];
  const selected = pending[0];
  if (!flow?.confirmed && (selected || account.current.needsMailbox)) {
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

export async function shouldGuideLegacySignIn(userId: string) {
  if (guidedMigrationEnvironment() === null) return false;
  try {
    const context = await readContext();
    if (!context || context.userId !== userId || context.expiresAt <= Date.now()) return false;
    const account = await review(context);
    return account.outcome !== 'snapshot' && account.outcome !== 'no_available_account';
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
        | 'company-help';
    }
  | { kind: 'launch'; url: string; token: string };

export async function handleGuidedMigrationAction(
  action: z.infer<typeof guidedAction>
): Promise<GuidedResult> {
  const opened = await open();
  if (!opened?.save) return { kind: 'another-method' };
  const { context, account, save } = opened;
  if (!active(account) || !strongest(context, account.current)) return { kind: 'another-method' };
  const pending = account.outcome === 'guided' ? account.pending[0] : undefined;
  let flow: Flow = opened.flow ?? {
    id: randomUUID(),
    fingerprint: account.current.fingerprint,
    expiresAt: context.expiresAt,
    confirmed: false,
    replacements: [],
  };
  if (flow.done) return action.action === 'claim' ? { kind: 'failed' } : { kind: 'view' };
  if (flow.importing) return { kind: 'failed' };
  if (action.action === 'cancel') {
    if (flow.attempt?.state.phase !== 'launched') return { kind: 'failed' };
    return { kind: (await save({ ...flow, attempt: undefined })) ? 'view' : 'failed' };
  }
  if (action.action === 'send' || action.action === 'verify') {
    if (flow.confirmed || (!pending && !account.current.needsMailbox)) return { kind: 'failed' };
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
      !flow.confirmed ||
      flow.attempt ||
      action.selection !== selectionKey(context, account.current, pending)
    )
      return { kind: 'failed' };
    const attempt = { ...pending, id: randomUUID() };
    if (!(await save({ ...flow, attempt: { ...attempt, state: { phase: 'starting' } } })))
      return { kind: 'failed' };
    const started = await startGuidedProvider(
      attempt.id,
      attempt.provider,
      flow.expiresAt,
      account.current.company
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
  if (action.action === 'claim') {
    const attempt = flow.attempt;
    if (
      !attempt ||
      attempt.state.phase !== 'launched' ||
      !flow.confirmed ||
      pending?.provider !== attempt.provider ||
      pending.oldSubject !== attempt.oldSubject
    )
      return { kind: 'failed' };
    if (
      !(await save({
        ...flow,
        attempt: { ...attempt, state: { ...attempt.state, phase: 'claiming' } },
      }))
    )
      return { kind: 'failed' };
    const observation = await claimGuidedProvider(attempt.id, action.completionToken);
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
            : attempt,
      });
      return { kind: 'failed' };
    }
    flow = {
      ...flow,
      attempt: undefined,
      replacements: [
        ...flow.replacements,
        {
          provider: attempt.provider,
          oldSubject: attempt.oldSubject,
          subject: observation.subject,
          workosConnectionId: attempt.state.workosConnectionId,
        },
      ],
    };
    const fresh = await readContext();
    if (!fresh || fresh.key !== context.key) return { kind: 'failed' };
    const afterClaim = await review(fresh, flow);
    if (
      !active(afterClaim) ||
      afterClaim.current.fingerprint !== flow.fingerprint ||
      !strongest(fresh, afterClaim.current)
    )
      return { kind: 'failed' };
    if (!(await save(flow))) return { kind: 'failed' };
    if (afterClaim.outcome === 'guided') return { kind: 'view' };
  }
  if (flow.attempt) return { kind: 'failed' };
  const fresh = await readContext();
  if (!fresh || fresh.key !== context.key) return { kind: 'failed' };
  const final = await review(fresh, flow);
  if (
    final.outcome !== 'snapshot' ||
    final.current.fingerprint !== flow.fingerprint ||
    !strongest(fresh, final.current) ||
    (flow.replacements.length > 0 && !flow.confirmed)
  )
    return { kind: 'failed' };
  const connection = guidedUtsConnection();
  if (!connection || !(await save({ ...flow, importing: true }))) return { kind: 'failed' };
  const result = await createUtsAccountOperator(connection).importAccount(final.snapshot);
  const done = result.outcome === 'imported' || result.outcome === 'already_imported';
  await save({ ...flow, done });
  if (done) return { kind: 'view' };
  if (
    result.outcome === 'refused' &&
    (result.error === 'identity_taken' || result.error === 'email_taken')
  )
    return { kind: 'conflict' };
  return { kind: 'failed' };
}
