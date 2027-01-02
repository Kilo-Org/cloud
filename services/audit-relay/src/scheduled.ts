import {
  AUDIT_RELAY_HOLE_SWEEP_EVENT,
  AUDIT_RELAY_HOLE_SWEEP_FIELDS,
  AUDIT_RELAY_SIGNAL_EVENTS,
} from '@kilocode/sts-contracts';
import { getRegistryDOStub, REGISTRY_DO_NAME } from './dos/RegistryDO';
import { getStreamDOStub } from './dos/StreamDO';
import {
  getVerifierCoordinatorStub,
  getVerifierDOStub,
  VERIFIER_COORDINATOR_NAME,
  verifierName,
} from './dos/VerifierDO';
import { mintDoCapability } from './dos/capability-auth';
import { UNKNOWN_STREAM_OBJECT } from './dos/stream/dead-letter-backup';
import type { Env } from './env';
import { runInfisicalAuditExport } from './infisical-audit-export';
import { ARCHIVE_PREFIX } from './relay/archive';
import { errorName } from './relay/error-name';

const STREAMS_PER_PAGE = 128;
const MAX_PAGES = 8;
const CONCURRENT_STREAMS = 8;
const CUSTODY_ACTIVATION_CONCURRENCY = 16;

/** Hourly scan of registered streams for custody holes. */
export const HOLE_SWEEP_CRON = '0 * * * *';

/** The Infisical audit export runs after the hour has closed, between hole sweeps. */
export const INFISICAL_AUDIT_CRON = '10 * * * *';

/** Every cron expression handled by `handleScheduled`; matches wrangler.jsonc production triggers. */
export const SCHEDULED_CRONS = [HOLE_SWEEP_CRON, INFISICAL_AUDIT_CRON] as const;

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
  if (controller.cron !== HOLE_SWEEP_CRON) return;
  const readCursorCap = await mintDoCapability(
    env,
    'VerifierDO',
    'readSweepCursor',
    VERIFIER_COORDINATOR_NAME
  );
  let cursor = await getVerifierCoordinatorStub(env).readSweepCursor(readCursorCap);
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
            const checkCap = await mintDoCapability(
              env,
              'VerifierDO',
              'check',
              verifierName(stream)
            );
            await getVerifierDOStub(env, stream).check(stream, checkCap);
            checked += 1;
            checkedStreams.add(stream);
          } catch (error) {
            failures += 1;
            // StreamDO already logs this retryable failure for the short custody window.
            if (error instanceof Error && error.message === 'custody_registration_failed') return;
            console.error(
              JSON.stringify({
                event: AUDIT_RELAY_SIGNAL_EVENTS.holeCheckFailed,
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
  const writeCursorCap = await mintDoCapability(
    env,
    'VerifierDO',
    'writeSweepCursor',
    VERIFIER_COORDINATOR_NAME
  );
  await getVerifierCoordinatorStub(env).writeSweepCursor(cursor, writeCursorCap);
  // Periodically activate every registered custody actor (and the unknown-stream actor) so a
  // dormant actor holding only parked rows still has its retention expiry wake armed.
  try {
    const listCap = await mintDoCapability(
      env,
      'RegistryDO',
      'listCustodyStreams',
      REGISTRY_DO_NAME
    );
    const registered = await getRegistryDOStub(env).listCustodyStreams(listCap);
    const pending = new Set(registered);
    pending.add(UNKNOWN_STREAM_OBJECT);
    for (const stream of checkedStreams) pending.delete(stream);
    const ordered = [...pending];
    let next = 0;
    const activate = async (stream: string) => {
      try {
        const resumeCap = await mintDoCapability(env, 'StreamDO', 'resumeLegacyDrain', stream);
        await getStreamDOStub(env, stream).resumeLegacyDrain(stream, resumeCap);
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
    };
    const worker = async () => {
      for (;;) {
        const stream = ordered[next];
        if (stream === undefined) return;
        next += 1;
        await activate(stream);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(CUSTODY_ACTIVATION_CONCURRENCY, ordered.length) }, worker)
    );
  } catch (error) {
    console.error(
      JSON.stringify({ event: 'audit_relay.custody_activation_failed', error: errorName(error) })
    );
  }
  // The STS delete gate verifies this line: custody counts come from the registry's
  // authoritative per-stream read. A failed read omits every count (never a false zero),
  // which the gate treats as unverified and fails closed.
  type HoleSweepCustody = Record<
    Exclude<
      (typeof AUDIT_RELAY_HOLE_SWEEP_FIELDS)[keyof typeof AUDIT_RELAY_HOLE_SWEEP_FIELDS],
      typeof AUDIT_RELAY_HOLE_SWEEP_FIELDS.failures
    >,
    number
  >;
  let custody: HoleSweepCustody | null = null;
  try {
    const custodyCap = await mintDoCapability(
      env,
      'RegistryDO',
      'stsBundleCustody',
      REGISTRY_DO_NAME
    );
    const totals = await getRegistryDOStub(env).stsBundleCustody(custodyCap);
    custody = {
      [AUDIT_RELAY_HOLE_SWEEP_FIELDS.hotCopyParked]: totals.hotCopyParked,
      [AUDIT_RELAY_HOLE_SWEEP_FIELDS.deadLetterAxiomOwed]: totals.deadLetterAxiomOwed,
      [AUDIT_RELAY_HOLE_SWEEP_FIELDS.directAxiomPending]: totals.directAxiomPending,
      [AUDIT_RELAY_HOLE_SWEEP_FIELDS.incompleteScans]: totals.incompleteScans,
      [AUDIT_RELAY_HOLE_SWEEP_FIELDS.sequenceHoles]: totals.sequenceHoles,
      [AUDIT_RELAY_HOLE_SWEEP_FIELDS.stsBundleStreams]: totals.streamsChecked,
    };
  } catch (error) {
    console.error(
      JSON.stringify({ event: 'audit_relay.custody_check_failed', error: errorName(error) })
    );
  }
  console.log(
    JSON.stringify({
      event: AUDIT_RELAY_HOLE_SWEEP_EVENT,
      checked,
      [AUDIT_RELAY_HOLE_SWEEP_FIELDS.failures]: failures,
      ...(custody ?? {}),
    })
  );
}
