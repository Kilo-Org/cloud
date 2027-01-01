import { fetchWithTimeout, readBoundedBody } from '@kilocode/worker-utils';
import { z } from 'zod';
import {
  MANAGER_LOGIN_PATH,
  ManagerLoginResponseSchema,
  isMintingFolder,
} from '@kilocode/sts-contracts';
import type { SHARED_SECRET_FOLDER_PATH } from '@kilocode/sts-contracts';
import { MANAGER_FETCH_TIMEOUT_MS, MINTING_FOLDER } from '../constants';
import { parseRetryAfterMs } from '../retry-after';
import type { ManagerConfig } from '../env';
import { currentTraceContext, withTraceRequestInit } from '../trace';
import { hasSecretReferenceSyntax } from './reference';

/**
 * One minting credential; its value stays in the calling mint object's memory (`DeployTokenDO`,
 * `GithubAppTokenDO`, or `DbMigrationLeaseDO`).
 */
export type MintingSecretRead =
  | { status: 'ok'; value: string }
  | { status: 'missing' }
  | { status: 'unreachable'; detail: string; retryAfterMs: number | null };

/** The folders the refresher reads in each environment (design 4.2); `/ci` only for GitHub policies. */
export type ManagerFolder = '/workloads' | typeof SHARED_SECRET_FOLDER_PATH | '/ci';

const SecretSchema = z.object({
  id: z.string().min(1),
  secretKey: z.string().min(1),
  secretValue: z.string(),
  version: z.number().int().nonnegative(),
  type: z.string(),
  secretPath: z.string().optional(),
  secretValueHidden: z.boolean(),
});

const ListResponseSchema = z.object({ secrets: z.array(SecretSchema) });

const NotFoundSchema = z.object({ error: z.string() });

/** One secret as the manager stores it in one folder. This exact shape is sealed into folder
 * snapshots (`FolderCopySchema` is strict), so CRUD-only fields must never join it. */
export const ManagerEntrySchema = z.strictObject({
  path: z.string(),
  name: z.string(),
  id: z.string(),
  version: z.number().int().nonnegative(),
  value: z.string(),
});

export type ManagerEntry = z.infer<typeof ManagerEntrySchema>;

export type FolderRead =
  | { status: 'fresh'; entries: ManagerEntry[]; hidden: number; etag: string | null }
  | { status: 'not_modified' }
  | { status: 'unreachable'; detail: string; retryAfterMs: number | null };

/** A CRUD-only entry: `updatedAt` exists only on this projection, never on snapshot entries. */
export type CrudEntry = ManagerEntry & { updatedAt: string | null };

export type CrudFolderRead =
  | { status: 'fresh'; entries: CrudEntry[]; hidden: number }
  | { status: 'unreachable'; detail: string };

export type CrudEnvironmentsRead =
  | { status: 'fresh'; environments: string[] }
  | { status: 'unreachable'; detail: string };

/**
 * The delete gate's streamed cross-environment scan result. `referenced` is the caller's
 * per-entry predicate verdict; `imported` is true when any folder, in any environment,
 * imports secrets from `(targetEnvironment, targetFolder)` of this project.
 */
export type CrudDeleteScanRead =
  | { status: 'fresh'; referenced: boolean; imported: boolean; hidden: number }
  | { status: 'unreachable'; detail: string };

const FolderListResponseSchema = z.looseObject({
  folders: z.array(z.looseObject({ name: z.string().min(1) })),
});

const ProjectResponseSchema = z.looseObject({
  project: z.looseObject({
    environments: z.array(z.looseObject({ slug: z.string().min(1) })),
  }),
});

const SecretImportsResponseSchema = z.looseObject({
  secretImports: z.array(
    z.looseObject({
      importPath: z.string(),
      importEnv: z.looseObject({
        slug: z.string().min(1),
        projectId: z.string().min(1),
      }),
    })
  ),
});

type SecretImport = { importPath: string; importEnvSlug: string; importProjectId: string };

const CRUD_MAX_FOLDERS = 512;
/** Aggregate inventory ceiling across every folder of one metadata read. */
export const CRUD_INVENTORY_MAX_ENTRIES = 50_000;
const CRUD_MAX_FOLDER_DEPTH = 20;
const CRUD_FOLDER_CONCURRENCY = 8;

type LoginFn = (deadlineMs?: number) => Promise<string>;
type TaskScheduler = <T>(task: () => Promise<T>) => Promise<T | undefined>;

/**
 * Maps `items` through `map`, `CRUD_FOLDER_CONCURRENCY` at a time, passing each completed batch to
 * `visit`. Returning a defined value from `visit` stops iteration immediately; otherwise the batch
 * reference goes out of scope before the next batch starts, keeping peak retention at one batch.
 */
async function forEachBatch<T, R, S>(
  items: readonly T[],
  map: (item: T) => Promise<R>,
  visit: (batch: R[]) => S | undefined
): Promise<S | undefined> {
  for (let at = 0; at < items.length; at += CRUD_FOLDER_CONCURRENCY) {
    const batch = await Promise.all(
      items.slice(at, at + CRUD_FOLDER_CONCURRENCY).map(item => map(item))
    );
    const stop = visit(batch);
    if (stop !== undefined) return stop;
  }
  return undefined;
}

/** Shares one concurrency budget across independent operations without oversubscribing it. */
class TaskLimiter {
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly max: number) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active < this.max) {
      this.active += 1;
    } else {
      await new Promise<void>(resolve => {
        this.waiting.push(resolve);
      });
    }
    try {
      return await task();
    } finally {
      const next = this.waiting.shift();
      if (next === undefined) this.active -= 1;
      else next();
    }
  }
}

function schedulerFromLimiter(
  limiter: TaskLimiter,
  isStopped: () => boolean = () => false
): TaskScheduler {
  return async function scheduleTask<T>(task: () => Promise<T>): Promise<T | undefined> {
    return limiter.run(async () => (isStopped() ? undefined : await task()));
  };
}

export type CrudMetadata = {
  folder: string;
  key: string;
  version: number;
  updatedAt: string | null;
};

export type CrudMetadataRead =
  | { status: 'fresh'; secrets: CrudMetadata[]; hidden: number }
  | { status: 'unreachable'; detail: string };

/** Outcome of one secret-CRUD write or delete; values never ride along. */
export type CrudWriteResult =
  | { status: 'ok'; version: number }
  | { status: 'conflict' }
  | { status: 'not_found' }
  | {
      status: 'unreachable';
      detail: string;
      mutationOutcome?: 'not_applied' | 'unknown';
    };

const CrudSecretSchema = z.looseObject({
  id: z.string().min(1),
  secretKey: z.string().min(1),
  secretValue: z.string().optional(),
  version: z.number().int().nonnegative(),
  type: z.string(),
  secretPath: z.string().optional(),
  secretValueHidden: z.boolean().optional(),
  updatedAt: z.string().optional(),
});

const CrudListResponseSchema = z.looseObject({ secrets: z.array(CrudSecretSchema) });

/** A completed mutation answers the written secret; anything else (approval, pending) refuses. */
const CrudWriteResponseSchema = z.looseObject({
  secret: z.looseObject({
    id: z.string().min(1),
    version: z.number().int().positive(),
  }),
});

const CRUD_READ_MAX_BYTES = 8 * 1024 * 1024;
const CRUD_METADATA_MAX_BYTES = 4 * 1024 * 1024;
/** A mutation answer can echo the written 32 KiB value at worst-case JSON escaping plus envelope. */
const CRUD_MUTATION_MAX_BYTES = 256 * 1024;

type CappedJsonResult =
  | { ok: true; value: unknown }
  | { ok: false; reason: 'too_large' | 'invalid' };

/** Reads a JSON body only up to `limit` bytes, distinguishing overflow from invalid JSON. */
async function readCappedJsonResult(response: Response, limit: number): Promise<CappedJsonResult> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    void response.body?.cancel().catch(() => undefined);
    return { ok: false, reason: 'too_large' };
  }
  if (response.body === null) return { ok: false, reason: 'invalid' };
  const read = await readBoundedBody(response.body, limit);
  if (!read.ok) {
    if (read.reason === 'too_large') return { ok: false, reason: 'too_large' };
    // A mid-body disconnect is a transport failure, never a parsed answer: callers settle
    // their execution claim from this typed error instead of hanging.
    throw new ManagerUnreachableError('manager response stream failed', null);
  }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(read.bytes)) };
  } catch {
    return { ok: false, reason: 'invalid' };
  }
}

/** Reads a JSON body only up to `limit` bytes; null on overflow or invalid JSON (never partial). */
async function readCappedJson(response: Response, limit: number): Promise<unknown> {
  const result = await readCappedJsonResult(response, limit);
  return result.ok ? result.value : null;
}

/** Races one shared manager operation against this caller's deadline, without cancelling it. */
async function raceManagerDeadline<T>(promise: Promise<T>, deadlineMs: number): Promise<T> {
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) {
    // The operation keeps running for its owner; observe its eventual rejection so it never
    // surfaces as an unhandled rejection after this caller has already failed closed.
    void promise.catch(() => undefined);
    throw new ManagerUnreachableError('manager operation deadline exceeded', null);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new ManagerUnreachableError('manager operation deadline exceeded', null)),
          remainingMs
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Tokens are reused until this long before they expire (design 4.2: they live 10 minutes). */
const TOKEN_EXPIRY_MARGIN_MS = 60_000;

class ManagerUnreachableError extends Error {
  constructor(
    readonly detail: string,
    readonly retryAfterMs: number | null,
    readonly requestNotSent = false
  ) {
    super(detail);
    this.name = 'ManagerUnreachableError';
  }
}

/** Status-only detail: no response body is kept, because a body can echo request data. */
function unreachableFor(response: Response, action: string): ManagerUnreachableError {
  void response.body?.cancel().catch(() => undefined);
  return new ManagerUnreachableError(
    `manager ${action} failed with status ${response.status}`,
    response.status === 429 ? parseRetryAfterMs(response) : null
  );
}

/**
 * One manager request. Without `deadlineMs` it is bounded by `MANAGER_FETCH_TIMEOUT_MS`;
 * with one, by whichever comes first, and an already-passed deadline fails without a fetch.
 */
async function managerFetch(
  input: URL | string,
  init: RequestInit,
  deadlineMs?: number
): Promise<Response> {
  const remainingMs = deadlineMs === undefined ? Number.POSITIVE_INFINITY : deadlineMs - Date.now();
  if (remainingMs <= 0) {
    throw new ManagerUnreachableError('manager operation deadline exceeded', null, true);
  }
  try {
    // Workerd rejects `redirect: 'error'` ("Invalid redirect value") before sending. `manual` is the
    // strongest mode it has: a redirect arrives as a 3xx answer, which every caller refuses as a
    // failure, so the Bearer token is never sent on to the redirect's target.
    return await fetchWithTimeout(
      fetch,
      input,
      withTraceRequestInit({ ...init, redirect: 'manual' }, currentTraceContext()),
      Math.min(MANAGER_FETCH_TIMEOUT_MS, remainingMs)
    );
  } catch (error) {
    if (error instanceof ManagerUnreachableError) throw error;
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    throw new ManagerUnreachableError(
      timedOut ? 'manager request timed out' : 'manager request failed',
      null
    );
  }
}

type AccessToken = { value: string; expiresAt: number; generation: number };

/**
 * Plain-REST client for Infisical Cloud. It logs in with Infisical JWT Auth using a JWT the
 * signer object issues and keeps the access token until shortly before it expires. When
 * `sharePendingLogin` is true (the default), concurrent logins merge into one; when false,
 * unrelated callers never share a pending login, though requests within one multi-request
 * operation still share a single login. Access tokens stay inside this instance; secret values
 * are returned to callers by the public read methods (`readFolder`, `readMintingSecret`,
 * `readFolderForCrud`, and others).
 */
export class InfisicalClient {
  private token: AccessToken | null = null;
  private pendingLogin: Promise<AccessToken> | null = null;
  private tokenGeneration = 0;
  /**
   * A Durable Object owns its client and may merge concurrent logins into one. A Worker-scope
   * client (secret CRUD) serves unrelated requests, so one caller's login must never join or
   * strand another's; it reuses only the cached token.
   */
  private readonly sharePendingLogin: boolean;

  constructor(
    private readonly config: ManagerConfig,
    private readonly signLoginJwt: () => Promise<string>,
    options: { sharePendingLogin?: boolean } = {}
  ) {
    this.sharePendingLogin = options.sharePendingLogin ?? true;
  }

  private invalidateToken(): void {
    if (this.token === null) return;
    this.token = null;
    // Tell every in-flight operation that its memoized token is no longer valid.
    this.tokenGeneration += 1;
  }

  private loginToken(deadlineMs?: number): Promise<AccessToken> {
    const cached = this.token;
    if (cached !== null && cached.expiresAt - TOKEN_EXPIRY_MARGIN_MS > Date.now()) {
      return Promise.resolve(cached);
    }
    if (!this.sharePendingLogin) return this.performLogin(deadlineMs);
    if (this.pendingLogin !== null) {
      // Joining another caller's login: it keeps running for them, but this caller only
      // waits out its own remaining budget.
      return deadlineMs === undefined
        ? this.pendingLogin
        : raceManagerDeadline(this.pendingLogin, deadlineMs);
    }
    const pending = this.performLogin(deadlineMs).finally(() => {
      this.pendingLogin = null;
    });
    this.pendingLogin = pending;
    return pending;
  }

  private login(deadlineMs?: number): Promise<string> {
    const cached = this.token;
    if (cached !== null && cached.expiresAt - TOKEN_EXPIRY_MARGIN_MS > Date.now()) {
      return Promise.resolve(cached.value);
    }
    return this.loginToken(deadlineMs).then(token => token.value);
  }

  /**
   * A login function scoped to one multi-request operation. Worker-scope clients still never
   * merge unrelated callers, but every request of the same operation shares one pending login.
   */
  private createOperationLogin(): LoginFn {
    let token: AccessToken | null = null;
    let pending: Promise<string> | null = null;
    return deadlineMs => {
      if (token !== null) {
        if (
          token.generation === this.tokenGeneration &&
          token.expiresAt - TOKEN_EXPIRY_MARGIN_MS > Date.now()
        ) {
          return Promise.resolve(token.value);
        }
        token = null;
      }
      const cached = this.token;
      if (cached !== null && cached.expiresAt - TOKEN_EXPIRY_MARGIN_MS > Date.now()) {
        token = cached;
        return Promise.resolve(token.value);
      }
      let current = pending;
      if (current === null) {
        const request = this.sharePendingLogin
          ? this.loginToken(deadlineMs)
          : this.performLogin(deadlineMs);
        current = request
          .then(access => {
            token = access;
            return access.value;
          })
          .finally(() => {
            pending = null;
          });
        pending = current;
      }
      return deadlineMs === undefined ? current : raceManagerDeadline(current, deadlineMs);
    };
  }

  private useLogin(login: LoginFn | undefined, deadlineMs?: number): Promise<string> {
    return login === undefined ? this.login(deadlineMs) : login(deadlineMs);
  }

  private async performLogin(deadlineMs?: number): Promise<AccessToken> {
    if (deadlineMs !== undefined && deadlineMs - Date.now() <= 0) {
      throw new ManagerUnreachableError('manager operation deadline exceeded', null);
    }
    let jwt: string;
    try {
      jwt = await this.signLoginJwt();
    } catch {
      throw new ManagerUnreachableError('login JWT could not be signed', null);
    }
    // https://infisical.com/docs/api-reference/endpoints/jwt-auth/login
    const response = await managerFetch(
      `${this.config.baseUrl}${MANAGER_LOGIN_PATH}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identityId: this.config.identityId, jwt }),
      },
      deadlineMs
    );
    if (!response.ok) throw unreachableFor(response, 'login');
    const parsed = ManagerLoginResponseSchema.safeParse(await readCappedJson(response, 64 * 1024));
    if (!parsed.success) {
      throw new ManagerUnreachableError('manager login response did not match', null);
    }
    const token = {
      value: parsed.data.accessToken,
      expiresAt: Date.now() + parsed.data.expiresIn * 1000,
      generation: this.tokenGeneration,
    };
    this.token = token;
    return token;
  }

  /**
   * Reads one folder and everything below it. A folder the manager does not have is an empty
   * folder; a transport failure, a timeout, 429, 5xx, a refused login, another 4xx or a malformed
   * body is unreachable. https://infisical.com/docs/api-reference/endpoints/secrets/list
   * The minting credentials under `MINTING_FOLDER` never leave this method: the `/ci` read drops
   * them before anything else sees them (README "Cloudflare deploy tokens").
   */
  async readFolder(folder: ManagerFolder, ifNoneMatch: string | null): Promise<FolderRead> {
    try {
      return await this.performRead(folder, true, ifNoneMatch);
    } catch (error) {
      if (error instanceof ManagerUnreachableError) {
        return { status: 'unreachable', detail: error.detail, retryAfterMs: error.retryAfterMs };
      }
      throw error;
    }
  }

  /**
   * Reads one minting credential from `MINTING_FOLDER` itself, nothing below it. `missing` when the
   * folder or the name is absent, hidden from this identity, or a value in reference syntax.
   */
  async readMintingSecret(name: string): Promise<MintingSecretRead> {
    let read: FolderRead;
    try {
      read = await this.performRead(MINTING_FOLDER, false, null);
    } catch (error) {
      if (error instanceof ManagerUnreachableError) {
        return { status: 'unreachable', detail: error.detail, retryAfterMs: error.retryAfterMs };
      }
      throw error;
    }
    if (read.status !== 'fresh') {
      return { status: 'unreachable', detail: 'manager answered 304', retryAfterMs: null };
    }
    const entry = read.entries.find(
      candidate => candidate.path === MINTING_FOLDER && candidate.name === name
    );
    if (entry === undefined || entry.value === '' || hasSecretReferenceSyntax(entry.value)) {
      return { status: 'missing' };
    }
    return { status: 'ok', value: entry.value };
  }

  /**
   * Every environment slug of the CRUD project (`GET /api/v1/projects/{id}`). The delete
   * scan refuses to run without this list: a reference or import pointing INTO the target
   * can sit in any environment, so an environment the scan cannot name is one it cannot
   * clear.
   */
  async listProjectEnvironmentsForCrud(deadlineMs?: number): Promise<CrudEnvironmentsRead> {
    return this.listProjectEnvironmentsForCrudWithLogin(deadlineMs);
  }

  private async listProjectEnvironmentsForCrudWithLogin(
    deadlineMs?: number,
    login?: LoginFn
  ): Promise<CrudEnvironmentsRead> {
    try {
      const token = await this.useLogin(login, deadlineMs);
      const response = await managerFetch(
        `${this.config.baseUrl}/api/v1/projects/${encodeURIComponent(this.config.projectId)}`,
        { headers: { authorization: `Bearer ${token}` } },
        deadlineMs
      );
      if (response.status === 401 || response.status === 403) this.invalidateToken();
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        return {
          status: 'unreachable',
          detail: `manager project read failed with status ${response.status}`,
        };
      }
      const parsed = ProjectResponseSchema.safeParse(
        await readCappedJson(response, CRUD_METADATA_MAX_BYTES)
      );
      if (!parsed.success) {
        return { status: 'unreachable', detail: 'manager project read response did not match' };
      }
      const environments = [...new Set(parsed.data.project.environments.map(env => env.slug))];
      if (environments.length === 0) {
        return { status: 'unreachable', detail: 'manager project lists no environments' };
      }
      return { status: 'fresh', environments };
    } catch (error) {
      if (error instanceof ManagerUnreachableError) {
        return { status: 'unreachable', detail: error.detail };
      }
      throw error;
    }
  }

  /**
   * The delete gate's Infisical scan, streamed: EVERY project environment is enumerated
   * and read folder-batch by folder-batch under one shared `deadlineMs`; each batch is
   * judged by `isReference` (and its imports against the target) and its plaintext dropped
   * before the next batch is fetched, so the values of at most one batch are ever held.
   * Any unreadable environment, folder or import list — including a folder that vanishes
   * mid-scan — fails the whole scan closed. `/ci/minting` is never enumerated or read, and an
   * import edge this scan cannot inspect (another project's folder, or `/ci/minting`) inside
   * the delete's own template closure adds to `hidden`, so the caller refuses the delete with
   * incomplete visibility instead of judging a template it never read.
   */
  async scanForDelete(params: {
    targetEnvironmentSlug: string;
    targetFolder: string;
    isReference: (environmentSlug: string, entry: CrudEntry) => boolean;
    /**
     * Whether an entry's value names the target in the bare grammar that Infisical resolves
     * against the entry's own folder. Across project environments, the scan evaluates a
     * template closure consisting of the target folder itself, every folder that transitively
     * imports the target folder (consumers), and every folder transitively imported by any
     * consumer (because Infisical v4 resolves an imported template's relative `${KEY}` against
     * the destination folder first). The caller supplies this predicate, and the scan marks
     * `referenced = true` when any matching entry lies in that template closure.
     */
    isRelativeTargetReference?: (environmentSlug: string, entry: CrudEntry) => boolean;
    deadlineMs: number;
  }): Promise<CrudDeleteScanRead> {
    const login = this.createOperationLogin();
    try {
      await login(params.deadlineMs);
    } catch (error) {
      if (error instanceof ManagerUnreachableError) {
        return { status: 'unreachable', detail: error.detail };
      }
      throw error;
    }
    const environments = await this.listProjectEnvironmentsForCrudWithLogin(
      params.deadlineMs,
      login
    );
    if (environments.status !== 'fresh') return environments;
    if (!environments.environments.includes(params.targetEnvironmentSlug)) {
      return {
        status: 'unreachable',
        detail: 'manager project does not list the target environment',
      };
    }
    const folderKey = (environmentSlug: string, folder: string) =>
      `${environmentSlug}\u0000${folder.replace(/(.)\/+$/, '$1')}`;
    // Every (environment, folder) importing another folder of this project, and the folders
    // whose own values name the target in the import-relative bare grammar.
    const importEdges = new Map<string, string[]>();
    const relativeSources = new Set<string>();
    // Folders whose import list names a source this scan never reads: another project's folder,
    // or `/ci/minting`, which the scan skips by design. A template behind such an edge could
    // hold a value naming the target, so its presence in the delete closure fails the scan.
    const uninspectedImporters = new Set<string>();
    let referenced = false;
    let imported = false;
    let hidden = 0;
    let failure: { status: 'unreachable'; detail: string } | undefined;
    const recordFailure = (next: { status: 'unreachable'; detail: string }) => {
      if (failure === undefined) failure = next;
    };
    const limiter = new TaskLimiter(CRUD_FOLDER_CONCURRENCY);
    const schedule = schedulerFromLimiter(limiter, () => failure !== undefined);
    await Promise.all(
      environments.environments.map(async environmentSlug => {
        if (failure !== undefined) return;
        const folders = await this.enumerateFolders(environmentSlug, params.deadlineMs, {
          schedule,
          login,
          reportFailure: recordFailure,
        });
        if (failure !== undefined) return;
        if (folders.status !== 'fresh') {
          recordFailure(folders);
          return;
        }
        await Promise.all(
          folders.folders.map(folder =>
            schedule(async () => {
              const [read, imports] = await Promise.all([
                this.performCrudRead({
                  folder,
                  recursive: false,
                  environmentSlug,
                  viewValues: true,
                  deadlineMs: params.deadlineMs,
                  missingFolder: 'fail',
                  login,
                }),
                this.listImports(environmentSlug, folder, params.deadlineMs, login),
              ]);
              if (failure !== undefined) return;
              if (read.status !== 'fresh') {
                recordFailure({ status: 'unreachable', detail: read.detail });
                return;
              }
              if (imports === null) {
                recordFailure({
                  status: 'unreachable',
                  detail: 'manager secret-imports read failed',
                });
                return;
              }
              hidden += read.hidden;
              const key = folderKey(environmentSlug, folder);
              if (
                imports.some(
                  entry =>
                    entry.importProjectId !== this.config.projectId ||
                    isMintingFolder(entry.importPath.replace(/(.)\/+$/, '$1'))
                )
              ) {
                uninspectedImporters.add(key);
              }
              const projectImports = imports.filter(
                entry => entry.importProjectId === this.config.projectId
              );
              if (projectImports.length > 0) {
                importEdges.set(
                  key,
                  projectImports.map(entry => folderKey(entry.importEnvSlug, entry.importPath))
                );
              }
              for (const entry of read.entries) {
                if (params.isReference(environmentSlug, entry)) referenced = true;
                if (
                  params.isRelativeTargetReference !== undefined &&
                  params.isRelativeTargetReference(environmentSlug, entry)
                ) {
                  relativeSources.add(key);
                }
              }
              for (const entry of imports) {
                if (
                  entry.importEnvSlug === params.targetEnvironmentSlug &&
                  entry.importProjectId === this.config.projectId &&
                  entry.importPath.replace(/(.)\/+$/, '$1') === params.targetFolder
                ) {
                  imported = true;
                }
              }
            })
          )
        );
      })
    );
    if (failure !== undefined) return failure;
    // 1) Every folder that holds or transitively imports the target folder (`consumers`).
    // 2) Every folder transitively imported BY any consumer (`templates`): Infisical v4 resolves
    //    an imported template's relative `${KEY}` against the destination folder first, so a
    //    bare `${KEY}` in either a consumer or any template imported into a consumer resolves to
    //    the delete target.
    const targetKey = folderKey(params.targetEnvironmentSlug, params.targetFolder);
    // Reverse adjacency built once: importer lookup per node stays linear in the edge count.
    const importersOf = new Map<string, string[]>();
    for (const [importer, importedSources] of importEdges) {
      for (const source of importedSources) {
        const importers = importersOf.get(source);
        if (importers === undefined) importersOf.set(source, [importer]);
        else importers.push(importer);
      }
    }
    const consumers = new Set([targetKey]);
    const consumerQueue = [targetKey];
    while (consumerQueue.length > 0) {
      const current = consumerQueue.pop();
      if (current === undefined) continue;
      for (const importer of importersOf.get(current) ?? []) {
        if (consumers.has(importer)) continue;
        consumers.add(importer);
        consumerQueue.push(importer);
      }
    }
    const templates = new Set(consumers);
    const templateQueue = [...consumers];
    while (templateQueue.length > 0) {
      const current = templateQueue.pop();
      if (current === undefined) continue;
      for (const source of importEdges.get(current) ?? []) {
        if (templates.has(source)) continue;
        templates.add(source);
        templateQueue.push(source);
      }
    }
    if (!referenced) {
      for (const source of relativeSources) {
        if (!templates.has(source)) continue;
        referenced = true;
        break;
      }
    }
    // A template we never read can hold a value naming the target, so any uninspected import
    // edge inside the closure makes the visibility incomplete: `serve.ts` fails the delete
    // closed rather than admitting one this scan cannot judge. Edges outside the closure are
    // irrelevant to this delete and never block it.
    for (const template of templates) {
      if (!uninspectedImporters.has(template)) continue;
      hidden += 1;
      break;
    }
    return { status: 'fresh', referenced, imported, hidden };
  }

  private async listImports(
    environmentSlug: string,
    folder: string,
    deadlineMs?: number,
    login?: LoginFn
  ): Promise<SecretImport[] | null> {
    try {
      const token = await this.useLogin(login, deadlineMs);
      // v2: v1 omits `importEnv.projectId`, which the delete gate matches on.
      const url = new URL(`${this.config.baseUrl}/api/v2/secret-imports`);
      url.searchParams.set('projectId', this.config.projectId);
      url.searchParams.set('environment', environmentSlug);
      url.searchParams.set('path', folder);
      const response = await managerFetch(
        url,
        { headers: { authorization: `Bearer ${token}` } },
        deadlineMs
      );
      if (response.status === 401 || response.status === 403) this.invalidateToken();
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        return null;
      }
      const parsed = SecretImportsResponseSchema.safeParse(
        await readCappedJson(response, CRUD_METADATA_MAX_BYTES)
      );
      if (!parsed.success) return null;
      return parsed.data.secretImports.map(entry => ({
        importPath: entry.importPath,
        importEnvSlug: entry.importEnv.slug,
        importProjectId: entry.importEnv.projectId,
      }));
    } catch {
      return null;
    }
  }

  /**
   * Breadth-first folder enumeration from `/` via `GET /api/v1/folders`. `/ci/minting`
   * and its descendants are skipped BEFORE queueing, so no read ever names them; a depth
   * beyond the manager's own ceiling, an oversized tree, or any listing failure refuses.
   */
  private async enumerateFolders(
    environmentSlug: string,
    deadlineMs?: number,
    options: {
      schedule?: TaskScheduler;
      login?: LoginFn;
      reportFailure?: (failure: { status: 'unreachable'; detail: string }) => void;
    } = {}
  ): Promise<{ status: 'fresh'; folders: string[] } | { status: 'unreachable'; detail: string }> {
    const limiter = new TaskLimiter(CRUD_FOLDER_CONCURRENCY);
    const schedule = options.schedule ?? schedulerFromLimiter(limiter);
    const folders: string[] = ['/'];
    const seen = new Set<string>(folders);
    let frontier: string[] = ['/'];
    while (frontier.length > 0) {
      const next: string[] = [];
      const failure = await forEachBatch(
        frontier,
        async folder => {
          const children = await schedule(async () => {
            const listed = await this.listSubfolders(
              environmentSlug,
              folder,
              deadlineMs,
              options.login
            );
            if (listed === null) {
              options.reportFailure?.({
                status: 'unreachable',
                detail: 'manager folder list failed',
              });
            }
            return listed;
          });
          return { folder, children };
        },
        listings => {
          for (const { folder, children } of listings) {
            if (children === undefined) continue;
            if (children === null) {
              return { status: 'unreachable', detail: 'manager folder list failed' } as const;
            }
            for (const name of children) {
              const child = folder === '/' ? `/${name}` : `${folder}/${name}`;
              if (isMintingFolder(child)) continue;
              if (seen.has(child)) continue;
              if (child.split('/').filter(Boolean).length > CRUD_MAX_FOLDER_DEPTH) {
                const tooDeep = {
                  status: 'unreachable' as const,
                  detail: 'manager folder tree too deep',
                };
                options.reportFailure?.(tooDeep);
                return tooDeep;
              }
              seen.add(child);
              folders.push(child);
              if (folders.length > CRUD_MAX_FOLDERS) {
                const tooLarge = {
                  status: 'unreachable' as const,
                  detail: 'manager folder tree too large',
                };
                options.reportFailure?.(tooLarge);
                return tooLarge;
              }
              next.push(child);
            }
          }
          return undefined;
        }
      );
      if (failure !== undefined) return failure;
      frontier = next;
    }
    return { status: 'fresh', folders };
  }

  private async listSubfolders(
    environmentSlug: string,
    folder: string,
    deadlineMs?: number,
    login?: LoginFn
  ): Promise<string[] | null> {
    try {
      const token = await this.useLogin(login, deadlineMs);
      const url = new URL(`${this.config.baseUrl}/api/v1/folders`);
      url.searchParams.set('workspaceId', this.config.projectId);
      url.searchParams.set('environment', environmentSlug);
      url.searchParams.set('path', folder);
      const response = await managerFetch(
        url,
        { headers: { authorization: `Bearer ${token}` } },
        deadlineMs
      );
      if (response.status === 401 || response.status === 403) this.invalidateToken();
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        return null;
      }
      const parsed = FolderListResponseSchema.safeParse(
        await readCappedJson(response, CRUD_METADATA_MAX_BYTES)
      );
      return parsed.success ? parsed.data.folders.map(entry => entry.name) : null;
    } catch {
      return null;
    }
  }

  /** Reads one folder's own rows (no recursion) for a single-target CRUD route. */
  async readFolderForCrud(
    environmentSlug: string,
    folder: string,
    deadlineMs?: number
  ): Promise<CrudFolderRead> {
    return this.performCrudRead({
      folder,
      recursive: false,
      environmentSlug,
      viewValues: true,
      deadlineMs,
    });
  }

  /**
   * Whether one key exists in one folder, without fetching values.
   * `performCrudRead` with `viewValues: false` still populates `entries` for every
   * non-minting `shared` secret even when its value is hidden, so presence is exact.
   */
  async hasSecretForCrud(
    environmentSlug: string,
    folder: string,
    key: string
  ): Promise<{ status: 'fresh'; exists: boolean } | { status: 'unreachable'; detail: string }> {
    const read = await this.performCrudRead({
      folder,
      recursive: false,
      environmentSlug,
      viewValues: false,
      missingFolder: 'empty',
    });
    if (read.status !== 'fresh') return { status: 'unreachable', detail: read.detail };
    return {
      status: 'fresh',
      exists: read.entries.some(entry => entry.path === folder && entry.name === key),
    };
  }

  /**
   * Creates every missing segment of `folder` parent-first in one environment.
   * Minting folders are hard-blocked before any fetch.
   */
  async ensureFolderForCrud(
    environmentSlug: string,
    folder: string
  ): Promise<{ status: 'ok' } | { status: 'unreachable'; detail: string }> {
    if (isMintingFolder(folder)) return { status: 'unreachable', detail: 'minting folder blocked' };
    let parentPath = '/';
    for (const name of folder.split('/').filter(Boolean)) {
      const children = await this.listSubfolders(environmentSlug, parentPath);
      if (children === null) return { status: 'unreachable', detail: 'manager folder list failed' };
      if (!children.includes(name)) {
        const created = await this.createFolder(environmentSlug, parentPath, name);
        if (!created) {
          const relisted = await this.listSubfolders(environmentSlug, parentPath);
          if (relisted?.includes(name) !== true) {
            return { status: 'unreachable', detail: 'manager folder create failed' };
          }
        }
      }
      parentPath = parentPath === '/' ? `/${name}` : `${parentPath}/${name}`;
    }
    return { status: 'ok' };
  }

  private async createFolder(
    environmentSlug: string,
    parentPath: string,
    name: string
  ): Promise<boolean> {
    try {
      const token = await this.login();
      const response = await managerFetch(`${this.config.baseUrl}/api/v1/folders`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          workspaceId: this.config.projectId,
          environment: environmentSlug,
          name,
          path: parentPath,
        }),
      });
      if (response.status === 401 || response.status === 403) this.invalidateToken();
      void response.body?.cancel().catch(() => undefined);
      return response.ok;
    } catch {
      return false;
    }
  }

  /** Metadata-only inventory: values are never fetched (`viewSecretValue=false`). */
  async listMetadataForCrud(
    environmentSlug: string,
    deadlineMs?: number
  ): Promise<CrudMetadataRead> {
    const login = this.createOperationLogin();
    try {
      await login(deadlineMs);
    } catch (error) {
      if (error instanceof ManagerUnreachableError) {
        return { status: 'unreachable', detail: error.detail };
      }
      throw error;
    }
    const recursive = await this.readRecursiveMetadataForCrud(environmentSlug, deadlineMs, login);
    if (recursive.status !== 'overflow') return recursive;
    const folders = await this.enumerateFolders(environmentSlug, deadlineMs, { login });
    if (folders.status !== 'fresh') return folders;
    const secrets: CrudMetadata[] = [];
    let hidden = 0;
    const failure = await forEachBatch(
      folders.folders,
      folder =>
        this.performCrudRead({
          folder,
          recursive: false,
          environmentSlug,
          viewValues: false,
          deadlineMs,
          login,
        }),
      reads => {
        if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
          return { status: 'unreachable', detail: 'manager operation deadline exceeded' } as const;
        }
        for (const read of reads) {
          if (read.status !== 'fresh') return read;
          hidden += read.hidden;
          for (const entry of read.entries) {
            secrets.push({
              folder: entry.path,
              key: entry.name,
              version: entry.version,
              updatedAt: entry.updatedAt,
            });
          }
          if (secrets.length > CRUD_INVENTORY_MAX_ENTRIES) {
            return {
              status: 'unreachable',
              detail: 'manager inventory too large',
            } as const;
          }
        }
        return undefined;
      }
    );
    if (failure !== undefined) return failure;
    return { status: 'fresh', secrets, hidden };
  }

  /**
   * One recursive metadata-only read of the whole environment. Only a body over the metadata
   * byte ceiling reports `overflow` so the caller can use the bounded per-folder fallback; every
   * other failure, including a missing `secretPath` on a recursive row, fails closed.
   */
  private async readRecursiveMetadataForCrud(
    environmentSlug: string,
    deadlineMs: number | undefined,
    login: LoginFn
  ): Promise<CrudMetadataRead | { status: 'overflow' }> {
    try {
      const token = await login(deadlineMs);
      const url = new URL(`${this.config.baseUrl}/api/v4/secrets`);
      url.searchParams.set('projectId', this.config.projectId);
      url.searchParams.set('environment', environmentSlug);
      url.searchParams.set('secretPath', '/');
      url.searchParams.set('recursive', 'true');
      url.searchParams.set('expandSecretReferences', 'false');
      url.searchParams.set('includeImports', 'false');
      url.searchParams.set('viewSecretValue', 'false');
      const response = await managerFetch(
        url,
        { headers: { authorization: `Bearer ${token}` } },
        deadlineMs
      );
      if (response.status === 401 || response.status === 403) this.invalidateToken();
      if (!response.ok) throw unreachableFor(response, 'crud read');
      const read = await readCappedJsonResult(response, CRUD_METADATA_MAX_BYTES);
      if (!read.ok) {
        if (read.reason === 'too_large') return { status: 'overflow' };
        throw new ManagerUnreachableError('manager crud read response did not match', null);
      }
      const parsed = CrudListResponseSchema.safeParse(read.value);
      if (!parsed.success) {
        throw new ManagerUnreachableError('manager crud read response did not match', null);
      }
      const secrets: CrudMetadata[] = [];
      let hidden = 0;
      for (const secret of parsed.data.secrets) {
        if (secret.secretPath === undefined) {
          throw new ManagerUnreachableError('manager recursive read omitted secret path', null);
        }
        const path = secret.secretPath.replace(/(.)\/+$/, '$1');
        if (isMintingFolder(path)) continue;
        if (secret.type !== 'shared') continue;
        if (secret.secretValueHidden === true) hidden += 1;
        secrets.push({
          folder: path,
          key: secret.secretKey,
          version: secret.version,
          updatedAt: secret.updatedAt ?? null,
        });
        if (secrets.length > CRUD_INVENTORY_MAX_ENTRIES) {
          throw new ManagerUnreachableError('manager inventory too large', null);
        }
      }
      return { status: 'fresh', secrets, hidden };
    } catch (error) {
      if (error instanceof ManagerUnreachableError) {
        return { status: 'unreachable', detail: error.detail };
      }
      throw error;
    }
  }

  private async performCrudRead(params: {
    folder: string;
    recursive: boolean;
    environmentSlug: string;
    viewValues: boolean;
    deadlineMs?: number;
    login?: LoginFn;
    /**
     * `empty` (single-target reads): a validated `SecretPathNotFound` 404 is an empty
     * folder. `fail` (the delete scan): the folder was just enumerated, so any 404 means
     * it vanished mid-scan and the scan must not be trusted.
     */
    missingFolder?: 'empty' | 'fail';
  }): Promise<CrudFolderRead> {
    const { folder, recursive, environmentSlug, viewValues } = params;
    try {
      const token = await this.useLogin(params.login, params.deadlineMs);
      const url = new URL(`${this.config.baseUrl}/api/v4/secrets`);
      url.searchParams.set('projectId', this.config.projectId);
      url.searchParams.set('environment', environmentSlug);
      url.searchParams.set('secretPath', folder);
      url.searchParams.set('recursive', String(recursive));
      url.searchParams.set('expandSecretReferences', 'false');
      url.searchParams.set('includeImports', 'false');
      url.searchParams.set('viewSecretValue', String(viewValues));
      const response = await managerFetch(
        url,
        { headers: { authorization: `Bearer ${token}` } },
        params.deadlineMs
      );
      const limit = viewValues ? CRUD_READ_MAX_BYTES : CRUD_METADATA_MAX_BYTES;
      if (response.status === 404 && params.missingFolder !== 'fail') {
        const body = NotFoundSchema.safeParse(await readCappedJson(response, limit));
        if (body.success && body.data.error === 'SecretPathNotFound') {
          return { status: 'fresh', entries: [], hidden: 0 };
        }
      }
      if (response.status === 404) {
        void response.body?.cancel().catch(() => undefined);
        throw new ManagerUnreachableError('manager crud read failed with status 404', null);
      }
      if (response.status === 401 || response.status === 403) this.invalidateToken();
      if (!response.ok) throw unreachableFor(response, 'crud read');
      const parsed = CrudListResponseSchema.safeParse(await readCappedJson(response, limit));
      if (!parsed.success) {
        throw new ManagerUnreachableError('manager crud read response did not match', null);
      }
      const entries: CrudEntry[] = [];
      let hidden = 0;
      for (const secret of parsed.data.secrets) {
        const path = (secret.secretPath ?? folder).replace(/(.)\/+$/, '$1');
        if (isMintingFolder(path)) continue;
        if (secret.type !== 'shared') continue;
        if (secret.secretValueHidden === true) {
          hidden += 1;
          if (viewValues) continue;
        }
        if (viewValues && secret.secretValue === undefined) {
          // Asked for plaintext and got none without a hidden marker: visibility is
          // incomplete, never an empty-string secret.
          hidden += 1;
          continue;
        }
        entries.push({
          path,
          name: secret.secretKey,
          id: secret.id,
          version: secret.version,
          value: viewValues ? (secret.secretValue ?? '') : '',
          updatedAt: secret.updatedAt ?? null,
        });
      }
      return { status: 'fresh', entries, hidden };
    } catch (error) {
      if (error instanceof ManagerUnreachableError) {
        return { status: 'unreachable', detail: error.detail };
      }
      throw error;
    }
  }

  /** Creates (`POST`) or updates (`PATCH`) one secret; the value is never returned or logged. */
  async writeSecretForCrud(params: {
    environmentSlug: string;
    folder: string;
    key: string;
    value: string;
    operation: 'create' | 'update';
    deadlineMs?: number;
  }): Promise<CrudWriteResult> {
    return this.crudMutation(params.operation === 'create' ? 'POST' : 'PATCH', params);
  }

  async deleteSecretForCrud(params: {
    environmentSlug: string;
    folder: string;
    key: string;
    deadlineMs?: number;
  }): Promise<CrudWriteResult> {
    return this.crudMutation('DELETE', params);
  }

  private async crudMutation(
    method: 'POST' | 'PATCH' | 'DELETE',
    params: {
      environmentSlug: string;
      folder: string;
      key: string;
      value?: string;
      deadlineMs?: number;
    }
  ): Promise<CrudWriteResult> {
    let mutationOutcome: 'not_applied' | 'unknown' = 'not_applied';
    try {
      const token = await this.login(params.deadlineMs);
      mutationOutcome = 'unknown';
      const response = await managerFetch(
        `${this.config.baseUrl}/api/v4/secrets/${encodeURIComponent(params.key)}`,
        {
          method,
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            projectId: this.config.projectId,
            environment: params.environmentSlug,
            secretPath: params.folder,
            type: 'shared',
            ...(params.value === undefined ? {} : { secretValue: params.value }),
          }),
        },
        params.deadlineMs
      );
      if (response.status === 401 || response.status === 403) this.invalidateToken();
      if (response.status === 404) {
        void response.body?.cancel().catch(() => undefined);
        return { status: 'not_found' };
      }
      if (response.status === 409) {
        void response.body?.cancel().catch(() => undefined);
        return { status: 'conflict' };
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        return {
          status: 'unreachable',
          detail: `manager crud write failed with status ${response.status}`,
          mutationOutcome:
            response.status === 400 || response.status === 401 || response.status === 403
              ? 'not_applied'
              : 'unknown',
        };
      }
      const body: unknown = await readCappedJson(response, CRUD_MUTATION_MAX_BYTES);
      if (typeof body === 'object' && body !== null && 'approval' in body) {
        throw new ManagerUnreachableError('manager mutation requires approval', null);
      }
      const parsed = CrudWriteResponseSchema.safeParse(body);
      if (!parsed.success) {
        throw new ManagerUnreachableError('manager mutation response did not confirm', null);
      }
      return { status: 'ok', version: parsed.data.secret.version };
    } catch (error) {
      if (error instanceof ManagerUnreachableError) {
        return {
          status: 'unreachable',
          detail: error.detail,
          mutationOutcome: error.requestNotSent ? 'not_applied' : mutationOutcome,
        };
      }
      throw error;
    }
  }

  private async performRead(
    folder: string,
    recursive: boolean,
    ifNoneMatch: string | null
  ): Promise<FolderRead> {
    const token = await this.login();
    const url = new URL(`${this.config.baseUrl}/api/v4/secrets`);
    url.searchParams.set('projectId', this.config.projectId);
    url.searchParams.set('environment', this.config.environmentSlug);
    url.searchParams.set('secretPath', folder);
    url.searchParams.set('recursive', String(recursive));
    url.searchParams.set('expandSecretReferences', 'false');
    url.searchParams.set('includeImports', 'false');
    url.searchParams.set('viewSecretValue', 'true');

    const headers = new Headers({ authorization: `Bearer ${token}` });
    if (ifNoneMatch !== null) headers.set('if-none-match', ifNoneMatch);
    const response = await managerFetch(url, { headers });

    if (response.status === 304) return { status: 'not_modified' };
    if (response.status === 404) {
      // Infisical names a missing folder `SecretPathNotFound`; any other 404 (a project or
      // environment that does not exist) is a misconfiguration and keeps the last copy.
      const body = NotFoundSchema.safeParse(await readCappedJson(response, 64 * 1024));
      if (body.success && body.data.error === 'SecretPathNotFound') {
        return { status: 'fresh', entries: [], hidden: 0, etag: null };
      }
      throw new ManagerUnreachableError('manager read failed with status 404', null);
    }
    if (response.status === 401 || response.status === 403) {
      // A revoked or rotated token must not be reused on the next attempt.
      this.invalidateToken();
    }
    if (!response.ok) throw unreachableFor(response, 'read');

    const parsed = ListResponseSchema.safeParse(
      await readCappedJson(response, CRUD_READ_MAX_BYTES)
    );
    if (!parsed.success) {
      throw new ManagerUnreachableError('manager read response did not match', null);
    }
    const entries: ManagerEntry[] = [];
    let hidden = 0;
    for (const secret of parsed.data.secrets) {
      if (recursive && secret.secretPath === undefined) {
        throw new ManagerUnreachableError('manager recursive read omitted secret path', null);
      }
      const path = (secret.secretPath ?? folder).replace(/(.)\/+$/, '$1');
      if (folder !== MINTING_FOLDER && isMintingFolder(path)) continue;
      if (secret.type !== 'shared') continue;
      if (secret.secretValueHidden) {
        hidden += 1;
        continue;
      }
      entries.push({
        path,
        name: secret.secretKey,
        id: secret.id,
        version: secret.version,
        value: secret.secretValue,
      });
    }
    return { status: 'fresh', entries, hidden, etag: response.headers.get('etag') };
  }
}
