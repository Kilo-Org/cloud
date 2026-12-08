import { sha256Hex } from '@kilocode/worker-utils/sha256';
import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import { createHash } from 'node:crypto';
import type { GitHubEgressFetch } from '@kilocode/github-egress-client';
import { Buffer } from 'node:buffer';
import { z } from 'zod';
import {
  githubRepositoryPermissions,
  githubPermissionsAreRestricted,
  type RepositoryAccessMode,
  type WorkspaceGitHubRepositoryAccess,
} from '@kilocode/worker-utils/workspace-repository-access';
import {
  githubTaskGrantSchema,
  githubTaskScopeSchema,
  type GitHubTaskCheck,
  type GitHubTaskGrant,
  type GitHubTaskScope,
} from '@kilocode/worker-utils/github-task-grant';
import { readGitTokenServiceSecret, type GitTokenServiceSecretsEnv } from './secrets';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import type { SessionRepositoryPermissions } from './github-token-service.js';

const MAX_TASK_RESOURCE_LOOKUPS = 16;
const SCOPED_USER_TOKEN_CACHE_PREFIX = 'gh-scoped-user-token:v2:';
const SCOPED_USER_TOKEN_CACHE_TTL_MS = 30 * 60 * 1000;
const SCOPED_USER_TOKEN_EXPIRY_BUFFER_MS = 5 * 60 * 1000;
const SCOPED_USER_TOKEN_MIN_TTL_SECONDS = 60;

const CachedScopedTokenSchema = z.object({
  token: z.string().min(1),
  expiresAt: z.number(),
});

const repositorySchema = z.object({
  id: z.number().int().positive().safe(),
  node_id: z.string().min(1),
  name: z.string().min(1),
  owner: z.object({ login: z.string().min(1) }),
  permissions: z.object({ push: z.boolean().optional() }).optional(),
});
export type GitHubRepositoryScope = {
  owner: string;
  repositoryIds: number[];
  permissions?: SessionRepositoryPermissions;
};
export type GitHubTaskResourceFailure =
  | 'repository_mismatch'
  | 'ref_not_allowed'
  | 'operation_not_allowed'
  | 'source_unavailable'
  | 'invalid_task_scope'
  | 'repository_access_required'
  | 'separate_repository_requests_required'
  | 'authorization_unavailable';
export class GitHubTaskResourceError extends Error {
  constructor(readonly reason: GitHubTaskResourceFailure) {
    super(reason);
    this.name = 'GitHubTaskResourceError';
  }
}
type ResourceEnv = Pick<CloudflareEnv, 'GITHUB_APP_CLIENT_ID'> &
  GitTokenServiceSecretsEnv & {
    GITHUB_API_BASE_URL?: string;
    TOKEN_CACHE?: Pick<KVNamespace, 'get' | 'put'>;
  };

/** Resolves resource identities before any guest request receives upstream authorization. */
export class GitHubTaskResources {
  private readonly root: string;
  constructor(
    private readonly token: string,
    private readonly env: ResourceEnv,
    private readonly ctx?: SecretsExecutionContext,
    /**
     * The egress `fetch` for an installation credential. Resource lookups use it; the
     * scoped-token exchange that carries the App client secret never does.
     */
    private readonly githubFetch: GitHubEgressFetch | null = null
  ) {
    this.root = (env.GITHUB_API_BASE_URL?.trim() || 'https://api.github.com').replace(/\/+$/, '');
  }

  private async readJson(response: Response): Promise<unknown> {
    if (!response.body) throw new GitHubTaskResourceError('source_unavailable');
    const stream: ReadableStream<unknown> = response.body;
    const bytes = await readBoundedStream(
      stream.pipeThrough(
        new TransformStream<unknown, Uint8Array>({
          transform(chunk, controller) {
            if (!(chunk instanceof Uint8Array))
              throw new GitHubTaskResourceError('source_unavailable');
            controller.enqueue(chunk);
          },
        })
      ),
      1024 * 1024
    );
    if (!bytes.ok) throw new GitHubTaskResourceError('source_unavailable');
    return JSON.parse(
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.bytes)
    );
  }

  private async request(path: string, init: RequestInit = {}): Promise<unknown> {
    return await this.requestWith(this.githubFetch ?? fetch, path, init);
  }

  /** A request that must never travel through the egress, such as the App scoped-token exchange. */
  private async directRequest(path: string, init: RequestInit = {}): Promise<unknown> {
    return await this.requestWith(fetch, path, init);
  }

  private async requestWith(
    transport: typeof fetch,
    path: string,
    init: RequestInit = {}
  ): Promise<unknown> {
    try {
      const response = await transport(`${this.root}${path}`, {
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'Kilo-Git-Token-Service',
        },
        ...init,
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new GitHubTaskResourceError(
          response.status === 404 ? 'repository_mismatch' : 'source_unavailable'
        );
      }
      return await this.readJson(response);
    } catch (error) {
      if (error instanceof GitHubTaskResourceError) throw error;
      throw new GitHubTaskResourceError('source_unavailable');
    }
  }

  async publicRepository(owner: string, name: string): Promise<void> {
    let value: unknown;
    try {
      value = await this.request(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
        {
          headers: {
            Accept: 'application/vnd.github+json',
            'User-Agent': 'Kilo-Git-Token-Service',
          },
        }
      );
    } catch (error) {
      if (error instanceof GitHubTaskResourceError && error.reason === 'repository_mismatch')
        throw new GitHubTaskResourceError('repository_access_required');
      throw error;
    }
    const repository = repositorySchema.extend({ private: z.literal(false) }).safeParse(value);
    if (
      !repository.success ||
      repository.data.owner.login.toLowerCase() !== owner ||
      repository.data.name.toLowerCase() !== name
    )
      throw new GitHubTaskResourceError('repository_access_required');
  }

  async userSubjectId(): Promise<string> {
    const user = z
      .object({ id: z.number().int().positive().safe() })
      .safeParse(await this.request('/user'));
    if (!user.success) throw new GitHubTaskResourceError('authorization_unavailable');
    return String(user.data.id);
  }

  async repository(owner: string, name: string) {
    const value = await this.request(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`
    );
    const parsed = repositorySchema.safeParse(value);
    if (!parsed.success) throw new GitHubTaskResourceError('source_unavailable');
    if (parsed.data.owner.login.toLowerCase() !== owner || parsed.data.name.toLowerCase() !== name)
      throw new GitHubTaskResourceError('repository_mismatch');
    return parsed.data;
  }

  async issue(owner: string, name: string, input: GitHubTaskScope): Promise<GitHubTaskGrant> {
    const scope = githubTaskScopeSchema.safeParse(input);
    if (!scope.success) throw new GitHubTaskResourceError('invalid_task_scope');
    const repository = await this.repository(owner, name);
    if (scope.data.repositoryId !== undefined && repository.id !== scope.data.repositoryId)
      throw new GitHubTaskResourceError('repository_mismatch');
    return githubTaskGrantSchema.parse({
      revision: 1,
      scopeId: scope.data.scopeId,
      ...(scope.data.taskRef ? { taskRef: scope.data.taskRef } : {}),
      ...(scope.data.mode ? { mode: scope.data.mode } : {}),
      repository: { id: repository.id, nodeId: repository.node_id, owner, name },
    });
  }

  async verify(
    grant: GitHubTaskGrant,
    checks: GitHubTaskCheck[],
    approved: readonly WorkspaceGitHubRepositoryAccess[] = []
  ): Promise<GitHubRepositoryScope> {
    const additionalChecks = new Map<string, Exclude<GitHubTaskCheck, { kind: 'owner-read' }>>();
    for (const check of checks) {
      if (check.kind === 'owner-read') continue;
      if (
        check.kind === 'repository-read' &&
        check.owner === grant.repository.owner &&
        check.name === grant.repository.name
      )
        continue;
      const key =
        check.kind === 'repository-read'
          ? `repository:${check.owner}/${check.name}`
          : `${check.kind}:${check.nodeId}`;
      additionalChecks.set(key, check);
      // The task repository consumes one lookup. Reject fan-out before contacting GitHub.
      if (additionalChecks.size >= MAX_TASK_RESOURCE_LOOKUPS)
        throw new GitHubTaskResourceError('operation_not_allowed');
    }
    const repository = await this.repository(grant.repository.owner, grant.repository.name);
    if (repository.id !== grant.repository.id || repository.node_id !== grant.repository.nodeId)
      throw new GitHubTaskResourceError('repository_mismatch');
    const repositoryIds = new Set([repository.id]);
    for (const check of additionalChecks.values()) {
      if (check.kind === 'repository-read') {
        const selected = approved.find(
          repo => repo.owner === check.owner && repo.name === check.name
        );
        if (selected) {
          if (selected.owner !== grant.repository.owner)
            throw new GitHubTaskResourceError('separate_repository_requests_required');
          const resolved = await this.repository(check.owner, check.name);
          if (resolved.id !== selected.repositoryId || resolved.node_id !== selected.nodeId)
            throw new GitHubTaskResourceError('repository_access_required');
          repositoryIds.add(resolved.id);
        } else {
          // Never use the connected identity to determine whether another owner's repository is public.
          let value: unknown;
          try {
            value = await this.request(
              `/repos/${encodeURIComponent(check.owner)}/${encodeURIComponent(check.name)}`,
              {
                headers: {
                  Accept: 'application/vnd.github+json',
                  'User-Agent': 'Kilo-Git-Token-Service',
                },
              }
            );
          } catch (error) {
            if (error instanceof GitHubTaskResourceError && error.reason === 'repository_mismatch')
              throw new GitHubTaskResourceError('repository_access_required');
            throw error;
          }
          const publicRepository = repositorySchema
            .extend({ private: z.literal(false) })
            .safeParse(value);
          if (
            !publicRepository.success ||
            publicRepository.data.owner.login.toLowerCase() !== check.owner ||
            publicRepository.data.name.toLowerCase() !== check.name
          )
            throw new GitHubTaskResourceError('repository_access_required');
        }
      } else {
        await this.verifyNode(grant, check);
      }
    }
    return {
      owner: grant.repository.owner,
      repositoryIds: [...repositoryIds],
    };
  }

  private async verifyNode(
    grant: GitHubTaskGrant,
    check: Extract<GitHubTaskCheck, { nodeId: string }>
  ): Promise<void> {
    const value = await this.request('/graphql', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
        'User-Agent': 'Kilo-Git-Token-Service',
      },
      body: JSON.stringify({
        query:
          'query($id:ID!){node(id:$id){__typename ... on PullRequest{repository{databaseId}} ... on Issue{repository{databaseId}}}}',
        variables: { id: check.nodeId },
      }),
    });
    const parsed = z
      .object({
        data: z.object({
          node: z.object({
            __typename: z.string().min(1),
            repository: z.unknown().optional(),
          }),
        }),
      })
      .safeParse(value);
    const node = parsed.success ? parsed.data.data.node : undefined;
    if (
      node &&
      ((node.__typename !== 'PullRequest' && node.__typename !== 'Issue') ||
        (check.kind === 'repository-pull-request-node' && node.__typename !== 'PullRequest') ||
        (check.kind === 'repository-issue-node' && node.__typename !== 'Issue'))
    )
      throw new GitHubTaskResourceError('operation_not_allowed');
    const repository = z
      .object({ databaseId: z.number().int().positive() })
      .safeParse(node?.repository);
    if (!repository.success) {
      const errors = z.object({ errors: z.array(z.unknown()).nonempty() }).safeParse(value);
      throw new GitHubTaskResourceError(
        errors.success ? 'source_unavailable' : 'operation_not_allowed'
      );
    }
    if (repository.data.databaseId !== grant.repository.id)
      throw new GitHubTaskResourceError('operation_not_allowed');
  }

  /** GitHub limits the token to one owner, even when the parent identity spans multiple installations. */
  async scopeUserToken(
    scope: GitHubRepositoryScope,
    mode: RepositoryAccessMode = 'contribute'
  ): Promise<string> {
    const legacySessionPermissions = scope.permissions !== undefined;
    const ids = [...new Set(scope.repositoryIds)].sort((left, right) => left - right);
    if (!legacySessionPermissions) {
      if (!scope.repositoryIds?.length || ids.length !== scope.repositoryIds.length)
        throw new GitHubTaskResourceError('authorization_unavailable');
    }
    const requestedPermissions = scope.permissions ?? githubRepositoryPermissions(mode);
    const cacheKey = this.env.TOKEN_CACHE
      ? legacySessionPermissions
        ? `${SCOPED_USER_TOKEN_CACHE_PREFIX}${createHash('sha256')
            .update(
              `${this.token}\0${scope.owner.toLowerCase()}\0${ids.join(',')}\0${JSON.stringify(requestedPermissions)}`
            )
            .digest('hex')}`
        : `github-workspace-scoped:v1:${await sha256Hex(
            JSON.stringify({
              identity: await sha256Hex(this.token),
              owner: scope.owner,
              ids,
              permissions: requestedPermissions,
            })
          )}`
      : null;
    if (cacheKey && this.env.TOKEN_CACHE) {
      const cached = await this.env.TOKEN_CACHE.get(cacheKey, 'json');
      const parsedCache = CachedScopedTokenSchema.safeParse(cached);
      const minRemainingMs = legacySessionPermissions ? SCOPED_USER_TOKEN_EXPIRY_BUFFER_MS : 60_000;
      if (parsedCache.success && parsedCache.data.expiresAt - Date.now() >= minRemainingMs) {
        return parsedCache.data.token;
      }
    }

    const clientId = this.env.GITHUB_APP_CLIENT_ID;
    const clientSecret = await readGitTokenServiceSecret(
      this.env,
      'GITHUB_APP_CLIENT_SECRET',
      this.ctx
    );
    if (!clientId || !clientSecret) throw new GitHubTaskResourceError('source_unavailable');
    const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    const value = await this.directRequest(
      `/applications/${encodeURIComponent(clientId)}/token/scoped`,
      {
        method: 'POST',
        headers: {
          Authorization: `Basic ${basic}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'User-Agent': 'Kilo-Git-Token-Service',
        },
        body: JSON.stringify({
          access_token: this.token,
          target: scope.owner,
          repository_ids: scope.repositoryIds,
          permissions: requestedPermissions,
        }),
      }
    );
    const parsed = z
      .object({
        token: z.string().min(1),
        expires_at: z.string().nullable().optional(),
        installation: z.object({
          id: z.number().int().positive(),
          repository_selection: z.literal('selected'),
          permissions: z.unknown(),
        }),
      })
      .safeParse(value);
    if (legacySessionPermissions) {
      const legacyParsed = z
        .object({
          token: z.string().min(1),
          expires_at: z.string().datetime().nullable().optional(),
          installation: z.object({ repository_selection: z.literal('selected') }),
        })
        .safeParse(value);
      if (!legacyParsed.success) throw new GitHubTaskResourceError('source_unavailable');
      if (cacheKey && this.env.TOKEN_CACHE) {
        const now = Date.now();
        let expiresAt: number | null;
        if (legacyParsed.data.expires_at != null) {
          const parsedExpiry = new Date(legacyParsed.data.expires_at).getTime();
          expiresAt =
            Number.isFinite(parsedExpiry) && parsedExpiry > now
              ? Math.min(parsedExpiry, now + SCOPED_USER_TOKEN_CACHE_TTL_MS)
              : null;
        } else {
          expiresAt = now + SCOPED_USER_TOKEN_CACHE_TTL_MS;
        }
        if (expiresAt !== null) {
          const remainingSeconds = Math.floor((expiresAt - now) / 1000);
          if (remainingSeconds >= SCOPED_USER_TOKEN_MIN_TTL_SECONDS) {
            const maxTtlSeconds = Math.floor(SCOPED_USER_TOKEN_CACHE_TTL_MS / 1000);
            await this.env.TOKEN_CACHE.put(
              cacheKey,
              JSON.stringify({ token: legacyParsed.data.token, expiresAt }),
              { expirationTtl: Math.min(maxTtlSeconds, remainingSeconds) }
            );
          }
        }
      }
      return legacyParsed.data.token;
    }

    if (
      !parsed.success ||
      !githubPermissionsAreRestricted(parsed.data.installation.permissions, mode)
    )
      throw new GitHubTaskResourceError('authorization_unavailable');
    const issuedIds: number[] = [];
    for (let page = 1; page <= Math.ceil(ids.length / 100); page += 1) {
      const selected = z
        .object({
          total_count: z.number().int().nonnegative(),
          repositories: z.array(z.object({ id: z.number().int().positive().safe() })),
        })
        .safeParse(
          await this.directRequest(
            `/user/installations/${parsed.data.installation.id}/repositories?per_page=100${page > 1 ? `&page=${page}` : ''}`,
            {
              headers: {
                Authorization: `Bearer ${parsed.data.token}`,
                Accept: 'application/vnd.github+json',
                'User-Agent': 'Kilo-Git-Token-Service',
              },
            }
          )
        );
      if (!selected.success || selected.data.total_count !== ids.length)
        throw new GitHubTaskResourceError('authorization_unavailable');
      issuedIds.push(...selected.data.repositories.map(repo => repo.id));
    }
    if (
      issuedIds.length !== ids.length ||
      new Set(issuedIds).size !== ids.length ||
      issuedIds.some(id => !ids.includes(id))
    )
      throw new GitHubTaskResourceError('authorization_unavailable');
    if (parsed.data.expires_at != null) {
      const expiresAt = Date.parse(parsed.data.expires_at);
      if (!Number.isFinite(expiresAt) || expiresAt <= Date.now())
        throw new GitHubTaskResourceError('authorization_unavailable');
      const expirationTtl = Math.min(1800, Math.floor((expiresAt - Date.now()) / 1000));
      if (cacheKey && this.env.TOKEN_CACHE && expirationTtl >= 60)
        await this.env.TOKEN_CACHE.put(
          cacheKey,
          JSON.stringify({ token: parsed.data.token, expiresAt }),
          { expirationTtl }
        );
    }
    return parsed.data.token;
  }
}
