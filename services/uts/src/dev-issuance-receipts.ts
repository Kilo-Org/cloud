import { stubRetryForDeadline, withCallScope } from '@kilocode/worker-utils';
import { retryable } from 'cloudflare:durable-objects';
import { DurableObject } from 'cloudflare:workers';
import { z } from 'zod';
import { withIdentityStore } from './db/client';
import type { Env } from './env';
import { identityStoreBinding } from './grants/binding';
import type { RecordMintCompletion } from './oauth/token-endpoint';
import { developmentScopes } from './scopes/development-fixtures';

export const DEV_ISSUANCE_OUTBOX_PATH = '/__dev/credential-issuance';

export type IssuanceFixtureEnv = {
  CREDENTIAL_ISSUANCE_RECEIPTS?: string;
  CREDENTIAL_ISSUANCE_FIXTURE_OUTBOX?: DurableObjectNamespace<CredentialIssuanceFixtureOutbox>;
  CF_VERSION_METADATA?: WorkerVersionMetadata;
};

const CodeRetrySchema = z.enum(['initial', 'code_retry']);
const AuditAttemptSchema = z.object({ id: z.uuid(), retry: CodeRetrySchema });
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
        scope: z.string().refine(scope => developmentScopes(scope) !== null),
      }),
      AttributesSchema.extend({ kind: z.literal('refresh'), change: z.literal('created') }),
    ]),
  }),
});

type Receipt = z.infer<typeof ReceiptSchema>;
type ReceiptAttributes = Receipt['data']['attributes'];

const PreparedRefreshSchema = z.strictObject({
  receipt: ReceiptSchema,
  epoch: z.uuid(),
  sequence: z.int().positive(),
});
type PreparedRefresh = z.infer<typeof PreparedRefreshSchema>;

let preparationEpoch: string | undefined;
let preparationSequence = 0;

const CodeObservationSchema = z.strictObject({
  key: z.uuid(),
  attemptId: z.uuid(),
  history: z.array(z.uuid()),
  refresh: PreparedRefreshSchema.nullable(),
});

const RecordedAttemptSchema = z.object({
  attemptId: z.uuid(),
  history: z
    .string()
    .transform((value): unknown => JSON.parse(value))
    .pipe(z.array(z.uuid())),
  refresh: z
    .string()
    .transform((value): unknown => JSON.parse(value))
    .pipe(PreparedRefreshSchema)
    .nullable(),
});

const AppendSchema = z.strictObject({
  events: z.array(ReceiptSchema),
  code: CodeObservationSchema.optional(),
});

/** A single fixture-only SQLite outbox. There is no sender or relay binding. */
export class CredentialIssuanceFixtureOutbox extends DurableObject<Env> {
  /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
  static {
    // Pure reads over the fixture's SQLite tables: a replay reads the same rows.
    retryable(this.prototype.hasCountedRefresh);
    retryable(this.prototype.read);
  }
  /* oxlint-enable typescript/unbound-method */

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // SQLite storage is synchronous: the tables stand before the constructor returns, so a caller
    // that builds this object beside another object's state and appends at once still finds them.
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, event TEXT NOT NULL)'
    );
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS completed_code_refreshes (grant_key TEXT PRIMARY KEY)'
    );
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS code_observations (
      grant_key TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      history TEXT NOT NULL,
      refresh TEXT,
      PRIMARY KEY (grant_key, attempt_id)
    )`);
  }

  append(input: z.input<typeof AppendSchema>): 'settled' | 'pending' {
    const { events, code } = AppendSchema.parse(input);
    const storage = this.ctx.storage;
    return storage.transactionSync(() => {
      for (const event of events) this.#appendEvent(event);
      if (code === undefined || this.hasCountedRefresh(code.key)) return 'settled';
      storage.sql.exec(
        `INSERT INTO code_observations (grant_key, attempt_id, history, refresh)
         VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`,
        code.key,
        code.attemptId,
        JSON.stringify(code.history),
        code.refresh === null ? null : JSON.stringify(code.refresh)
      );
      const attempts = storage.sql
        .exec(
          `SELECT attempt_id AS attemptId, history, refresh FROM code_observations WHERE grant_key = ?`,
          code.key
        )
        .toArray()
        .map(row => RecordedAttemptSchema.parse(row));
      const observed = new Set(attempts.map(attempt => attempt.attemptId));
      let earliest: { refresh: PreparedRefresh; history: string[] } | undefined;
      for (const { refresh, history } of attempts) {
        if (refresh === null) continue;
        const prior = earliest?.refresh;
        if (
          prior === undefined ||
          (refresh.epoch === prior.epoch
            ? refresh.sequence < prior.sequence
            : refresh.receipt.time < prior.receipt.time)
        ) {
          earliest = { refresh, history };
        }
      }
      if (earliest === undefined) return 'settled';
      // The audit snapshot is taken after response preparation. Any other attempt that could
      // have completed earlier is in that snapshot. Require its actual outcome, not merely the
      // absence of a receipt. Concurrent observations can settle each other's pending candidate.
      if (earliest.history.some(attempt => !observed.has(attempt))) return 'pending';
      const { refresh } = earliest;
      // A counter is comparable only inside its isolate. Do not guess across equal clocks.
      if (
        attempts.some(
          attempt =>
            attempt.refresh !== null &&
            attempt.refresh.epoch !== refresh.epoch &&
            attempt.refresh.receipt.time === refresh.receipt.time
        )
      )
        return 'pending';
      this.#appendEvent(refresh.receipt);
      storage.sql.exec('INSERT INTO completed_code_refreshes (grant_key) VALUES (?)', code.key);
      storage.sql.exec('DELETE FROM code_observations WHERE grant_key = ?', code.key);
      return 'settled';
    });
  }

  #appendEvent(event: Receipt): void {
    this.ctx.storage.sql.exec(
      'INSERT INTO events (id, event) VALUES (?, ?) ON CONFLICT DO NOTHING',
      event.id,
      JSON.stringify(event)
    );
  }

  hasCountedRefresh(key: string): boolean {
    return !this.ctx.storage.sql
      .exec('SELECT 1 FROM completed_code_refreshes WHERE grant_key = ?', z.uuid().parse(key))
      .next().done;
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
  const namespace = env.CREDENTIAL_ISSUANCE_FIXTURE_OUTBOX;
  return namespace === undefined
    ? null
    : (options?: DurableObjectNamespaceGetDurableObjectOptions) =>
        namespace.getByName('credential-issuance', options);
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
  return async observation => {
    const getOutbox = issuanceFixtureOutbox(env);
    if (getOutbox === null) throw new Error('missing fixture outbox');
    const { flow } = observation;
    // This callback starts synchronously at response preparation. Stamp a code completion
    // before the audit read can reorder its arrival at the Durable Object.
    const preparation =
      observation.status === 'prepared' && flow === 'authorization_code'
        ? { epoch: (preparationEpoch ??= crypto.randomUUID()), sequence: ++preparationSequence }
        : undefined;
    let code: z.infer<typeof CodeObservationSchema> | undefined;
    let retry: z.infer<typeof CodeRetrySchema> | undefined;
    if (flow === 'authorization_code') {
      const binding = identityStoreBinding(env);
      if (binding.kind !== 'ready') throw new Error('missing fixture identity store');
      const history = await withIdentityStore(
        binding.connectionString,
        ctx,
        store =>
          store.rows(
            {
              text: `SELECT event #>> '{data,attributes,tokenRefs,0}' AS id,
                   CASE WHEN event_type = 'ai.kilo.uts.grant.created' THEN 'initial'
                        ELSE 'code_retry' END AS retry
                 FROM uts.audit_events
                 WHERE event #>> '{data,attributes,grantId}' = $1
                   AND event #>> '{data,attributes,grantType}' = 'authorization_code'
                   AND (event_type = 'ai.kilo.uts.grant.created' OR
                     (event_type = 'ai.kilo.uts.token.issued' AND
                       event #>> '{data,attributes,rotation}' = 'code_retry'))`,
              values: [observation.refreshKey],
            },
            AuditAttemptSchema
          ),
        { connectionTimeoutMillis: 250 }
      );
      const attempt = history.find(entry => entry.id === observation.attemptId);
      if (attempt === undefined || !history.some(entry => entry.retry === 'initial')) {
        throw new Error('missing fixture code history');
      }
      retry = attempt.retry;
      code = {
        key: observation.refreshKey,
        attemptId: attempt.id,
        history: history.map(entry => entry.id),
        refresh: null,
      };
    }
    const events: Receipt[] = [];
    if (observation.status === 'prepared') {
      const attributes: z.infer<typeof AttributesSchema> = {
        producer: 'uts',
        route: flow === 'device_code' ? 'device_token' : 'oauth_token',
        version: z.uuid().parse(env.CF_VERSION_METADATA?.id),
        family: 'uts',
        flow,
        ...(retry === undefined ? {} : { retry }),
      };
      for (const scope of observation.scopes) {
        events.push(
          event(observation.time, {
            ...attributes,
            kind: 'access',
            change: flow === 'refresh_token' ? 'validity_extended' : 'created',
            scope,
          })
        );
      }
      if (observation.returnedRefresh) {
        const refresh = event(observation.time, {
          ...attributes,
          kind: 'refresh',
          change: 'created',
        });
        if (code === undefined) {
          events.push(refresh);
        } else {
          if (preparation === undefined) throw new Error('missing fixture preparation order');
          code.refresh = { receipt: refresh, ...preparation };
        }
      }
    }
    // Allocate receipt and attempt IDs once; replaying this exact batch cannot insert them twice.
    const status = await getOutbox().append({ events, code });
    if (status === 'pending' && code !== undefined) {
      const { key } = code;
      ctx.waitUntil(
        (async () => {
          // Give in-flight attempts a chance to settle; uncovered attempts will still have no outcome.
          await scheduler.wait(1000);
          // `stubRetryForDeadline` turns this 250 ms budget into `{ maxRetries: 0 }`, because
          // Cloudflare rejects a `timeoutMs` below 500.
          const deadlineAt = Date.now() + 250;
          const settled = await withCallScope({ deadlineAt }, () =>
            getOutbox({ retry: stubRetryForDeadline(deadlineAt) }).hasCountedRefresh(key)
          ).catch(() => false);
          if (!settled)
            console.error(
              JSON.stringify({
                event: 'uts.credential_issuance.gap',
                flow,
                reason: 'unproven_refresh_history',
              })
            );
        })()
      );
    }
  };
}
