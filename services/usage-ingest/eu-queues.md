# EU usage queues

Queue identities, producer bindings, the Worker name, and the selected production shared pair
are defined once in `packages/worker-utils/src/usage-ingest-queues.ts` (re-exported from
`@kilocode/worker-utils`) and consumed by `scripts/provision-queues.mjs`, o11y alerts, and the
config validation tests. Keep the EU and global pair identities distinct and update
`USAGE_INGEST_SELECTED_PAIR` alongside `wrangler.jsonc` during cutover or routing rollback.

`wrangler.jsonc` selects one source and matching DLQ per environment:

| Environment | Worker | Source / DLQ | Mode and capacity |
|---|---|---|---|
| Production (top-level) | `usage-ingest` | `usage-ingest-processing-eu` / `usage-ingest-processing-dlq-eu` | Processing, batch32/parallelism2/cap225 (up to 450 writer calls) |

Production also binds its old global pair as the
[stall hedge](README.md#stall-hedge-to-the-global-queue) target
(`usage-ingest-processing` / `usage-ingest-processing-dlq`),
consumed by the same Worker at cap 25 with batch 1 (25 more writer calls). Hedged copies are stored
outside the EU jurisdiction; EU was a latency experiment, not a residency requirement.

Production also has a dedicated EU tagged pair for Enkrypt and Exa fallback usage
(`usage-ingest-enkrypt-eu` / `usage-ingest-enkrypt-dlq-eu`),
consumed by the same Worker at batch1 with cap 50 (at most 50 more writer calls). Tagged producers
publish to it only; the consumer and preparation are always in place. See
[Enkrypt usage queue](README.md#enkrypt-usage-queue).

Production uses batch32/parallelism2/cap225. The production cap `225` was introduced as a bounded
single-knob trial with batch, fill timeout, parallelism, and retries unchanged; this change raises
the EU batch size to 32 while keeping fill timeout, parallelism, and retries unchanged.
Complete the production merge gate below before merge or deployment. Receipt mode at batch1/cap1 belongs
to the preceding EU plumbing prerequisite, which must be deployed and verified first.
**Merging this change arms an automatic production queue cutover.** The production
workflow starts when a main CI run completes and has an hourly catch-up poll; it
selects eligible CI-green main and will create or
reuse the EU pair, detach the old consumer if present and deploy the new bindings. Do not
assume a separate manual deployment will provide a later approval gate.

## Production merge gate

Independently verify the processing consumer and remove background shadow publication
**before** deploying any gateway source whose usage-accounting transport selects the
queue.
Production selection has no runtime switch: any production deployment whose function
region runs the gateway queues every request as soon as it runs, so
the default-on gateway deploy is the last step, not the first, and only withholding or
reverting that source keeps it off. Adding a region to `apps/ai-gateway/vercel.mjs`, or
adding another production caller of the usage-accounting path, enrols that traffic too. Before merging this queue change, obtain explicit
production cutover authorization, pause all production queue publishers, and
reconcile/drain source/DLQ, pending retries, in-flight work and accepted usage IDs.
Verify those conditions before merge while normal production deployments remain
active.

If these prerequisites cannot be completed before merge, production deployments
must be **explicitly held before merge** and kept held until the same authorization,
verified consumer, shadow removal, publisher pause and reconciliation/drain
conditions are verified. This document does not pause deployments or publishers.
A source revert does not hold the deployment workflow or stop the consumer.
Verify the authenticated Frankfurt writer credential before merge: deployed
processing consumes queued events regardless of gateway source selection. Missing writer
configuration retries; it never ACKs events as receipts.
Keep publishers paused through cutover and post-deployment verification below.

## Automatic deployment preparation

Normal CI runs the [same helper](scripts/provision-queues.mjs) before uploading the
production usage-ingest Worker. It reads production's top-level config,
verifies existing queues have explicit `jurisdiction: "eu"`, and creates
only missing members with that API field (DLQ first, with detail readback). Names
alone do not prove jurisdiction. Unknown/wrong jurisdiction, incomplete/ambiguous
lookup or API failures stop upload; reruns reuse compatible resources. The helper
also raises the selected DLQ's message retention to the maximum and reads it back;
see [Retention](README.md#retention).

When the config declares the hedge (a `USAGE_INGEST_HEDGE_QUEUE` producer on the
environment's global source plus a second consumer on it that dead-letters into the
global DLQ, exactly), preparation treats the global pair as the hedge pair rather than
an obsolete source. It inspects all four queues before any write, verifies consumer
ownership on both sources, creates a missing global DLQ (maximum retention) and then
a missing global source without a jurisdiction, reads each back, raises the global
DLQ's retention like the EU DLQ's, and detaches nothing. A foreign consumer on the
hedge queue stops deployment. Cloudflare requires a DLQ to share its source queue's
jurisdiction, so the hedge cannot use the EU DLQ. Any other hedge shape fails the
config check before API access. A config without the hedge (the legacy shared shape,
now with the tagged pair below) keeps the legacy detach behaviour. That compatibility
is not a safe rollback once the hedge has been on: a legacy-shaped deployment detaches
the global consumer without checking the hedge queue's backlog (see removal below).

When the config declares the dedicated tagged pair (`USAGE_INGEST_ENKRYPT_QUEUE` and
`USAGE_INGEST_ENKRYPT_DLQ` producers on that environment's exact Enkrypt names, plus one
consumer on the source that dead-letters into that DLQ), preparation also inspects both
before any write, requires `jurisdiction: "eu"`, verifies consumer ownership of an
existing source, and stops if the DLQ has any consumer, the source cannot be confirmed
to keep at least the default four-day retention, or its `delivery_paused` value is explicitly
`true` or malformed. Preparation accepts an omitted `delivery_paused` response or explicit
`false`; omission is API-shape compatibility, not proof of active delivery. Operator verification
of attachment and the production source stall alert still gate merging a tagged-routing change. Preparation changes none of these settings. After the other pairs it creates a missing
DLQ (maximum retention) and
then a missing source, each in EU and read back, raises the DLQ's retention like the
others, and never detaches the tagged consumer. Any other tagged-pair shape fails the config
check before API access. Because this revision's tagged ingress publishes to the pair only, and
its consumer must keep draining, this helper requires it in every supported topology and rejects
a config without it before API access. Earlier revisions deploy with their own copy of the helper,
which does not know the
pair and leaves it untouched. The pair is accepted beside either the EU or the global shared
pair, so the routing rollback below keeps it and its consumer.

The config check compares the declared producer bindings and source/DLQ consumer pairs with the
exact set the declared topology requires, in any order. A missing, extra, duplicated, malformed
or mismatched entry, or a hedge with a global shared pair, fails before API access.

Without the hedge, preparation verifies the selected source's consumer ownership before detaching
only the obsolete source attachment owned by the selected Worker. All supplied
script-name aliases must match; service metadata must match its default Worker
environment. It reads back detachment. Missing/already-detached obsolete queues
are no-ops; foreign/unknown ownership, permissions or API errors stop deployment.
No queue is deleted, purged or assigned a new jurisdiction; both queue pairs and
messages remain intact. Wrangler then configures the selected consumer normally.
Native resource auto-creation is disabled (`--experimental-provision=false`) for the
usage-ingest deployment whenever any declared producer queue name ends in `-eu`. That includes
the selected EU deployment and the production rollback configuration that retains the dedicated
tagged EU pair; other Workers retain their existing route.

The helper exports its supported environments. Older selected source revisions
without a helper, or with only the historical staging helper, keep normal global
production deployment. An EU selection without working preparation fails closed.
Current CI rejects selected source with a retired relay binding before upload,
even if an old relay file remains. Use a reviewed direct-writer source; this
workflow does not deploy or fall back to the retired relay.

For an authorized local production deployment, run
`pnpm --filter cloudflare-usage-ingest queues:prepare:production`
before `pnpm --filter cloudflare-usage-ingest exec wrangler deploy --experimental-provision=false`.
The helper requires an already injected
`CLOUDFLARE_API_TOKEN`; it does not load credentials/dotenv or log token/body values.
Actual token permissions must support Queue reads/create/update/consumer removal and
normal Worker deployment; account admin UI access is not required. See
[consumer API permissions](https://developers.cloudflare.com/api/resources/queues/subresources/consumers/methods/delete/).

## Stall hedge removal

Remove the hedge with a forward PR, not a revert: first deploy a code change stopping
new hedge sends, wait until the hedge queue is empty, then remove the hedge consumer
and binding in a new PR; preparation then detaches the global consumer as the legacy
shape does. A plain revert, or deploying a source revision from before the
hedge, restores the unconditional detach and could leave hedge copies unprocessed,
some of which may be the only accepted copy of an event. The same happens when the
removal PR deploys before the hedge queue has drained: preparation does not check the
backlog before detaching. The global routing rollback below needs the hedge removed
first.

## Cutover and routing rollback

Before switching an environment's queues, pause its publishers and reconcile
source/DLQ, pending retries, in-flight work and accepted usage IDs empty. Detaching
a consumer does not prove drain. Keep publishing paused until deployment and
verification finish, including on prep or upload failures. Verify a single selected
source attachment before resuming. Old queues stay inactive and intact.

To return to global, **retain the helper and deployment workflow** and update
`packages/worker-utils/src/usage-ingest-queues.ts` together with the matching
source/DLQ references in `wrangler.jsonc` for that environment:

- Production: set `USAGE_INGEST_SELECTED_PAIR` to `'global'` so
  `USAGE_INGEST_SELECTED_QUEUES` selects the global
  `usage-ingest-processing` / `usage-ingest-processing-dlq` pair at top-level, while
  `USAGE_INGEST_QUEUES.enkrypt` keeps the dedicated EU tagged pair unchanged. Keep
  `USAGE_INGEST_QUEUES.eu` as the EU identity; overwriting it would conflate the two
  pairs and break preparation and alert-target selection.

Redeploy with that environment paused/drained. Preparation requires the original
global pair to exist, detaches the EU consumer, then Wrangler reconnects global. Keep the
dedicated tagged pair, its bindings and consumer unchanged; it stays EU and attached.
No EU queues are deleted. Because the dedicated EU binding remains, CI still runs the
preparation helper and deploys with Wrangler's auto-provisioning disabled
(`--experimental-provision=false`). Rerun an
interrupted deployment after resolving its error, retaining the same gate.
A full PR revert or older source without production-capable reconciliation does
**not** automate EU detachment. Restore queue selection only, preserving current
mode/capacity and any later processing/drain ownership; receipt mode is not an
accounting rollback once processing has been enabled separately.

Update log queue-field filters and GraphQL/queue backlog/DLQ IDs for the selected
pair; o11y's `USAGE_QUEUE_NAME` and `DEAD_LETTER_QUEUE_NAME` derive from
`USAGE_INGEST_SELECTED_QUEUES` in the canonical topology module (see the
[dead-letter alert](README.md#dead-letter-alert)).
Distinguish global/EU during transition and restore global targets on rollback.
EU jurisdiction restricts queue data location, not Worker placement or measured
latency. See [Cloudflare's jurisdiction contract](https://developers.cloudflare.com/queues/configuration/data-location/).
