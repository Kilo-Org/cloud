import { kilocode_users, type WorkerDb } from '@kilocode/db';
import { findKiloUserPepper } from '@kilocode/worker-utils/kilo-token-auth';
import { withTimeout } from '@kilocode/worker-utils';
import { isBlockedAccount } from '@kilocode/worker-utils/account-access';
import { inArray } from 'drizzle-orm';
import {
  ContainerAccountBlockedError,
  ContainerCapacityUnavailableError,
} from './container-concurrency.js';
import { getPgDb } from './db/pg.js';
import type { SandboxBillingInput } from './container-usage-context.js';
import type { Env } from './types.js';

type AccountIdentity = Pick<SandboxBillingInput, 'subject' | 'actor'>;

export type FreshAccountStatus = { exists: boolean; blocked: boolean };

/**
 * One attempt's fresh authoritative account reads, shared between the live admission gate and
 * the container account gate only for exact user identities. It holds no cross-attempt cache.
 */
export type AccountAdmissionContext = {
  read(userId: string): Promise<FreshAccountStatus>;
  /** The fresh result once it resolved, for choosing the established refusal mapping. */
  peek?(userId: string): FreshAccountStatus | undefined;
  /** Whether the latest read for the user failed as unavailable. */
  failed?(userId: string): boolean;
};

type AccountReader = (
  connectionString: string,
  userId: string
) => Promise<{ blocked: boolean } | null | undefined>;

export function createAccountAdmissionContext(
  env: Pick<Env, 'HYPERDRIVE'>,
  reader: AccountReader = findKiloUserPepper
): AccountAdmissionContext {
  const pending = new Map<string, Promise<FreshAccountStatus>>();
  const resolved = new Map<string, FreshAccountStatus>();
  const failed = new Set<string>();
  return {
    read(userId) {
      const existing = pending.get(userId);
      if (existing !== undefined) return existing;
      const call = Promise.resolve().then(() => reader(env.HYPERDRIVE.connectionString, userId));
      const next: Promise<FreshAccountStatus> = call.then(
        account => {
          const status: FreshAccountStatus =
            account === null || account === undefined
              ? { exists: false, blocked: false }
              : { exists: true, blocked: account.blocked === true };
          resolved.set(userId, status);
          failed.delete(userId);
          return status;
        },
        error => {
          failed.add(userId);
          pending.delete(userId);
          throw error;
        }
      );
      pending.set(userId, next);
      return next;
    },
    peek: userId => resolved.get(userId),
    failed: userId => failed.has(userId),
  };
}

/** The exact user identities an account admission check covers. */
export function containerAccountUserIds(input: AccountIdentity): string[] {
  const users = new Set<string>();
  if (input.actor.type === 'user') users.add(input.actor.id);
  if (input.subject.type === 'user') users.add(input.subject.id);
  return [...users];
}

/** Whether the container account gate applies to this billing identity. */
export function requiresContainerAccountAdmission(
  env: Pick<Env, 'CLOUD_AGENT_CONTAINER_CONCURRENCY_DISABLED'>,
  input: AccountIdentity
): boolean {
  if (env.CLOUD_AGENT_CONTAINER_CONCURRENCY_DISABLED === 'true') return false;
  if (input.actor.type === 'bot' && input.subject.type === 'org') return false;
  return true;
}

/** Capacity exemptions do not exempt an acting user or a personal payer from account blocks. */
export async function readContainerAccountBlocked(
  db: WorkerDb,
  input: AccountIdentity
): Promise<boolean> {
  const users = containerAccountUserIds(input);
  if (users.length === 0) return false;
  const rows = await db
    .select({
      id: kilocode_users.id,
      blocked_at: kilocode_users.blocked_at,
      blocked_reason: kilocode_users.blocked_reason,
    })
    .from(kilocode_users)
    .where(inArray(kilocode_users.id, users));
  return rows.length !== users.length || rows.some(row => isBlockedAccount(row));
}

async function retryAccountRead<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch {
    await new Promise(resolve => setTimeout(resolve, 250));
    return read();
  }
}

/** Retain main's bounded account admission independently of atomic meter capacity. */
export async function assertContainerAccountAvailable(
  env: Pick<Env, 'HYPERDRIVE' | 'CLOUD_AGENT_CONTAINER_CONCURRENCY_DISABLED'>,
  input: AccountIdentity,
  options?: {
    /** A fresh per-attempt account read shared with workspace admission. */
    accountAdmission?: AccountAdmissionContext;
    /** The personal user whose fresh admission result covers both actor and payer. */
    coveredPersonalUserId?: string;
  }
): Promise<void> {
  if (!requiresContainerAccountAdmission(env, input)) return;
  const sharedAdmission = options?.accountAdmission;
  const covered = options?.coveredPersonalUserId;
  const userIds = containerAccountUserIds(input);
  const coveredUserId =
    sharedAdmission !== undefined &&
    covered !== undefined &&
    userIds.length > 0 &&
    userIds.every(userId => userId === covered)
      ? covered
      : undefined;
  let blocked: boolean;
  try {
    blocked = await withTimeout(
      sharedAdmission !== undefined && coveredUserId !== undefined
        ? retryAccountRead(async () => {
            const status = await sharedAdmission.read(coveredUserId);
            return !status.exists || status.blocked;
          })
        : retryAccountRead(() => readContainerAccountBlocked(getPgDb(env), input)),
      10_000,
      'Container account admission timed out'
    );
  } catch {
    throw new ContainerCapacityUnavailableError();
  }
  if (blocked) throw new ContainerAccountBlockedError();
}
