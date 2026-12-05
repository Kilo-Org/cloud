import {
  GithubAppPermissionMapSchema,
  GithubRepositoryNameSchema,
  SERVICE_TOKEN_RENEW_FRACTION,
  STS_GITHUB_RELAY_STS_GITHUB_APP_MINT,
  STS_INTERNAL_WORKLOAD,
  StsEnvironmentSchema,
  WorkloadNameSchema,
  type GithubAppTokenLimitedReason,
} from '@kilocode/sts-contracts';
import { DurableObject } from 'cloudflare:workers';
import { and, asc, eq, gt, lt } from 'drizzle-orm';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { z } from 'zod';
import migrations from '../../drizzle.github-app-token/migrations';
import {
  githubAppTokenMintFailedEvent,
  githubAppTokenMintedEvent,
  type GithubAppTokenAuditCaller,
} from '../audit/events';
import { AuditLog } from '../audit/log';
import {
  GITHUB_APP_INSTALLATIONS,
  GITHUB_APP_PRIVATE_KEY_SECRET,
  GITHUB_APP_TOKEN_MINT_BUDGET_MS,
  GITHUB_APP_TOKEN_RETRY_AFTER_SECONDS,
  GITHUB_APP_TOKEN_ROW_RETENTION_MS,
  MINTING_CREDENTIAL_CACHE_MS,
  RELAY_DELAY_MS,
  RELAY_RETRY_MS,
  TOKEN_SIGNER_DEADLINE_MS,
  type GithubAppInstallationConfig,
} from '../constants';
import * as schema from '../db/github-app-token-schema';
import { readConfig, type Env, type StsConfig } from '../env';
import { importAppPrivateKey, signAppJwt } from '../github/app-jwt';
import {
  GITHUB_API_BASE,
  GithubAppTokens,
  type GithubAppTokenFailureCause,
} from '../github/app-tokens';
import { GithubRunSchema } from '../identity/verify';
import { InfisicalClient } from '../infisical/client';
import { signManagerAssertion } from '../infisical/sign-manager-assertion';
import { GithubAppTokenGrantSchema, type GithubAppTokenGrant } from '../policy/schema';
import { callWithDeadline } from '../rpc';
import { mintingLogin } from './DeployTokenDO';
import { getTokenSignerStub, pickTokenSignerShard } from './stubs';

type GithubAppTokenDatabase = DrizzleSqliteDODatabase<typeof schema>;

const HOUR_MS = 60 * 60 * 1000;

const CallerSchema = z.strictObject({
  workload: WorkloadNameSchema,
  identity: z.literal('github'),
  channel: z.literal('http'),
  run: GithubRunSchema,
});

/** What STS asks the GitHub App token object for, after its policy check allowed the grant. */
export type GithubAppTokenMintRequest = {
  environment: string;
  caller: GithubAppTokenAuditCaller;
  /** The policy's grant, as loaded. */
  grant: GithubAppTokenGrant;
  /** The caller's subset of the grant, already checked and narrowed by STS. */
  repositories: string[];
  permissions: Record<string, 'read' | 'write'>;
  /** When STS called this object (epoch milliseconds): the mint budget runs from here. */
  requestedAt: number;
};

const GithubAppTokenMintRequestSchema = z.strictObject({
  environment: StsEnvironmentSchema,
  caller: CallerSchema,
  grant: GithubAppTokenGrantSchema,
  repositories: z.array(GithubRepositoryNameSchema).min(1).max(32),
  permissions: GithubAppPermissionMapSchema,
  requestedAt: z.number().int().positive(),
});

export type GithubAppTokenMintResult =
  | { status: 'minted'; token: string; expiresAt: number }
  | { status: 'limited'; reason: GithubAppTokenLimitedReason; retryAfterSeconds: number }
  /**
   * The caller's request is not inside the policy's grant (a stub call can skip STS's check), or
   * the installation does not cover a repository or permission the policy names.
   */
  | { status: 'denied'; reason: 'request_exceeds_grant' | 'grant_not_allowed' }
  /** STS's App setup is incomplete: no key, a key for another App, or no installation. */
  | { status: 'refused'; reason: 'not_configured' }
  | { status: 'unavailable'; retryAfterSeconds: number };

type PrivateKeyRead =
  | { status: 'ok'; key: CryptoKey }
  | { status: 'missing'; detail: string }
  | { status: 'unavailable'; detail: string };

const UNAVAILABLE = {
  status: 'unavailable',
  retryAfterSeconds: GITHUB_APP_TOKEN_RETRY_AFTER_SECONDS,
} as const;

function retryAfterSeconds(ms: number): number {
  return Math.min(3600, Math.max(1, Math.ceil(ms / 1000)));
}

function runKey(runId: string, runAttempt: string | null | undefined): string {
  return `${runId}:${runAttempt ?? '1'}`;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

/**
 * One object per environment (design 6.1 job 3, 4.4): it mints GitHub App installation tokens for
 * GitHub jobs with the App's private key from `MINTING_FOLDER`, signs the App JWT itself, enforces
 * each workload's hourly and run-attempt limits, and owns the
 * `sts:<environment>:github-app-tokens` audit stream. A token is returned only with its
 * `github_app_token.minted` row committed. The App private key and its imported CryptoKey live in
 * memory only; no row or log ever holds them, the App JWT or the token. A stub can call every
 * prototype method, so everything but `mint` and `alarm` is ECMAScript-private.
 */
export class GithubAppTokenDO extends DurableObject<Env> {
  readonly #config: StsConfig;
  readonly #db: GithubAppTokenDatabase;
  readonly #audit: AuditLog;
  readonly #stream: string;
  readonly #manager: InfisicalClient;
  readonly #github: GithubAppTokens;
  /** The imported App key; memory only, never storage. */
  #privateKey: { key: CryptoKey; readAt: number } | null = null;
  #pendingKey: Promise<PrivateKeyRead> | null = null;
  /** The installation id resolved from the App JWT; memory only. */
  #installation: { name: string; id: number; readAt: number } | null = null;
  /** Cached STS service token for `services/github-relay`; memory only. */
  #relayToken: { token: string; renewAt: number } | null = null;
  #pendingRelayToken: Promise<string | null> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const config = readConfig(env);
    this.#config = config;
    this.#db = drizzle(ctx.storage, { schema });
    this.#audit = new AuditLog(ctx.storage, env.AUDIT_QUEUE);
    this.#stream = `sts:${config.environment}:github-app-tokens`;
    const minting = mintingLogin(config);
    this.#manager = new InfisicalClient(minting.manager, () =>
      signManagerAssertion(env, config, minting.principal)
    );
    this.#github = new GithubAppTokens(
      config.githubAppRelayUrl ?? GITHUB_API_BASE,
      (input, init) => fetch(input, init),
      config.githubAppRelayUrl === null
        ? undefined
        : {
            token: () => this.#relayTokenForGithub(),
            invalidate: token => {
              if (this.#relayToken?.token === token) this.#relayToken = null;
            },
          }
    );
    void ctx.blockConcurrencyWhile(async () => {
      await migrate(this.#db, migrations);
    });
  }

  /**
   * Mints one installation token. The budget runs from when STS called this object. The pending
   * row taken before the GitHub calls holds the caller's slot, so concurrent requests cannot pass
   * the limits together. Never retried by STS: a GitHub call whose answer was lost may have made a
   * token, which expires within the hour.
   */
  async mint(raw: GithubAppTokenMintRequest): Promise<GithubAppTokenMintResult> {
    const input = GithubAppTokenMintRequestSchema.parse(raw);
    if (input.environment !== this.#config.environment) return UNAVAILABLE;
    const installationConfig: GithubAppInstallationConfig =
      GITHUB_APP_INSTALLATIONS[input.grant.installation];
    const { caller, grant } = input;
    // The loader refuses a grant outside the installation's list; this holds even for one that
    // did not pass it, and for a stub caller.
    const asked = input.repositories;
    const allowedPermissions: Readonly<Record<string, 'read' | 'write' | undefined>> =
      grant.permissions;
    if (
      asked.some(
        repository =>
          !grant.repositories.includes(repository) ||
          repository.slice(0, repository.indexOf('/')) !== installationConfig.owner
      ) ||
      Object.entries(input.permissions).some(([name, level]) => {
        const allowed = allowedPermissions[name];
        return allowed === undefined || (level === 'write' && allowed !== 'write');
      })
    ) {
      return { status: 'denied', reason: 'request_exceeds_grant' };
    }
    const callStartedAt = Date.now();
    const deadline = Math.min(input.requestedAt, callStartedAt) + GITHUB_APP_TOKEN_MINT_BUDGET_MS;
    if (callStartedAt >= deadline) {
      console.error('sts: github app token request reached the object after its budget', {
        workload: caller.workload,
      });
      return UNAVAILABLE;
    }
    const limited = this.#limitFor(caller, grant, callStartedAt);
    if (limited !== null) return limited;

    const { slot } = this.#db
      .insert(schema.githubAppToken)
      .values({
        workload: caller.workload,
        runId: caller.run.runId,
        runAttempt: caller.run.runAttempt ?? null,
        installation: grant.installation,
        repositories: JSON.stringify(asked),
        permissions: JSON.stringify(input.permissions),
        state: 'pending',
        createdAt: callStartedAt,
        expiresAt: deadline,
      })
      .returning({ slot: schema.githubAppToken.slot })
      .get();
    try {
      return await this.#create(
        slot,
        caller,
        grant,
        installationConfig,
        asked,
        input.permissions,
        deadline
      );
    } finally {
      await this.#scheduleAlarm(Date.now(), false);
    }
  }

  /** The mint behind `mint`, for the slot it took. */
  async #create(
    slot: number,
    caller: GithubAppTokenAuditCaller,
    grant: GithubAppTokenGrant,
    installationConfig: GithubAppInstallationConfig,
    repositories: string[],
    permissions: Record<string, 'read' | 'write'>,
    deadline: number
  ): Promise<GithubAppTokenMintResult> {
    const key = await this.#privateKeyForMint();
    if (key.status !== 'ok') {
      console.error('sts: github app token refused: no usable app key', {
        workload: caller.workload,
        detail: key.detail,
      });
      this.#failSlot(slot, deadline);
      return key.status === 'missing'
        ? { status: 'refused', reason: 'not_configured' }
        : UNAVAILABLE;
    }
    let jwt: string;
    try {
      jwt = await signAppJwt(key.key, installationConfig.clientId, Date.now());
    } catch (error) {
      console.error('sts: github app token refused: the app JWT could not be signed', {
        workload: caller.workload,
        reason: errorName(error),
      });
      this.#failSlot(slot, deadline);
      return UNAVAILABLE;
    }
    const installation = await this.#installationFor(jwt, grant.installation, installationConfig);
    if (installation.status !== 'ok') {
      if (installation.status === 'not_configured') {
        console.error('sts: github app token refused: the app installation is not usable', {
          workload: caller.workload,
          status: installation.httpStatus,
          cause: installation.cause,
          problem: installation.problem,
        });
        await this.#auditFailed(
          caller,
          grant,
          'refused',
          installation.httpStatus,
          installation.cause === 'other' ? installation.problem : installation.cause
        );
        this.#failSlot(slot, deadline);
        return { status: 'refused', reason: 'not_configured' };
      }
      console.error('sts: github app installation lookup unavailable', {
        workload: caller.workload,
        status: installation.httpStatus,
        cause: installation.cause,
      });
      this.#failSlot(slot, deadline);
      return installation.retryAfterMs === null
        ? UNAVAILABLE
        : {
            status: 'unavailable',
            retryAfterSeconds: retryAfterSeconds(installation.retryAfterMs),
          };
    }
    const created = await this.#github.createInstallationToken(
      jwt,
      installation.installationId,
      repositories,
      permissions,
      Date.now()
    );
    if (created.status === 'refused') {
      console.error('sts: github refused the github app installation token', {
        workload: caller.workload,
        status: created.httpStatus,
        reason: created.reason,
        cause: created.cause,
      });
      await this.#auditFailed(
        caller,
        grant,
        'refused',
        created.httpStatus,
        created.cause === 'other' ? null : created.cause
      );
      this.#failSlot(slot, deadline);
      return created.reason === 'not_configured'
        ? { status: 'refused', reason: 'not_configured' }
        : { status: 'denied', reason: 'grant_not_allowed' };
    }
    if (created.status === 'invalid_response') {
      // The client revokes any token it cannot verify before answering; nothing is handed over.
      console.error('sts: github app token answer cannot be verified; none is handed over', {
        workload: caller.workload,
        problem: created.problem,
        revoked: created.revoked,
      });
      await this.#auditFailed(caller, grant, 'invalid_response', null, created.problem);
      this.#failSlot(slot, deadline);
      return UNAVAILABLE;
    }
    if (created.status === 'unavailable') {
      console.error('sts: github app installation token creation unavailable', {
        workload: caller.workload,
        status: created.httpStatus,
        cause: created.cause,
      });
      this.#failSlot(slot, deadline);
      return created.retryAfterMs === null
        ? UNAVAILABLE
        : {
            status: 'unavailable',
            retryAfterSeconds: retryAfterSeconds(created.retryAfterMs),
          };
    }
    const finishedAt = Date.now();
    if (finishedAt > deadline) {
      const revoked = await this.#github.revokeInstallationToken(created.token.token);
      console.error('sts: github app token came after its budget; it is not handed over', {
        workload: caller.workload,
        revoked,
      });
      await this.#auditFailed(caller, grant, 'late', null, 'created after the mint budget');
      this.#failSlot(slot, deadline);
      return UNAVAILABLE;
    }
    try {
      await this.#audit.append(
        this.#stream,
        githubAppTokenMintedEvent({
          environment: this.#config.environment,
          caller,
          installation: grant.installation,
          repositories: created.token.repositories,
          permissions: created.token.permissions,
          expiresAt: created.token.expiresAt,
        })
      );
    } catch (error) {
      const revoked = await this.#github.revokeInstallationToken(created.token.token);
      console.error('sts: github app token audit append failed; the token is not handed over', {
        workload: caller.workload,
        reason: errorName(error),
        revoked,
      });
      this.#failSlot(slot, deadline);
      return UNAVAILABLE;
    }
    if (Date.now() > deadline) {
      // The audit row is written; the token still goes back only while STS is waiting for it.
      const revoked = await this.#github.revokeInstallationToken(created.token.token);
      console.error('sts: github app token minted but its budget ran out; it is not handed over', {
        workload: caller.workload,
        revoked,
      });
      await this.#auditFailed(caller, grant, 'late', null, 'aborted after the minted audit row');
      this.#failSlot(slot, deadline);
      return UNAVAILABLE;
    }
    this.#db
      .update(schema.githubAppToken)
      .set({ state: 'minted', expiresAt: created.token.expiresAt })
      .where(eq(schema.githubAppToken.slot, slot))
      .run();
    return {
      status: 'minted',
      token: created.token.token,
      expiresAt: created.token.expiresAt,
    };
  }

  /** Ends a failed slot; the row still counts against the hourly limit. */
  #failSlot(slot: number, deadline: number): void {
    this.#db
      .update(schema.githubAppToken)
      .set({ state: 'failed', expiresAt: deadline })
      .where(eq(schema.githubAppToken.slot, slot))
      .run();
  }

  /** Writes `github_app_token.mint_failed`; a failed append is logged only, the mint has ended. */
  async #auditFailed(
    caller: GithubAppTokenAuditCaller,
    grant: GithubAppTokenGrant,
    outcome: 'refused' | 'invalid_response' | 'late',
    httpStatus: number | null,
    problem: string | null
  ): Promise<void> {
    try {
      await this.#audit.append(
        this.#stream,
        githubAppTokenMintFailedEvent({
          environment: this.#config.environment,
          caller,
          installation: grant.installation,
          outcome,
          httpStatus,
          problem,
        })
      );
    } catch (error) {
      console.error('sts: github app token mint_failed audit append failed', {
        workload: caller.workload,
        reason: errorName(error),
      });
    }
  }

  /** The App private key from `MINTING_FOLDER`, cached like a deploy token's credential. */
  async #privateKeyForMint(): Promise<PrivateKeyRead> {
    const cached = this.#privateKey;
    if (cached !== null && Date.now() - cached.readAt < MINTING_CREDENTIAL_CACHE_MS) {
      return { status: 'ok', key: cached.key };
    }
    this.#pendingKey ??= this.#readPrivateKey().finally(() => {
      this.#pendingKey = null;
    });
    return await this.#pendingKey;
  }

  async #readPrivateKey(): Promise<PrivateKeyRead> {
    const read = await this.#manager.readMintingSecret(GITHUB_APP_PRIVATE_KEY_SECRET);
    if (read.status === 'missing') {
      this.#privateKey = null;
      return { status: 'missing', detail: `${GITHUB_APP_PRIVATE_KEY_SECRET} is missing` };
    }
    if (read.status !== 'ok') {
      return { status: 'unavailable', detail: read.detail };
    }
    const key = await importAppPrivateKey(read.value);
    if (key === null) {
      this.#privateKey = null;
      return { status: 'missing', detail: 'the app key is not an RSA private key' };
    }
    this.#privateKey = { key, readAt: Date.now() };
    return { status: 'ok', key };
  }

  /** Mints and caches STS's own short-lived service token for `services/github-relay`. */
  async #relayTokenForGithub(): Promise<string | null> {
    const cached = this.#relayToken;
    if (cached !== null && Date.now() < cached.renewAt) return cached.token;
    this.#pendingRelayToken ??= this.#mintRelayToken().finally(() => {
      this.#pendingRelayToken = null;
    });
    return await this.#pendingRelayToken;
  }

  async #mintRelayToken(): Promise<string | null> {
    const outcome = await callWithDeadline(
      async () =>
        await getTokenSignerStub(this.env, this.#config, pickTokenSignerShard()).mint({
          environment: this.#config.environment,
          workload: STS_INTERNAL_WORKLOAD,
          identity: 'sts-internal',
          attestationExp: null,
          request: {
            tokens: [
              {
                audience: STS_GITHUB_RELAY_STS_GITHUB_APP_MINT.audience,
                scope: STS_GITHUB_RELAY_STS_GITHUB_APP_MINT.scope,
              },
            ],
          },
        }),
      TOKEN_SIGNER_DEADLINE_MS
    );
    if (outcome.status !== 'answered' || outcome.value.status !== 'signed') {
      console.error('sts: github relay service token mint failed', {
        outcome: outcome.status === 'answered' ? outcome.value.status : outcome.status,
      });
      return null;
    }
    const issued = outcome.value.tokens[0];
    if (issued === undefined) return null;
    const nowMs = Date.now();
    const expiresAtMs = issued.expiresAt * 1000;
    const renewAt = nowMs + Math.floor((expiresAtMs - nowMs) * SERVICE_TOKEN_RENEW_FRACTION);
    this.#relayToken = { token: issued.token, renewAt };
    return issued.token;
  }

  /** The installation id behind a policy's installation name, resolved once per cache period. */
  async #installationFor(
    jwt: string,
    name: string,
    installationConfig: GithubAppInstallationConfig
  ): Promise<
    | { status: 'ok'; installationId: number }
    | {
        status: 'not_configured';
        problem: string;
        httpStatus: number | null;
        cause: GithubAppTokenFailureCause;
      }
    | {
        status: 'unavailable';
        retryAfterMs: number | null;
        httpStatus: number | null;
        cause: GithubAppTokenFailureCause;
      }
  > {
    const cached = this.#installation;
    if (
      cached !== null &&
      cached.name === name &&
      Date.now() - cached.readAt < MINTING_CREDENTIAL_CACHE_MS
    ) {
      return { status: 'ok', installationId: cached.id };
    }
    const lookup = await this.#github.installation(
      jwt,
      installationConfig.owner,
      installationConfig.slug
    );
    if (lookup.status !== 'ok') return lookup;
    this.#installation = { name, id: lookup.installation.installationId, readAt: Date.now() };
    return { status: 'ok', installationId: lookup.installation.installationId };
  }

  /**
   * The refusal for a workload at its limits. Without `maxPerRun`, all its mints in the last hour
   * count. Under `maxPerRun`, each other run attempt counts once against `maxPerHour`, so the
   * parallel jobs of one run never spend each other's slots, and the caller's own attempt may make
   * `maxPerRun` mints in the hour (`run_limit` beyond).
   */
  #limitFor(
    caller: GithubAppTokenAuditCaller,
    grant: GithubAppTokenGrant,
    now: number
  ): GithubAppTokenMintResult | null {
    const rows = this.#db
      .select({
        runId: schema.githubAppToken.runId,
        runAttempt: schema.githubAppToken.runAttempt,
        createdAt: schema.githubAppToken.createdAt,
      })
      .from(schema.githubAppToken)
      .where(
        and(
          eq(schema.githubAppToken.workload, caller.workload),
          gt(schema.githubAppToken.createdAt, now - HOUR_MS)
        )
      )
      .orderBy(asc(schema.githubAppToken.createdAt))
      .all();
    if (grant.maxPerRun === undefined) {
      if (rows.length >= grant.maxPerHour) {
        const freeing = rows[rows.length - grant.maxPerHour];
        return {
          status: 'limited',
          reason: 'rate_limited',
          retryAfterSeconds: retryAfterSeconds(freeing.createdAt + HOUR_MS - now),
        };
      }
      return null;
    }
    const ownKey = runKey(caller.run.runId, caller.run.runAttempt);
    const own = rows.filter(row => runKey(row.runId, row.runAttempt) === ownKey);
    if (own.length >= grant.maxPerRun) {
      const freeing = own[own.length - grant.maxPerRun];
      return {
        status: 'limited',
        reason: 'run_limit',
        retryAfterSeconds: retryAfterSeconds(freeing.createdAt + HOUR_MS - now),
      };
    }
    const others = new Map<string, number>();
    for (const row of rows) {
      const key = runKey(row.runId, row.runAttempt);
      if (key === ownKey) continue;
      others.set(key, row.createdAt);
    }
    if (own.length === 0 && others.size >= grant.maxPerHour) {
      const leaving = [...others.values()].sort((left, right) => left - right);
      const freeing = leaving[leaving.length - grant.maxPerHour];
      return {
        status: 'limited',
        reason: 'rate_limited',
        retryAfterSeconds: retryAfterSeconds(freeing + HOUR_MS - now),
      };
    }
    return null;
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    let failed = false;
    try {
      await this.#audit.relay(this.#stream);
    } catch (error) {
      failed = true;
      console.warn('sts: github app token audit relay failed; rows stay for the next alarm', {
        reason: errorName(error),
      });
    }
    this.#db
      .delete(schema.githubAppToken)
      .where(lt(schema.githubAppToken.createdAt, now - GITHUB_APP_TOKEN_ROW_RETENTION_MS))
      .run();
    this.#audit.pruneIfDue(now);
    await this.#scheduleAlarm(Date.now(), failed);
  }

  async #scheduleAlarm(now: number, failed: boolean): Promise<void> {
    let target = Number.POSITIVE_INFINITY;
    if (this.#audit.hasUnrelayed()) {
      target = now + (failed ? RELAY_RETRY_MS : RELAY_DELAY_MS);
    } else if (this.#audit.hasRows()) {
      target = Math.max(now + 1_000, this.#audit.nextPruneAt());
    }
    if (target === Number.POSITIVE_INFINITY) return;
    target = Math.max(target, now + 1_000);
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > target) await this.ctx.storage.setAlarm(target);
  }
}
