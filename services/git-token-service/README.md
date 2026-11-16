# Cloud Agent GitHub capabilities

The token service accepts container-bound legacy `kgh2` and task-scoped `kgh3` capabilities. Both `kgh2` and `kgh3` exchange GitHub App user-source tokens through GitHub's scoped-token API (`/applications/{client_id}/token/scoped`) for the session repository ID, failing closed with no unscoped fallback. For `kgh2`, the scoped-token exchange also passes the narrowed repository-only session permission ceiling (`metadata:read`, `contents`, `pull_requests`, `issues`, `workflows`, `checks:read`, `statuses:read`, `actions:read`, `packages:read`), omitting organization permissions such as `members:read` and unused repository permissions. `kgh2` GraphQL requests (`POST /graphql`) require a JSON body (up to 6 MiB; missing bodies fail closed with `missing_graphql_body`) bound to the session repository (matching `owner`/`name`, `repositoryNameWithOwner`, or `repositoryId`) without restricting mutation names so `gh`, `gh-stack`, and `createCommitOnBranch` keep working while blocking cross-repository and organization-member/team traversal at every depth. Task issuance and redemption reject provided credentials (`provided_token`) outright with `provided_token_not_supported`; `kgh2` denies provided credentials on routes that cannot rely on a single-repository URL fence (`/graphql`, `npm.pkg.github.com`, and `/user-attachments/assets`). Session installation tokens mint through `getRepositoryOnlyToken` with the same repository-only permission ceiling.

Deploy `cloud-agent-next` body forwarding before deploying `git-token-service`, because `git-token-service` fails closed with `missing_graphql_body` when `kgh2` GraphQL bodies are absent. Existing workspaces need no migration. Rollback is not supported. Roll forward only. After a rollback, an existing task workspace cannot launch. The user must start a new session.

Task capabilities allow reads of other repositories owned by the same account. The token service verifies each requested repository and adds its ID to the request's scope. Installation tokens and GitHub App user tokens cannot exceed the App installation's repository access. The token service narrows the forwarded token to the verified repository IDs.

Task verification performs live repository identity checks before forwarding authorization. Each repository-candidate verification permits at most 16 distinct lookups, including the task repository. Repeated GraphQL selections share one lookup. Excessive selections fail before network access.

Task and workspace policies require current repository authority. The local resource-helper regression
measures one repository lookup, one scoped-token exchange, and one selected-repository validation
for a user-source request without a cached token. Workspace redemption also checks the current
provider subject, and user writes check current push permission. Provider refresh and the forwarded
operation are separate calls. No live latency was measured.

When `TOKEN_CACHE` is bound, scoped user tokens are cached in KV keyed by a SHA-256 digest of the
parent user token, owner, sorted repository IDs, and narrowed permissions with a bounded TTL (up to
30 minutes, respecting `expires_at` and an expiry buffer). Rotating or revoking the parent token
invalidates or bypasses the cache immediately because parent token resolution runs before any
scoped-token lookup.

Repository identity and workspace policy are rechecked on each request. Scoped tokens may be cached
by parent-token identity, exact repository set, permissions, and provider expiry. Policy decisions
are not cached. Legacy `kgh2` redemption retains its original path and does not read workspace policy.

Repository management applies only to new task workspaces. Existing legacy workspaces never initialize
or acquire workspace repository policy during renewal, restore, or sibling attachment. `kgh3` uses the
current task-workspace policy. `kgh4` adds a direct sandbox and scope binding once both services expose
repository access protocol version 2. Deploy compatible readers before enabling these writers.

Task LFS supports object transfers and the pre-push `locks/verify` check. Task sessions cannot create, list, or unlock LFS locks. Lock verification checks an existing lock before a push; it does not grant lock-management authority. Legacy sessions retain all existing lock endpoints. The distinction follows the separate verification and management operations in the [Git LFS locking API](https://github.com/git-lfs/git-lfs/blob/main/docs/api/locking.md).

Opaque-node GraphQL requests try at most eight candidate credentials per redemption. A target beyond
that budget returns `operation_not_supported`. Repository-specific REST requests select their
repository directly and remain available with larger configured policies.
