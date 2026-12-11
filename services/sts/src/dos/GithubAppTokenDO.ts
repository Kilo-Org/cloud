import {
  GithubAppPermissionMapSchema,
  GithubRepositoryNameSchema,
  SERVICE_TOKEN_RENEW_FRACTION,
  STS_GITHUB_APP_RELAY_STS_MINT,
  STS_INTERNAL_WORKLOAD,
  StsEnvironmentSchema,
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
import { AuditLog, scheduleAlarmAt } from '../audit/log';
import {
  GITHUB_APP_INSTALLATIONS,
  GITHUB_APP_PRIVATE_KEY_SECRET,
  GITHUB_APP_TOKEN_MINT_BUDGET_MS,
  GITHUB_APP_TOKEN_RETRY_AFTER_SECONDS,
  GITHUB_APP_TOKEN_ROW_RETENTION_MS,
  MINTING_CREDENTIAL_CACHE_MS,
  STS_INTERNAL_IDENTITY,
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
import { InfisicalClient } from '../infisical/client';
import { MintingSecretCache } from '../infisical/minting-secret-cache';
import { signManagerAssertion } from '../infisical/sign-manager-assertion';
import { policyIndex } from '../policy';
import type { PolicyIndex } from '../policy/load';
import {
  GITHUB_APP_TOKEN_MAX_PER_HOUR_CEILING,
  GITHUB_APP_TOKEN_READ_ONLY_MAX_PER_HOUR_CEILING,
  GithubAppTokenGrantSchema,
  githubAppTokenGrants,
  type GithubAppTokenGrant,
} from '../policy/schema';
import { callWithDeadline } from '../rpc';
import { GithubAppTokenCallerSchema, errorName, retryAfterSeconds, runKey } from './common';
import { getTokenSignerStub, pickTokenSignerShard } from './stubs';

type GithubAppTokenDatabase = DrizzleSqliteDODatabase<typeof schema>;

const HOUR_MS = 60 * 60 * 1000;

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
  caller: GithubAppTokenCallerSchema,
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

const UNAVAILABLE = {
  status: 'unavailable',
  retryAfterSeconds: GITHUB_APP_TOKEN_RETRY_AFTER_SECONDS,
} as const;

/**
 * One object per environment (design 6.1 job 3, 4.4): it mints GitHub App installation tokens for
 * GitHub jobs and for a Vercel deployment's read-only grant, with the App's private key from
 * `MINTING_FOLDER`, signs the App JWT itself, enforces each workload's hourly and run-attempt
 * limits, and owns the `sts:<environment>:github-app-tokens` audit stream. A token is returned
 * only with its `github_app_token.minted` row committed. The App private key and its imported
 * CryptoKey live in memory only; no row or log ever holds them, the App JWT or the token. A stub
 * can call every prototype method, so everything but `mint` and `alarm` is ECMAScript-private.
 */
export class GithubAppTokenDO extends DurableObject<Env> {
  /** Test-only policy index for synthetic workloads; production reads the compiled index. */
  static policyIndexOverride: PolicyIndex | null = null;
  readonly #config: StsConfig;
  readonly #db: GithubAppTokenDatabase;
  readonly #audit: AuditLog;
  readonly #stream: string;
  readonly #manager: InfisicalClient;
  readonly #github: GithubAppTokens;
  /** The imported App key, read through the manager at most once per cache period. */
  readonly #privateKey = new MintingSecretCache<CryptoKey>(async () => {
    const read = await this.#manager.readMintingSecret(GITHUB_APP_PRIVATE_KEY_SECRET);
    if (read.status === 'missing') {
      return { status: 'missing', detail: `${GITHUB_APP_PRIVATE_KEY_SECRET} is missing` };
    }
    if (read.status !== 'ok') return { status: 'unavailable', detail: read.detail };
    const key = await importAppPrivateKey(read.value);
    if (key === null) return { status: 'missing', detail: 'the app key is not an RSA private key' };
    return { status: 'ok', value: key };
  });
  /** The installation id resolved from the App JWT; memory only. */
  #installation: { name: string; id: number; readAt: number } | null = null;
  /** Cached STS service token for `services/github-app-relay`; memory only. */
  #relayToken: { token: string; renewAt: number } | null = null;
  #pendingRelayToken: Promise<string | null> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const config = readConfig(env);
    this.#config = config;
    this.#db = drizzle(ctx.storage, { schema });
    this.#audit = new AuditLog(ctx.storage, env.AUDIT_QUEUE);
    this.#stream = `sts:${config.environment}:github-app-tokens`;
    this.#manager = new InfisicalClient(config.minting, () =>
      signManagerAssertion(env, config, 'minting')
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
    const { caller } = input;
    // This object's own compiled policy is the only grant source: the caller-supplied grant
    // only selects (by installation) among the workload's compiled grants, and the requested
    // repositories/permissions are then checked against that compiled grant below. A workload
    // with no compiled grant, or no grant for the named installation, is refused.
    const index = (this.constructor as typeof GithubAppTokenDO).policyIndexOverride ?? policyIndex;
    const bundledPolicy = index.get(input.environment, caller.workload);
    const candidates =
      bundledPolicy === null
        ? []
        : githubAppTokenGrants(bundledPolicy).filter(
            grant => grant.installation === input.grant.installation
          );
    const grant =
      candidates.find(candidate => {
        const allowedPermissions: Readonly<Record<string, 'read' | 'write' | undefined>> =
          candidate.permissions;
        return (
          input.repositories.every(repository => candidate.repositories.includes(repository)) &&
          Object.entries(input.permissions).every(([name, level]) => {
            const allowed = allowedPermissions[name];
            return allowed !== undefined && (level !== 'write' || allowed === 'write');
          })
        );
      }) ?? candidates[0];
    if (grant === undefined) return { status: 'denied', reason: 'grant_not_allowed' };
    const installationConfig: GithubAppInstallationConfig =
      GITHUB_APP_INSTALLATIONS[grant.installation];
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
    // The policy loader enforces these too; a stub caller can skip it, so the object repeats them.
    if (caller.run === null && grant.maxPerRun !== undefined) {
      return { status: 'denied', reason: 'request_exceeds_grant' };
    }
    if (caller.identity === 'github') {
      if (grant.maxPerHour > GITHUB_APP_TOKEN_MAX_PER_HOUR_CEILING) {
        return { status: 'denied', reason: 'request_exceeds_grant' };
      }
    } else {
      // Each list on its own: a narrower request must not hide a write the grant carries.
      const holdsWrite = [grant.permissions, input.permissions].some(permissions =>
        Object.values(permissions).some(level => level !== 'read')
      );
      if (grant.maxPerHour > GITHUB_APP_TOKEN_READ_ONLY_MAX_PER_HOUR_CEILING || holdsWrite) {
        return { status: 'denied', reason: 'request_exceeds_grant' };
      }
    }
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
        runId: caller.run?.runId ?? null,
        runAttempt: caller.run?.runAttempt ?? null,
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
    const key = await this.#privateKey.get();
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
      jwt = await signAppJwt(key.value, installationConfig.clientId, Date.now());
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
    if (Date.now() >= deadline) {
      // The key read and the installation lookup may have spent the budget: create no token.
      console.error('sts: github app token budget ran out before the token was created', {
        workload: caller.workload,
      });
      this.#failSlot(slot, deadline);
      return UNAVAILABLE;
    }
    const created = await this.#github.createInstallationToken(
      jwt,
      installation.installationId,
      repositories,
      permissions,
      Date.now(),
      deadline
    );
    if (created.status === 'refused') {
      this.#noteGithubRefusal(created.httpStatus);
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
      // A relay refusal (401 with the relay's error header) says nothing about the App key: the
      // relay's own token is evicted by the client.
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

  /**
   * GitHub refused the App JWT (401) or no longer knows the installation (404): drop what was
   * cached, so the next mint reads a rotated key or resolves the installation again.
   */
  #noteGithubRefusal(httpStatus: number | null): void {
    if (httpStatus === 401) this.#privateKey.invalidate();
    if (httpStatus === 404) this.#installation = null;
  }

  /** Mints and caches STS's own short-lived service token for `services/github-app-relay`. */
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
          identity: STS_INTERNAL_IDENTITY,
          attestationExp: null,
          request: {
            tokens: [
              {
                audience: STS_GITHUB_APP_RELAY_STS_MINT.audience,
                scope: STS_GITHUB_APP_RELAY_STS_MINT.scope,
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
    if (lookup.status !== 'ok') {
      // GitHub refusing the JWT or the installation is the App setup's fault; a relay refusal
      // only means the relay's own service token expired, which the client already evicted.
      if (lookup.status === 'not_configured' || lookup.cause !== 'relay_refused') {
        this.#noteGithubRefusal(lookup.httpStatus);
      }
      return lookup;
    }
    this.#installation = { name, id: lookup.installation.installationId, readAt: Date.now() };
    return { status: 'ok', installationId: lookup.installation.installationId };
  }

  /**
   * The refusal for a workload at its limits. Without `maxPerRun`, all its mints in the last hour
   * count. Under `maxPerRun`, each other run attempt counts once against `maxPerHour`, so the
   * parallel jobs of one run never spend each other's slots, and the caller's own attempt may make
   * `maxPerRun` mints in the hour (`run_limit` beyond). A Vercel deployment names no run and
   * always counts hourly (`mint` refuses a run limit for it).
   */
  #limitFor(
    caller: GithubAppTokenAuditCaller,
    grant: GithubAppTokenGrant,
    now: number
  ): GithubAppTokenMintResult | null {
    const { run } = caller;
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
    if (grant.maxPerRun === undefined || run === null) {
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
    const ownKey = runKey(run.runId, run.runAttempt);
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
    // A failed mint row no audit row follows still needs an alarm at its prune deadline; the audit
    // log has none of its own then.
    const oldest = this.#db
      .select({ createdAt: schema.githubAppToken.createdAt })
      .from(schema.githubAppToken)
      .orderBy(asc(schema.githubAppToken.createdAt))
      .limit(1)
      .get();
    const candidates = [
      this.#audit.nextAlarmAt(now, failed),
      // One past retention: the alarm deletes rows strictly older than the cutoff.
      oldest === undefined ? null : oldest.createdAt + GITHUB_APP_TOKEN_ROW_RETENTION_MS + 1,
    ].filter((at): at is number => at !== null);
    if (candidates.length === 0) return;
    await scheduleAlarmAt(this.ctx.storage, Math.max(Math.min(...candidates), now + 1_000));
  }
}
