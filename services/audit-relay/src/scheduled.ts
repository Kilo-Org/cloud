import { getRegistryDOStub } from './dos/RegistryDO';
import { getStreamDOStub } from './dos/StreamDO';
import { getVerifierCoordinatorStub, getVerifierDOStub } from './dos/VerifierDO';
import { UNKNOWN_STREAM_OBJECT } from './dos/stream/dead-letter-backup';
import type { Env } from './env';
import { runInfisicalAuditExport } from './infisical-audit-export';
import { ARCHIVE_PREFIX } from './relay/archive';
import { errorName } from './relay/error-name';

const STREAMS_PER_PAGE = 128;
const MAX_PAGES = 8;
const CONCURRENT_STREAMS = 8;

/** The Infisical audit export runs after the hour has closed, between hole sweeps. */
export const INFISICAL_AUDIT_CRON = '10 * * * *';

/** Only the hourly cron scans. Queue deliveries do not register streams or inspect their order. */
export async function handleScheduled(controller: ScheduledController, env: Env): Promise<void> {
  if (controller.cron === INFISICAL_AUDIT_CRON) {
    const result = await runInfisicalAuditExport(env);
    // A failed or incomplete run is marked failed so the Cloudflare alert and Axiom monitor
    // see it; a gap never silently succeeds.
    if (result.status === 'incomplete') {
      console.error(
        JSON.stringify({
          event: 'infisical_audit.scheduled_incomplete',
          hours: result.hours,
          days: result.days,
          gaps: result.gaps,
        })
      );
      throw new Error(`infisical_audit_export_incomplete:${result.gaps}`);
    }
    if (result.status === 'failed')
      throw new Error(`infisical_audit_export_failed:${result.detail}`);
    return;
  }
  if (controller.cron !== '0 * * * *') return;
  let cursor = await getVerifierCoordinatorStub(env).readSweepCursor();
  let checked = 0;
  let failures = 0;
  const checkedStreams = new Set<string>();
  for (let chunk = 0; chunk < MAX_PAGES; chunk += 1) {
    const page = await env.AUDIT_ARCHIVE.list({
      prefix: ARCHIVE_PREFIX,
      delimiter: '/',
      limit: STREAMS_PER_PAGE,
      cursor,
    });
    const prefixes = page.delimitedPrefixes;
    for (let offset = 0; offset < prefixes.length; offset += CONCURRENT_STREAMS) {
      await Promise.all(
        prefixes.slice(offset, offset + CONCURRENT_STREAMS).map(async prefix => {
          const stream = prefix.slice(ARCHIVE_PREFIX.length, -1);
          if (!stream) return;
          try {
            // A page can reach Slack before its cooldown marker is stored.
            await getVerifierDOStub(env, stream).check(stream);
            checked += 1;
            checkedStreams.add(stream);
          } catch (error) {
            failures += 1;
            // StreamDO already logs this retryable failure for the short custody window.
            if (error instanceof Error && error.message === 'custody_registration_failed') return;
            console.error(
              JSON.stringify({
                event: 'audit_relay.hole_check_failed',
                stream,
                error: errorName(error),
              })
            );
          }
        })
      );
    }
    cursor = page.truncated ? page.cursor : undefined;
    if (cursor === undefined) break;
  }
  await getVerifierCoordinatorStub(env).writeSweepCursor(cursor);
  // Periodically activate every registered custody actor (and the unknown-stream actor) so a
  // dormant actor holding only parked rows still has its retention expiry wake armed.
  try {
    const registered = await getRegistryDOStub(env).listCustodyStreams();
    const pending = new Set(registered);
    pending.add(UNKNOWN_STREAM_OBJECT);
    for (const stream of checkedStreams) pending.delete(stream);
    const ordered = [...pending];
    for (let at = 0; at < ordered.length; at += CONCURRENT_STREAMS) {
      await Promise.all(
        ordered.slice(at, at + CONCURRENT_STREAMS).map(async stream => {
          try {
            await getStreamDOStub(env, stream).resumeLegacyDrain(stream);
          } catch (error) {
            if (error instanceof Error && error.message === 'custody_registration_failed') return;
            console.error(
              JSON.stringify({
                event: 'audit_relay.custody_activation_failed',
                stream,
                error: errorName(error),
              })
            );
          }
        })
      );
    }
  } catch (error) {
    console.error(
      JSON.stringify({ event: 'audit_relay.custody_activation_failed', error: errorName(error) })
    );
  }
  // The STS delete gate verifies this line: custody counts come from the registry's
  // authoritative per-stream read. A failed read omits every count (never a false zero),
  // which the gate treats as unverified and fails closed.
  let custody: {
    hot_copy_parked: number;
    dead_letter_axiom_owed: number;
    direct_axiom_pending: number;
    incomplete_scans: number;
    sequence_holes: number;
    sts_bundle_streams: number;
  } | null = null;
  try {
    const totals = await getRegistryDOStub(env).stsBundleCustody();
    custody = {
      hot_copy_parked: totals.hotCopyParked,
      dead_letter_axiom_owed: totals.deadLetterAxiomOwed,
      direct_axiom_pending: totals.directAxiomPending,
      incomplete_scans: totals.incompleteScans,
      sequence_holes: totals.sequenceHoles,
      sts_bundle_streams: totals.streamsChecked,
    };
  } catch (error) {
    console.error(
      JSON.stringify({ event: 'audit_relay.custody_check_failed', error: errorName(error) })
    );
  }
  console.log(
    JSON.stringify({ event: 'audit_relay.hole_sweep', checked, failures, ...(custody ?? {}) })
  );
}
