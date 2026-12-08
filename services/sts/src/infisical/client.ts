import { z } from 'zod';
import { MANAGER_FETCH_TIMEOUT_MS, MINTING_FOLDER } from '../constants';
import type { ManagerConfig } from '../env';

/** One minting credential; its value stays in the deploy-token object's memory. */
export type MintingSecretRead =
  | { status: 'ok'; value: string }
  | { status: 'missing' }
  | { status: 'unreachable'; detail: string; retryAfterMs: number | null };

/** The folders the refresher reads in each environment (design 4.2); `/ci` only for GitHub policies. */
export type ManagerFolder = '/workloads' | '/shared' | '/ci';

const LoginResponseSchema = z.object({
  accessToken: z.string().min(1),
  expiresIn: z.number().int().positive(),
});

const SecretSchema = z.object({
  id: z.string().min(1),
  secretKey: z.string().min(1),
  secretValue: z.string(),
  version: z.number().int().nonnegative(),
  type: z.string(),
  secretPath: z.string().optional(),
  secretValueHidden: z.boolean(),
  updatedAt: z.string().optional(),
});

const ListResponseSchema = z.object({ secrets: z.array(SecretSchema) });

const NotFoundSchema = z.object({ error: z.string() });

/** One secret as the manager stores it in one folder. */
export type ManagerEntry = {
  path: string;
  name: string;
  id: string;
  version: number;
  value: string;
  updatedAt?: string | null;
};

export type FolderRead =
  | { status: 'fresh'; entries: ManagerEntry[]; hidden: number; etag: string | null }
  | { status: 'not_modified' }
  | { status: 'unreachable'; detail: string; retryAfterMs: number | null };

/** Outcome of one secret-CRUD write or delete; values never ride along. */
export type CrudWriteResult =
  | { status: 'ok'; version: number }
  | { status: 'conflict' }
  | { status: 'not_found' }
  | { status: 'unreachable'; detail: string };

const CrudWriteResponseSchema = z.looseObject({
  secret: z.looseObject({ version: z.number().int().nonnegative() }).optional(),
});

/** Tokens are reused until this long before they expire (design 4.2: they live 10 minutes). */
const TOKEN_EXPIRY_MARGIN_MS = 60_000;

class ManagerUnreachableError extends Error {
  constructor(
    readonly detail: string,
    readonly retryAfterMs: number | null
  ) {
    super(detail);
    this.name = 'ManagerUnreachableError';
  }
}

function retryAfterMs(response: Response): number | null {
  const seconds = Number(response.headers.get('retry-after'));
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
}

/** Status-only detail: no response body is kept, because a body can echo request data. */
function unreachableFor(response: Response, action: string): ManagerUnreachableError {
  return new ManagerUnreachableError(
    `manager ${action} failed with status ${response.status}`,
    response.status === 429 ? retryAfterMs(response) : null
  );
}

async function managerFetch(input: URL | string, init: RequestInit): Promise<Response> {
  try {
    // Workerd rejects `redirect: 'error'` ("Invalid redirect value") before sending. `manual` is the
    // strongest mode it has: a redirect arrives as a 3xx answer, which every caller refuses as a
    // failure, so the Bearer token is never sent on to the redirect's target.
    return await fetch(input, {
      ...init,
      redirect: 'manual',
      signal: AbortSignal.timeout(MANAGER_FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    throw new ManagerUnreachableError(
      timedOut ? 'manager request timed out' : 'manager request failed',
      null
    );
  }
}

/**
 * Plain-REST client for Infisical Cloud. It logs in with Infisical JWT Auth using a JWT the
 * signer object issues, keeps the access token until shortly before it expires, and merges
 * concurrent logins into one. Values and tokens stay inside this instance.
 */
export class InfisicalClient {
  private token: { value: string; expiresAt: number } | null = null;
  private pendingLogin: Promise<string> | null = null;

  constructor(
    private readonly config: ManagerConfig,
    private readonly signLoginJwt: () => Promise<string>
  ) {}

  private login(): Promise<string> {
    const cached = this.token;
    if (cached !== null && cached.expiresAt - TOKEN_EXPIRY_MARGIN_MS > Date.now()) {
      return Promise.resolve(cached.value);
    }
    if (this.pendingLogin !== null) return this.pendingLogin;
    const pending = this.performLogin().finally(() => {
      this.pendingLogin = null;
    });
    this.pendingLogin = pending;
    return pending;
  }

  private async performLogin(): Promise<string> {
    let jwt: string;
    try {
      jwt = await this.signLoginJwt();
    } catch {
      throw new ManagerUnreachableError('login JWT could not be signed', null);
    }
    // https://infisical.com/docs/api-reference/endpoints/jwt-auth/login
    const response = await managerFetch(`${this.config.baseUrl}/api/v1/auth/jwt-auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identityId: this.config.identityId, jwt }),
    });
    if (!response.ok) throw unreachableFor(response, 'login');
    const parsed = LoginResponseSchema.safeParse(await response.json().catch(() => null));
    if (!parsed.success) {
      throw new ManagerUnreachableError('manager login response did not match', null);
    }
    this.token = {
      value: parsed.data.accessToken,
      expiresAt: Date.now() + parsed.data.expiresIn * 1000,
    };
    return parsed.data.accessToken;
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
    if (entry === undefined || entry.value === '' || entry.value.startsWith('${')) {
      return { status: 'missing' };
    }
    return { status: 'ok', value: entry.value };
  }

  /**
   * Reads every CRUD root (`/workloads`, `/shared`, `/ci`) of one environment for secret CRUD.
   * `/ci/minting` entries are dropped by `performRead` as on every non-minting read.
   */
  async readAllForCrud(environmentSlug: string): Promise<FolderRead> {
    try {
      const entries: ManagerEntry[] = [];
      let hidden = 0;
      for (const root of ['/workloads', '/shared', '/ci'] as const) {
        const read = await this.performRead(root, true, null, environmentSlug);
        if (read.status !== 'fresh') {
          return { status: 'unreachable', detail: 'manager answered 304', retryAfterMs: null };
        }
        entries.push(...read.entries);
        hidden += read.hidden;
      }
      return { status: 'fresh', entries, hidden, etag: null };
    } catch (error) {
      if (error instanceof ManagerUnreachableError) {
        return { status: 'unreachable', detail: error.detail, retryAfterMs: error.retryAfterMs };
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
  }): Promise<CrudWriteResult> {
    return this.crudMutation(params.operation === 'create' ? 'POST' : 'PATCH', params);
  }

  async deleteSecretForCrud(params: {
    environmentSlug: string;
    folder: string;
    key: string;
  }): Promise<CrudWriteResult> {
    return this.crudMutation('DELETE', params);
  }

  private async crudMutation(
    method: 'POST' | 'PATCH' | 'DELETE',
    params: { environmentSlug: string; folder: string; key: string; value?: string }
  ): Promise<CrudWriteResult> {
    try {
      const token = await this.login();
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
        }
      );
      if (response.status === 401 || response.status === 403) this.token = null;
      if (response.status === 404) return { status: 'not_found' };
      if (response.status === 409) return { status: 'conflict' };
      if (!response.ok) throw unreachableFor(response, 'crud write');
      const parsed = CrudWriteResponseSchema.safeParse(await response.json().catch(() => ({})));
      return { status: 'ok', version: parsed.success ? (parsed.data.secret?.version ?? 0) : 0 };
    } catch (error) {
      if (error instanceof ManagerUnreachableError) {
        return { status: 'unreachable', detail: error.detail };
      }
      throw error;
    }
  }

  private async performRead(
    folder: string,
    recursive: boolean,
    ifNoneMatch: string | null,
    environmentSlug: string = this.config.environmentSlug
  ): Promise<FolderRead> {
    const token = await this.login();
    const url = new URL(`${this.config.baseUrl}/api/v4/secrets`);
    url.searchParams.set('projectId', this.config.projectId);
    url.searchParams.set('environment', environmentSlug);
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
      const body = NotFoundSchema.safeParse(await response.json().catch(() => null));
      if (body.success && body.data.error === 'SecretPathNotFound') {
        return { status: 'fresh', entries: [], hidden: 0, etag: null };
      }
      throw new ManagerUnreachableError('manager read failed with status 404', null);
    }
    if (response.status === 401 || response.status === 403) {
      // A revoked or rotated token must not be reused on the next attempt.
      this.token = null;
    }
    if (!response.ok) throw unreachableFor(response, 'read');

    const parsed = ListResponseSchema.safeParse(await response.json().catch(() => null));
    if (!parsed.success) {
      throw new ManagerUnreachableError('manager read response did not match', null);
    }
    const entries: ManagerEntry[] = [];
    let hidden = 0;
    for (const secret of parsed.data.secrets) {
      const path = (secret.secretPath ?? folder).replace(/(.)\/+$/, '$1');
      const minting = path === MINTING_FOLDER || path.startsWith(`${MINTING_FOLDER}/`);
      if (folder !== MINTING_FOLDER && minting) continue;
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
        updatedAt: secret.updatedAt ?? null,
      });
    }
    return { status: 'fresh', entries, hidden, etag: response.headers.get('etag') };
  }
}
