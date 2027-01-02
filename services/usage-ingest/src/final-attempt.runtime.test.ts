import type { RequestListener } from 'node:http';
import { expect, it } from 'vitest';
import { withLocalUsageRuntime, type LocalUsageRuntime } from './local-runtime.test-fixture';
import { STS_STAND_IN_TOKEN } from './sts-stand-in.test-fixture';
import { usage } from './usage.test-fixture';

const EVENT = 'usage_ingest_final_attempt_failed';

it('logs the final retry in workerd only for the last allowed failed delivery', async () => {
  let status: 'recorded' | 503 = 503;
  const handler: RequestListener = async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const event = JSON.parse(body);
    if (status === 503) {
      response.writeHead(503);
      response.end();
      return;
    }
    response.setHeader('content-type', 'application/json');
    response.end(
      JSON.stringify({
        status,
        result: {
          usageId: event.core.id,
          createdAt: event.core.created_at,
          newMicrodollarsUsed: 1,
        },
      })
    );
  };
  const run = async ({ entrypoint, logs }: LocalUsageRuntime) => {
    const delivery = (attempts: number) => [
      { id: `queue-${attempts}`, timestamp: new Date(), attempts, body: usage },
    ];
    const finalLines = () =>
      logs.filter(log => log.message?.includes(EVENT)).map(log => JSON.parse(log.message ?? ''));

    const earlier = await entrypoint.queue('local-usage', delivery(20));
    expect(earlier.retryMessages.map(message => message.msgId)).toEqual(['queue-20']);
    expect(finalLines()).toEqual([]);

    const final = await entrypoint.queue('local-usage', delivery(21));
    expect(final.retryMessages.map(message => message.msgId)).toEqual(['queue-21']);
    expect(final.explicitAcks).toEqual([]);
    expect(finalLines()).toStrictEqual([
      {
        level: 'error',
        event: EVENT,
        queue: 'local-usage',
        usage_kind: 'llm',
        usage_id: usage.core.id,
        queue_message_id: 'queue-21',
        delivery_attempts: 21,
        reason: 'http_error',
      },
    ]);
    expect(logs.find(log => log.message?.includes(EVENT))?.level).toBe('error');

    status = 'recorded';
    const acknowledged = await entrypoint.queue('local-usage', delivery(21));
    expect(acknowledged.explicitAcks).toEqual(['queue-21']);
    expect(finalLines()).toHaveLength(1);
    expect(JSON.stringify(logs)).not.toContain(STS_STAND_IN_TOKEN);
  };
  await withLocalUsageRuntime({
    name: 'usage-final-attempt-runtime',
    stsName: 'usage-final-attempt-sts',
    writer: handler,
    run,
  });
}, 30_000);
