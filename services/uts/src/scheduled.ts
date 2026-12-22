import { plainRpcResult } from '@kilocode/uts-contracts';
import { stubRetryForDeadline, withCallScope } from '@kilocode/worker-utils';
import { errorFields, runMaintenance, step } from './audit/maintenance';
import { AUDIT_SHARD_COUNT } from './audit/relay';
import { type WaitUntil, withIdentityStore } from './db/client';
import { getAuditRelayStub, getLoginRotationStub, KEY_SET_SHARD_COUNT } from './dos/stubs';
import { readConfig, type Env, type UtsConfig } from './env';
import { identityStoreBinding } from './grants/binding';
import { retainNotices, sweepNotices } from './notices/dispatch';
import { type NoticesAccess, noticesAccess } from './notices/store';
import {
  type BackchannelLogoutOutboxAccess,
  backchannelLogoutOutboxAccess,
  sweepBackchannelLogouts,
} from './oauth/backchannel-logout-outbox';
import { readUtsSecrets } from './secrets';
import { logoutTokenSignerAccess } from './token/mint';
import { noticeEmailTransport, platformFetch } from './signin/email/delivery';
import { type MailSettings, logMisconfigured, mailSettingsFor } from './signin/providers/config';
import { KEY_SET_ACTIVE_SHARD_COUNT, readKeySetShard } from './signer-keys';

/** Bounds each audit relay shard's startup RPC so one stalled shard cannot starve the cron. */
export const AUDIT_RELAY_START_DEADLINE_MS = 5_000;

/** Arms each shard's relay object; logs `uts.audit_relay.not_started` for one that failed or refused. */
export async function startRelays(env: Env, config: UtsConfig): Promise<void> {
  const shards = Array.from({ length: AUDIT_SHARD_COUNT }, (_, shard) => shard);
  const results = await Promise.allSettled(
    shards.map(shard => {
      const deadlineAt = Date.now() + AUDIT_RELAY_START_DEADLINE_MS;
      return withCallScope({ deadlineAt }, () =>
        getAuditRelayStub(env, config, shard, {
          retry: stubRetryForDeadline(deadlineAt),
        }).ensureStarted()
      );
    })
  );
  results.forEach((result, shard) => {
    if (result.status === 'rejected' || !result.value) {
      console.error(
        JSON.stringify({
          event: 'uts.audit_relay.not_started',
          shard,
          ...(result.status === 'rejected' ? errorFields(result.reason) : { error: 'refused' }),
        })
      );
    }
  });
}

/**
 * The cron's notice step. Mail `off`: the sweep settles email as `not_configured`. Mail `on`: it
 * sends through Mailgun. Mail `misconfigured` (a deploy error) or `unavailable` (no usable STS
 * bundle): the step claims nothing and only runs retention, because a round now would settle every
 * due notice's email as `not_configured` for good; the notices stay pending and go out once the
 * settings are fixed or the bundle is back, within their 24 hours. Push has no deployed provider
 * yet, so it waits with them and then settles as `not_configured`.
 */
export async function noticeStep(
  mail: MailSettings,
  notices: NoticesAccess,
  fetcher: typeof fetch
): Promise<void> {
  if (mail.status === 'misconfigured' || mail.status === 'unavailable') {
    if (mail.status === 'misconfigured') logMisconfigured('notice_email', mail.missing);
    await retainNotices(notices);
    return;
  }
  await sweepNotices({
    notices,
    transports: { push: null, email: noticeEmailTransport(mail, fetcher) },
    now: () => new Date(),
  });
}

/**
 * The cron's OIDC OP Back-Channel Logout outbox step: claims due pending rows across all
 * session/grant/consent/SSF revocations, signs and delivers `logout+jwt` tokens with backoff
 * retries, and prunes aged completed rows.
 */
export async function backchannelLogoutStep(
  env: Env,
  config: UtsConfig,
  outbox: BackchannelLogoutOutboxAccess,
  fetcher: typeof fetch,
  context: ExecutionContext
): Promise<void> {
  await sweepBackchannelLogouts({
    outbox,
    config,
    signLogoutToken: logoutTokenSignerAccess(env, config, context),
    fetchImpl: fetcher,
    prune: true,
  });
}

/** Bounds the login rotation RPC so a stalled rotation object cannot hang the scheduled invocation. */
export const LOGIN_ROTATION_DEADLINE_MS = 30_000;

/**
 * The cron's login rotation step (design 5.2): one call to the rotation object, which runs at most
 * one cycle's next transitions and returns. The object itself refuses a second run in parallel.
 * Nothing is called while `LOGIN_ROTATION` is not `on`.
 */
export async function loginRotationStep(env: Env, config: UtsConfig): Promise<void> {
  if (config.loginRotation.status === 'off') return;
  const deadlineAt = Date.now() + LOGIN_ROTATION_DEADLINE_MS;
  const retry = stubRetryForDeadline(deadlineAt);
  const result = await withCallScope({ deadlineAt }, () =>
    plainRpcResult(getLoginRotationStub(env, config, { retry }).run())
  );
  const fields = { event: 'uts.login_rotation.run', ...result };
  if (result.status === 'misconfigured') console.error(JSON.stringify(fields));
  else console.log(JSON.stringify(fields));
}

/**
 * The parked key-set shard the top of this hour refreshes, or null outside the top of an hour.
 * Isolates concentrate on cohort shards 0-1 (`KEY_SET_ACTIVE_SHARD_COUNT`); this rotation gives
 * each parked shard 2-7 one refresh per 6 hours, keeping every shard's stored held keys inside
 * the 24-hour fallback window without steady-state reads.
 */
export function parkedKeySetShardForMinute(nowMs: number): number | null {
  if (Math.floor(nowMs / 60_000) % 60 !== 0) return null;
  return (
    KEY_SET_ACTIVE_SHARD_COUNT +
    (Math.floor(nowMs / 3_600_000) % (KEY_SET_SHARD_COUNT - KEY_SET_ACTIVE_SHARD_COUNT))
  );
}

/**
 * Refreshes the parked shard due for `scheduledTimeMs`, if any; a no-op in every other minute.
 * Reuses `readKeySetShard` for its bounded RPC deadline, disposal, and misconfigured logging.
 */
export async function refreshParkedKeySetShard(
  env: Env,
  config: UtsConfig,
  scheduledTimeMs: number
): Promise<void> {
  const shard = parkedKeySetShardForMinute(scheduledTimeMs);
  if (shard === null) return;
  await readKeySetShard(env, config, shard);
}

/**
 * The minute cron runs every maintenance step on one connection; 60 s keeps partition DDL and row
 * batches from being cut off by the request path's 15 s operation deadline.
 */
export const MAINTENANCE_DEADLINE_MS = 60_000;

/** Runs one cron run's identity-store maintenance on its own connection within that deadline. */
export function runScheduledMaintenance(
  connectionString: string,
  context: WaitUntil
): Promise<void> {
  return withIdentityStore(connectionString, context, store => runMaintenance(store), {
    operationDeadlineMillis: MAINTENANCE_DEADLINE_MS,
  });
}

/**
 * The minute cron: keeps the 8 shard relays running and refreshes one parked key-set shard at the
 * top of each hour (keyed by `controller.scheduledTime`, so slow maintenance or late dispatch
 * never skips a shard); on one connection ends long transactions, maintains audit partitions,
 * OAuth rows and sign-in rows, and raises the relay-lag alert (`src/audit/maintenance.ts`); then
 * runs the notice step (`noticeStep`), whose claim and finish statements open their own
 * connections (`src/notices/dispatch.ts`), and the login rotation step (`loginRotationStep`),
 * which is off unless the environment turns it on. Nothing runs until the environment binds its
 * identity store. Every statement is its own transaction, and each step logs its own failure.
 */
export async function scheduled(
  controller: ScheduledController,
  env: Env,
  context: ExecutionContext
): Promise<void> {
  const config = readConfig(env);
  const binding = identityStoreBinding(env);
  if (binding.kind === 'unprovisioned') return;
  const scheduledTimeMs = Number.isFinite(controller.scheduledTime)
    ? controller.scheduledTime
    : Date.now();
  await startRelays(env, config);
  await step('keyset_parked_shard', () => refreshParkedKeySetShard(env, config, scheduledTimeMs));
  await step('connect', () => runScheduledMaintenance(binding.connectionString, context));
  await step('notices', async () =>
    noticeStep(
      await mailSettingsFor(env, () => readUtsSecrets(env, config, context), config),
      noticesAccess(binding.connectionString, context),
      platformFetch
    )
  );
  await step('backchannel_logouts', () =>
    backchannelLogoutStep(
      env,
      config,
      backchannelLogoutOutboxAccess(binding.connectionString, context),
      platformFetch,
      context
    )
  );
  await step('login_rotation', () => loginRotationStep(env, config));
}
