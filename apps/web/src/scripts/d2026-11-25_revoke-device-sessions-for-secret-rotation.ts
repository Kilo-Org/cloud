/**
 * Secret-rotation step: revokes every live device session (mobile app and CLI
 * device-auth) with `revoked_reason = 'secret_rotation'`, so no device refresh
 * token can mint a new access token afterwards. Rotating NEXTAUTH_SECRET alone
 * does not end these sessions: refresh tokens are random values stored hashed
 * in `device_refresh_tokens` and do not depend on the secret.
 *
 * Usage, dry run first then --execute:
 *   pnpm --filter web script src/scripts/d2026-11-25_revoke-device-sessions-for-secret-rotation.ts
 *   pnpm --filter web script src/scripts/d2026-11-25_revoke-device-sessions-for-secret-rotation.ts --execute
 *
 * Options:
 *   --created-before=<ISO timestamp>  Revoke only sessions created before this time.
 *                                     Defaults to the time the command starts. Pass the
 *                                     time the new secret went live to keep sessions
 *                                     signed in after the rotation.
 *   --batch-size=<n>                  Rows per UPDATE statement (default 1000).
 *   --execute                         Write. Without it, the command prints counts only.
 *   --yes                             Skip the interactive confirmation of --execute.
 *   --retry-realtime-closes           Also enqueue durable realtime-close
 *                                     outbox rows for sessions an earlier run
 *                                     already revoked, even when no live
 *                                     sessions remain, and report the outbox
 *                                     pending/sending/failed counts.
 *   --require-realtime-close          Exit 1 when any secret-rotation session
 *                                     is missing outbox rows for a receiver
 *                                     or has a terminally failed close, so
 *                                     the run cannot pass while sockets may
 *                                     still be open. Also runs the enqueue
 *                                     pass over every session this reason
 *                                     already revoked, so previously revoked
 *                                     sockets are covered even when no live
 *                                     sessions remain.
 *
 * Idempotent: a rerun revokes only sessions that are still live, and leaves
 * sessions revoked earlier, for any reason, unchanged. Clears legacy delivery
 * rows for the affected accounts.
 * Rerun with --retry-realtime-closes --require-realtime-close to retry and
 * gate the realtime closes after the database revocation has committed.
 *
 * This script never sends a realtime close itself: the prod-operator runner
 * holds no service credentials, so every close is an outbox row under the
 * `app-dml` lease, delivered later by the web cron drainer. The unconfirmed
 * close counts therefore report zero by construction.
 *
 * Prints counts, the cutoff, and the database host only: no user ids, emails,
 * session ids, user agents, or token material.
 *
 * Requires POSTGRES_SCRIPT_URL.
 */

import '../lib/load-env';

import { closeAllDrizzleConnections, primaryDatabaseHost } from '@kilocode/web-shared/lib/drizzle';
import { DEVICE_SESSION_CACHE_TTL_MS } from '@kilocode/web-shared/lib/auth/device-session-cache';
import { DEVICE_SESSION_REALTIME_CLOSE_RECEIVERS } from '@kilocode/db/device-session-realtime-outbox';
import {
  DEFAULT_REVOKE_BATCH_SIZE,
  SECRET_ROTATION_REVOKED_REASON,
  closeSecretRotationRevokedDeviceSessions,
  countLiveDeviceSessions,
  countSecretRotationRevokedSessions,
  revokeAllLiveDeviceSessions,
  summarizeSecretRotationRealtimeCloses,
  type SecretRotationRealtimeCloseSummary,
} from '@/lib/auth/revoke-all-device-sessions';
import {
  accumulateUnconfirmedDeviceClosures,
  emptyUnconfirmedDeviceClosures,
} from '@/lib/auth/device-session-realtime';
import { cliConfirm } from './lib/cli-confirm';

type Args = {
  execute: boolean;
  yes: boolean;
  retryRealtimeCloses: boolean;
  requireRealtimeClose: boolean;
  createdBefore: Date;
  batchSize: number;
};

function parseArgs(): Args {
  let execute = false;
  let yes = false;
  let retryRealtimeCloses = false;
  let requireRealtimeClose = false;
  let createdBefore = new Date();
  let batchSize = DEFAULT_REVOKE_BATCH_SIZE;

  for (const arg of process.argv.slice(2)) {
    if (arg === '--execute') {
      execute = true;
    } else if (arg === '--yes') {
      yes = true;
    } else if (arg === '--retry-realtime-closes') {
      retryRealtimeCloses = true;
    } else if (arg === '--require-realtime-close') {
      requireRealtimeClose = true;
    } else if (arg.startsWith('--created-before=')) {
      const value = arg.slice('--created-before='.length);
      const parsed = new Date(value);
      if (!value || Number.isNaN(parsed.getTime())) {
        throw new Error(`Invalid --created-before, expected an ISO timestamp: ${value}`);
      }
      createdBefore = parsed;
    } else if (arg.startsWith('--batch-size=')) {
      const value = Number(arg.slice('--batch-size='.length));
      if (!Number.isInteger(value) || value <= 0) {
        throw new Error(`Invalid --batch-size, expected a positive integer: ${arg}`);
      }
      batchSize = value;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (createdBefore.getTime() > Date.now()) {
    throw new Error('--created-before must not be in the future');
  }

  return { execute, yes, retryRealtimeCloses, requireRealtimeClose, createdBefore, batchSize };
}

async function main(): Promise<void> {
  const args = parseArgs();
  const cutoff = args.createdBefore.toISOString();

  console.log(`Database host: ${primaryDatabaseHost()}`);
  console.log(`Mode: ${args.execute ? 'execute' : 'dry run'}`);
  console.log(`Revoked reason: ${SECRET_ROTATION_REVOKED_REASON}`);
  console.log(`Created before: ${cutoff}`);

  const before = await countLiveDeviceSessions(args.createdBefore);
  console.log(
    `Live device sessions to revoke: ${before.total} (app: ${before.app}, device-auth: ${before.deviceAuth})`
  );

  if (!args.execute) {
    console.log('Dry run: nothing revoked. Rerun with --execute to revoke.');
    return;
  }

  const unconfirmed = emptyUnconfirmedDeviceClosures();
  let revokedLine: string | null = null;
  let realtimeClosesEnqueued = 0;
  // Every close is an outbox row, never a direct send: the runner holds no
  // service credentials. With either close gate set, one authoritative
  // enqueue pass below covers every session this reason has revoked before
  // the cutoff — the ones just revoked and the ones an earlier run revoked
  // — and the partial unique index dedupes the overlap, so
  // `--require-realtime-close` verifies previously revoked sessions even
  // when no live rows remain.
  const authoritativeClose = args.requireRealtimeClose || args.retryRealtimeCloses;

  if (before.total === 0) {
    console.log('Nothing to revoke.');
  } else {
    if (!args.yes) {
      if (
        !(await cliConfirm(
          `Revoke ${before.total} live device sessions on ${primaryDatabaseHost()}? This signs out every affected device.`
        ))
      ) {
        return;
      }
    }

    const result = await revokeAllLiveDeviceSessions({
      createdBefore: args.createdBefore,
      batchSize: args.batchSize,
      realtimeClose: 'enqueue',
      onBatch: ({ batch, revokedInBatch, revokedTotal }) => {
        console.log(`Batch ${batch}: revoked ${revokedInBatch} (total ${revokedTotal})`);
      },
    });
    accumulateUnconfirmedDeviceClosures(unconfirmed, result.unconfirmedRealtimeClosures);
    realtimeClosesEnqueued += result.realtimeClosesEnqueued;
    revokedLine = `Revoked: ${result.revoked} in ${result.batches} batches`;
  }

  let closeSummary: SecretRotationRealtimeCloseSummary | null = null;
  if (authoritativeClose) {
    if (before.total === 0 && !args.yes) {
      if (
        !(await cliConfirm(
          `Retry realtime closes for already-revoked device sessions on ${primaryDatabaseHost()}?`
        ))
      ) {
        return;
      }
    }
    const retry = await closeSecretRotationRevokedDeviceSessions({
      createdBefore: args.createdBefore,
      batchSize: args.batchSize,
      realtimeClose: 'enqueue',
    });
    accumulateUnconfirmedDeviceClosures(unconfirmed, retry.unconfirmedRealtimeClosures);
    realtimeClosesEnqueued += retry.realtimeClosesEnqueued;
    console.log(
      `Enqueued realtime closes for ${retry.scanned} secret-rotation-revoked device sessions in ${retry.batches} batches`
    );
    closeSummary = await summarizeSecretRotationRealtimeCloses(args.createdBefore);
    console.log(
      `Realtime closes pending: ${closeSummary.pending}, sending: ${closeSummary.sending}, failed: ${closeSummary.failed}`
    );
  }
  console.log(`Realtime closes enqueued: ${realtimeClosesEnqueued}`);

  if (revokedLine !== null) {
    console.log(revokedLine);
  }
  console.log(
    `Unconfirmed realtime device-session closes: ${DEVICE_SESSION_REALTIME_CLOSE_RECEIVERS.map(
      receiver => `${receiver} ${unconfirmed[receiver]}`
    ).join(', ')}`
  );

  if (revokedLine !== null) {
    const after = await countLiveDeviceSessions(args.createdBefore);
    const totalWithReason = await countSecretRotationRevokedSessions();
    console.log(`Live device sessions remaining before cutoff: ${after.total}`);
    console.log(`Sessions with reason ${SECRET_ROTATION_REVOKED_REASON}: ${totalWithReason}`);
    console.log(
      `Refresh is refused immediately. Access tokens signed with the current secret stay usable on a web or gateway instance for at most ${DEVICE_SESSION_CACHE_TTL_MS / 1000}s, until its device-session cache entry expires.`
    );
    if (after.total !== 0) {
      console.error('Expected no live sessions before the cutoff to remain; rerun the command.');
      process.exitCode = 1;
    }
  }

  if (
    args.requireRealtimeClose &&
    closeSummary !== null &&
    (closeSummary.failed > 0 ||
      closeSummary.coveredTuples <
        closeSummary.sessions * DEVICE_SESSION_REALTIME_CLOSE_RECEIVERS.length)
  ) {
    console.error(
      'Realtime closes missing or failed for secret-rotation sessions; rerun with --retry-realtime-closes --require-realtime-close.'
    );
    process.exitCode = 1;
  }
}

void main()
  .catch(error => {
    console.error('Fatal error:', error);
    process.exitCode = 1;
  })
  .finally(() => closeAllDrizzleConnections());
