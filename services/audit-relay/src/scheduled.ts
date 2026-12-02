import { withDORetry } from './do-retry';
import { getVerifierCoordinatorStub, getVerifierDOStub } from './dos/VerifierDO';
import type { Env } from './env';
import { ARCHIVE_PREFIX } from './relay/archive';
import { errorName } from './relay/error-name';

const STREAMS_PER_PAGE = 128;
const MAX_PAGES = 8;
const CONCURRENT_STREAMS = 8;

/** Only the hourly cron scans. Queue deliveries do not register streams or inspect their order. */
export async function handleScheduled(controller: ScheduledController, env: Env): Promise<void> {
  if (controller.cron !== '0 * * * *') return;
  const coordinator = () => getVerifierCoordinatorStub(env);
  let cursor = await withDORetry(coordinator, stub => stub.readSweepCursor(), 'readSweepCursor');
  let checked = 0;
  let failures = 0;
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
          } catch (error) {
            failures += 1;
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
  await withDORetry(coordinator, stub => stub.writeSweepCursor(cursor), 'writeSweepCursor');
  console.log(JSON.stringify({ event: 'audit_relay.hole_sweep', checked, failures }));
}
