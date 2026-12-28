import {
  AuditEventSchema,
  type AuditEvent,
  type InternalReadProxyKnownService,
} from '@kilocode/sts-contracts';
import { runInDurableObject } from 'cloudflare:test';
import { auditShardStub, tokenLedgerStub, type Env, type ProxyConfig } from '../../src/env';

export async function queryAuditEvents(
  env: Env,
  config: ProxyConfig,
  service: InternalReadProxyKnownService,
  tokenId: string
): Promise<AuditEvent[]> {
  const events: AuditEvent[] = [];
  // Admitted events commit in the ledger outbox; executed/failed events stay in the audit shards.
  const sources = [
    tokenLedgerStub(env, config, service),
    ...([0, 1, 2, 3] as const).map(shard => auditShardStub(env, config, shard)),
  ];
  for (const source of sources) {
    const entries = await runInDurableObject(source, (_instance, state) =>
      state.storage.sql
        .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
        .toArray()
    );
    for (const { event } of entries) {
      const parsed = AuditEventSchema.parse(JSON.parse(event));
      if (parsed.data.attributes.tokenId === tokenId && parsed.type.includes('.query.')) {
        events.push(parsed);
      }
    }
  }
  events.sort((a, b) => a.time.localeCompare(b.time));
  return events;
}
