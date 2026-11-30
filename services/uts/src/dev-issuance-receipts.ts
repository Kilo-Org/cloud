import { DurableObject } from 'cloudflare:workers';
import { utsScopeEntry } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { withIdentityStore } from './db/client';
import type { Env } from './env';
import { identityStoreBinding } from './grants/binding';
import type { RecordMintCompletion } from './oauth/token-endpoint';

export const DEV_ISSUANCE_OUTBOX_PATH = '/__dev/credential-issuance';

export type IssuanceFixtureEnv = {
  CREDENTIAL_ISSUANCE_RECEIPTS?: string;
  CREDENTIAL_ISSUANCE_FIXTURE_OUTBOX?: DurableObjectNamespace<CredentialIssuanceFixtureOutbox>;
  CF_VERSION_METADATA?: WorkerVersionMetadata;
};

const CodeRetrySchema = z.enum(['initial', 'code_retry']);
const AuditAttemptSchema = z.object({ retry: CodeRetrySchema });
const XidSchema = z.string().regex(/^\d{1,20}$/);
const AttributesSchema = z.strictObject({
  producer: z.literal('uts'),
  route: z.enum(['oauth_token', 'device_token']),
  version: z.uuid(),
  family: z.literal('uts'),
  flow: z.enum(['authorization_code', 'refresh_token', 'device_code']),
  retry: CodeRetrySchema.optional(),
});
const ReceiptSchema = z.strictObject({
  specversion: z.literal('1.0'),
  id: z.uuid(),
  source: z.literal('kilo:credential-issuance:development'),
  type: z.literal('ai.kilo.user_credential.issued'),
  time: z.iso.datetime(),
  datacontenttype: z.literal('application/json'),
  data: z.strictObject({
    classUid: z.literal(6003),
    activityId: z.union([z.literal(1), z.literal(3)]),
    outcome: z.literal('success'),
    actor: z.strictObject({ kind: z.literal('system'), id: z.literal('uts') }),
    attributes: z.discriminatedUnion('kind', [
      AttributesSchema.extend({
        kind: z.literal('access'),
        change: z.enum(['created', 'validity_extended']),
        scope: z.string().refine(scope => utsScopeEntry(scope) !== null),
      }),
      AttributesSchema.extend({ kind: z.literal('refresh'), change: z.literal('created') }),
    ]),
  }),
});

type Receipt = z.infer<typeof ReceiptSchema>;
type ReceiptAttributes = Receipt['data']['attributes'];

const AppendSchema = z.strictObject({
  events: z.array(ReceiptSchema),
  firstCodeRefreshKey: z.uuid().optional(),
});

/** A single fixture-only SQLite outbox. There is no sender or relay binding. */
export class CredentialIssuanceFixtureOutbox extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, event TEXT NOT NULL)'
    );
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS completed_code_refreshes (grant_key TEXT PRIMARY KEY)'
    );
  }

  append(input: z.input<typeof AppendSchema>): void {
    const { events, firstCodeRefreshKey } = AppendSchema.parse(input);
    const storage = this.ctx.storage;
    storage.transactionSync(() => {
      // The marker is private storage, never part of the receipt or the readback. Marking and
      // appending together prevents concurrent code retries from both counting the same refresh.
      const countRefresh =
        firstCodeRefreshKey === undefined ||
        storage.sql
          .exec(
            'INSERT INTO completed_code_refreshes (grant_key) VALUES (?) ON CONFLICT DO NOTHING RETURNING 1',
            firstCodeRefreshKey
          )
          .toArray().length === 1;
      for (const event of events) {
        if (!countRefresh && event.data.attributes.kind === 'refresh') continue;
        storage.sql.exec(
          'INSERT INTO events (id, event) VALUES (?, ?) ON CONFLICT DO NOTHING',
          event.id,
          JSON.stringify(event)
        );
      }
    });
  }

  read(): Receipt[] {
    return this.ctx.storage.sql
      .exec<{ event: string }>('SELECT event FROM events ORDER BY rowid')
      .toArray()
      .map(row => ReceiptSchema.parse(JSON.parse(row.event)));
  }
}

export function issuanceFixtureOutbox(env: IssuanceFixtureEnv) {
  if (env.CREDENTIAL_ISSUANCE_RECEIPTS !== 'true') return null;
  return env.CREDENTIAL_ISSUANCE_FIXTURE_OUTBOX?.getByName('credential-issuance') ?? null;
}

function event(time: string, attributes: ReceiptAttributes): Receipt {
  return {
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: 'kilo:credential-issuance:development',
    type: 'ai.kilo.user_credential.issued',
    time,
    datacontenttype: 'application/json',
    data: {
      classUid: 6003,
      activityId: attributes.change === 'created' ? 1 : 3,
      outcome: 'success',
      actor: { kind: 'system', id: 'uts' },
      attributes,
    },
  };
}

export function recordFixtureMint(
  env: Env & IssuanceFixtureEnv,
  ctx: ExecutionContext
): RecordMintCompletion | undefined {
  if (env.CREDENTIAL_ISSUANCE_RECEIPTS !== 'true') return undefined;
  return async completion => {
    const outbox = issuanceFixtureOutbox(env);
    if (outbox === null) throw new Error('missing fixture outbox');
    const version = z.uuid().parse(env.CF_VERSION_METADATA?.id);
    const { flow, scopes, returnedRefresh, time } = completion;
    let retry: z.infer<typeof CodeRetrySchema> | undefined;
    if (completion.flow === 'authorization_code') {
      const txid = XidSchema.parse(completion.txid);
      const binding = identityStoreBinding(env);
      if (binding.kind !== 'ready') throw new Error('missing fixture identity store');
      const attempt = await withIdentityStore(
        binding.connectionString,
        ctx,
        store =>
          store.maybeOne(
            {
              text: `SELECT CASE
                 WHEN event_type = 'ai.kilo.uts.grant.created' THEN 'initial'
                 WHEN event #>> '{data,attributes,rotation}' = 'code_retry' THEN 'code_retry'
               END AS retry
               FROM uts.audit_events
               WHERE txid = $1::xid8 AND shard IN (0, 1, 2, 3, 4, 5, 6, 7)
                 AND event #>> '{data,attributes,grantType}' = 'authorization_code'
                 AND event #>> '{data,outcome}' = 'success'`,
              values: [txid],
            },
            AuditAttemptSchema
          ),
        { connectionTimeoutMillis: 1000 }
      );
      if (attempt === null) throw new Error('missing fixture code attempt');
      retry = attempt.retry;
    }
    const attributes: z.infer<typeof AttributesSchema> = {
      producer: 'uts',
      route: flow === 'device_code' ? 'device_token' : 'oauth_token',
      version,
      family: 'uts',
      flow,
      ...(retry === undefined ? {} : { retry }),
    };
    const events = scopes.map(scope =>
      event(time, {
        ...attributes,
        kind: 'access',
        change: flow === 'refresh_token' ? 'validity_extended' : 'created',
        scope,
      })
    );
    if (returnedRefresh)
      events.push(event(time, { ...attributes, kind: 'refresh', change: 'created' }));
    await outbox.append({
      events,
      ...(returnedRefresh && completion.flow === 'authorization_code'
        ? { firstCodeRefreshKey: completion.refreshKey }
        : {}),
    });
  };
}
