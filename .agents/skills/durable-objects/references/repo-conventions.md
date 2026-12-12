# Repo Conventions — Worker/DO Services in This Monorepo

Always bias towards following established patterns in existing services. These
are merely guidelines.

## DO call retries

Cloudflare's native automatic retries own retrying, with default runtime
behavior when no `retry` option is set. Mark a Durable Object method with
`retryable` from `cloudflare:durable-objects` only when it is provably pure or
idempotent, and do so in a `static {}` block on the original prototype
function. Leave mutating RPCs unmarked.

```ts
import { retryable } from 'cloudflare:durable-objects';
import { DurableObject } from 'cloudflare:workers';

export class MyDO extends DurableObject<Env> {
  static {
    /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
    retryable(this.prototype.getMetadata);
    /* oxlint-enable typescript/unbound-method */
  }

  async getMetadata() {
    // ...
  }
}
```

Application code invokes the stub once; do not add an outer retry loop. The
runtime retries an unmarked method when the failure happened before delivery,
and a `retryable()`-marked method also when delivery is ambiguous, because the
mark tells the runtime that a replay is safe.

Bound or disable the retry budget on the stub when a call needs non-default
behavior. `get`/`getByName` take `{ retry: { maxRetries, timeoutMs } }` (when
omitted, Cloudflare's runtime defaults apply), and
`stubRetryForDeadline(deadlineAt)` from `@kilocode/worker-utils` converts a
caller deadline into that option. `retry.timeoutMs` bounds the retry window:
the runtime stops starting new retries when it expires and can cancel a retry
already in flight, but it never cancels the initial attempt.

A stub `retry` does not enforce a caller-side deadline. Callers that need a hard
caller-side deadline, abort signal, or liveness check wrap the single stub
invocation in `withCallScope` from `@kilocode/worker-utils`. It runs the
operation once, with no retry loop or backoff, and rejects with a `TimeoutError`
when the scope expires; `isDurableObjectRetryDeadline` recognizes that error.

Do not reintroduce an application-level retry loop around DO calls, with
jittered backoff or a fresh stub per attempt. Retries belong to the runtime.

## DO stub helper

Each DO module must export a `get{ClassName}Stub` helper function (e.g.
`getRigDOStub`) that centralizes how that DO namespace creates instances. Callers
use this helper instead of accessing the namespace binding directly.

## Sub-modules for large DOs

When a Durable Object grows beyond a few hundred lines, extract domain logic into
sub-modules under a `<do-name>/` directory alongside the DO file. For example,
`Town.do.ts` delegates to modules in `town/`:

```
dos/
  Town.do.ts            # Class definition, RPC methods, alarm loop
  town/
    agents.ts           # Agent CRUD, hook management
    beads.ts            # Bead CRUD, convoy progress
```

Each sub-module exports plain functions (not classes) that accept `SqlStorage` and
any other required context as arguments. The DO imports them with the
`import * as X` pattern:

```ts
import * as beadOps from './town/beads';
import * as agents from './town/agents';
import * as scheduling from './town/scheduling';

// In the DO class:
beadOps.updateBeadStatus(this.sql, beadId, 'closed', agentId);
agents.getOrCreateAgent(this.sql, 'polecat', rigId, this.townId);
await scheduling.schedulePendingWork(this.schedulingCtx);
```

This keeps the DO class thin (RPC surface + orchestration) while sub-modules own
the business logic. The `import * as X` pattern makes call sites self-documenting —
you can always tell which domain a function belongs to.

## IO boundaries

- Validate data at IO boundaries (HTTP responses, JSON.parse results, SSE
  event payloads, subprocess output, upstream responses, persisted session
  records) with Zod schemas. Return `unknown` from raw fetch/parse helpers and
  `.parse()` in the caller.
- Never use `as` to cast IO data. If the shape is known, define a Zod schema; if
  not, use `.passthrough()` or a catch-all schema.

## DB clients

See `workers-best-practices` skill (`references/rules.md` → "Repo rule: never
cache DB clients/pools in module scope") for the Hyperdrive/`getWorkerDb`
lifecycle rule shared by all Workers in this repo. Durable Object instance fields
(e.g. a Drizzle/SQLite wrapper over `state.storage`) are exempt — that's
object-local state, not module-scope caching.
