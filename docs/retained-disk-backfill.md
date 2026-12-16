# Retained AWS BYOC disk backfill

One-time cleanup of old retained AWS EC2 root disks whose workspaces belong to
finished code reviews. The normal release policy (`docs/aws-byoc.md`) handles
new stops. This operator path targets disks that stopped before that policy or
missed its grace timer.

The backfill is manual only. Merge, deploy and normal service traffic never
schedule it. A dry run performs no backfill writes. Apply destroys only the
exact retained disk named by an eligible candidate, through the existing
`retainedWorkspace.destroy` provider path and release logging.

## Prerequisites

The operator capability is an STS service token minted by GitHub OIDC from the
manual `retained-disk-backfill.yml` workflow. No personal login or shared
internal API key can call the routes.

1. Deploy `services/cloud-agent-next` with the operator routes and release-disk
   fences.
2. Deploy `services/sts` with the two new policies and scope registry entries:
   - `ci-prod-operator-backfill-dry-run`, pinned to the dry-run job in
     `retained-disk-backfill.yml`, environment
     `production-operator-scripts-read`, scope
     `cloud-agent-next:retained-disk-backfill.dry-run`;
   - `ci-prod-operator-backfill-apply`, pinned to the apply job in
     `retained-disk-backfill.yml`, environment
     `production-operator-scripts-write`, scope
     `cloud-agent-next:retained-disk-backfill.apply`.
3. Confirm the same protected GitHub environments documented in
   `docs/prod-operator-scripts.md` exist: `main`-only,
   `can_admins_bypass: false`, `prevent_self_review: true`, with required
   reviewers `Kilo-Org/cloud-codeowners` on the write environment.
4. Provision the GitHub environment secret
   `RETAINED_DISK_BACKFILL_CANDIDATES_PRIVATE_KEY` in both
   `production-operator-scripts-read` and `production-operator-scripts-write`.
   It must match the committed public key at
   `scripts/ci/retained-disk-backfill-public-key.pub`. Candidates are encrypted
   with that public key before they leave the operator's machine; only the
   protected environment can decrypt them. Replace the public key file and both
   environment secrets together when rotating the keypair.
5. Confirm the GitHub Actions repository variable `RUNNER_DEFAULT_LABEL` points
   at the approved runner label (or keep the default
   `blacksmith-2vcpu-ubuntu-2404`).

## Invocation

Run from a checkout of `main` with an authorized GitHub account. Each
candidate is one JSON object with the exact sandbox, Cloud Agent session,
AWS generation and retained allocation. `installation` is optional; when
present it must match the retained disk's stored and live AWS installation.

Prepare a candidate file and encrypt it with the committed public key:

```sh
cat > /tmp/retained-disk-candidates.json <<'EOF'
[
  {
    "sandboxId": "ses-000000000000000000000000000000000000000000000000",
    "sessionId": "workspace_00000000-0000-4000-8000-000000000000",
    "generation": "00000000-0000-4000-8000-000000000001",
    "allocationId": "00000000-0000-4000-8000-000000000002",
    "installation": "00000000-0000-4000-8000-000000000003"
  }
]
EOF
node scripts/ci/retained-disk-backfill.mjs --encrypt \
  < /tmp/retained-disk-candidates.json > /tmp/retained-disk-candidates.enc
```

The workflow accepts only the encrypted envelope. Candidate JSON never goes
through a workflow input or a step environment variable in clear text. In
GitHub Actions the runner masks every decrypted identifier with `::add-mask::`
before use.

```sh
gh workflow run retained-disk-backfill.yml --ref main \
  -f mode=dry-run \
  -f encrypted_candidates="$(cat /tmp/retained-disk-candidates.enc)"
```

One invocation accepts 1 to 25 candidates. Review the
`retained-disk-backfill-summary-dry-run` artifact and job summary. Each result
reports only its row index, `eligible` or `skipped` decision, fixed blocker
code and match flags (retained, generation match, allocation match,
created-for-allocation match and installation check). No sandbox, session,
generation, allocation, volume or installation identifier is written to logs,
step summaries or artifacts. The dry run writes no backfill state and makes no
provider or AWS mutation.

Then dispatch apply with the same encrypted envelope:

```sh
gh workflow run retained-disk-backfill.yml --ref main \
  -f mode=apply \
  -f encrypted_candidates="$(cat /tmp/retained-disk-candidates.enc)"
```

The apply job runs in the peer-reviewed
`production-operator-scripts-write` environment. A reviewer must approve it.
The `retained-disk-backfill-summary-apply` artifact reports `destroyed`,
`accepted`, `refused`, `retryable` or `skipped`, with the blocker for a skip.
`accepted` is the normal asynchronous EC2 termination response: the provider
accepted the terminate request and the existing release alarm finishes volume
cleanup and release-record removal. A real provider or route call failure is
`retryable` or a failed request, never `accepted`, and exits non-zero.
A `retryable` result leaves the existing release record and alarm retry in
place; a later alarm pass repeats the same fenced destroy.

## Pilot limit and completion check

The approved initial pilot is **five volumes maximum**. The apply lane refuses
more than five candidates unless the explicit `allow_expansion` workflow input
(or `--allow-expansion` runner flag) is set after a successful pilot. The stop
point is after those five volumes: do not run another apply batch or enable
expansion until every pilot deletion is verified, the review records remain
intact, and the owner approves expansion under unchanged eligibility.

Verify each pilot volume read-only before expansion:

1. Wait for the existing release alarm retry to finish its volume cleanup.
2. Run the backfill dry run again for the same encrypted candidates. A
   completed release reports `disk_missing` with no started release record;
   `release_in_progress` means cleanup is still pending.
3. Confirm the deletion in the customer account with a read-only EC2 lookup
   (for example `aws ec2 describe-volumes` and `aws ec2 describe-instances`
   filtered by the installation and generation tags); the root volume must be
   absent and the instance terminated.
4. Confirm the Cloud Agent workspace, route, worktree and review records still
   exist.

## Decision rules

Dry run and apply share one decision owner inside the Sandbox Durable Object.
The Worker route first checks Postgres for the session and its sandbox/session
binding, and refuses an unknown candidate before it addresses any Sandbox DO.
Apply rechecks the live state under the serial queue and the provider workspace
lock. The provider verifies the generation, allocation, created-for-allocation
and installation, performs an uncached live CloudFormation stack read, and
verifies the stopped instance and exact attached root volume before every
backfill termination attempt. Backfill cleanup deletes only that verified root
volume ID, never another volume with the same generation tags. Saved, stack,
instance and root read failures emit fixed diagnostics with a safe error class.

A candidate is eligible only when all of these hold:

- the existing release policy reports no blocker: allocation stopped and stop
  confirmed, workspace not deleted or preparing, not `sandbox_v1`, no explicit
  lifetime, no preparing route and no pending retained restore;
- the sandbox has no scheduled or started retained-disk release and no retained
  deletion record;
- the sandbox is AWS BYOC with a retained-workspace provider, the session ID
  deterministically derives the sandbox ID, and the stored sandbox owner, BYOC
  owner, route owners and any workspace owner agree;
- live Postgres evidence shows the session was created by code review
  (`created_on_platform = 'code-review'`), not a worktree or child session, no
  other telemetry session is recorded for the sandbox, and every matching
  review attempt and parent review has a terminal status (`completed`,
  `failed`, `cancelled` or `interrupted`);
- the provider target matches the candidate generation, current allocation and
  the generation's creating allocation, is in the retained phase, and its
  installation matches the saved connection, live stack identity, stopped
  instance and single attached expected root volume.

Interactive marks or routes, missing or unknown evidence, running reviews,
owner changes, generation or allocation drift, any previously resumed
generation (its creating allocation differs), a reserved or non-retained disk,
live stack or instance drift, and installation mismatches or unavailable checks
all skip without a provider destroy.

Apply persists the existing `retained_workspace_release` record, and persists a
`retainedRelease: { installation, rootVolume }` marker on the AWS workspace
record with the first `destroying` write. Every destroy entry (alarm,
`hasRetainedWorkspace`, stop and provider destroy with or without an
installation) derives the backfill restrictions from that marker: uncached
live stack/installation check, stopped-instance and exact-root fence before
any termination, and cleanup of only the marker's root volume ID. A fence
mismatch before EC2 accepts termination restores the record to `retained` and
removes the marker before the provider returns `refused`; a fence
`unavailable` keeps the marker and stays pending/retryable. The marker and
`destroying` phase are written before EC2 termination, so a lost termination
response resumes root-only cleanup under the marker when the instance is
`shutting-down`, `terminated` or absent. If a marker-bearing record is still
`retained` while termination is already in progress, the destroy path
normalizes it to `destroying` and continues root-only cleanup. Records without
the existing teardown behavior and parse as before.

Apply preserves the Sandbox workspace record, routes, workspace snapshot
records and every Postgres session, worktree and review record. It reuses the
existing `retained_workspace_release` record, provider destroy and
`retained_workspace_release_*` logs.

## Known limitations

- Addressing a candidate's Sandbox Durable Object runs its normal startup
  reconciliation on first access, as any existing access does. That normal
  startup can write allocation state or arm normal alarms. The dry run itself
  writes no backfill release or deletion record, arms no backfill alarm and
  makes no provider or AWS mutation.
- The Worker route refuses a candidate whose session or sandbox/session binding
  is absent from Postgres before addressing the DO, so a typo cannot create an
  empty object. A Postgres outage returns `evidence_unavailable` per candidate
  or an HTTP 503 before any DO call.
- Dry run does not simulate a provider teardown race. Apply rechecks inside the
  DO queue and provider lock and reports `refused` if a newer allocation owns
  the disk, or the live stack, stopped instance or root drifted. A retry after
  a failed termination checks the live stopped instance and root again before
  another termination attempt.
- Backfill cleanup deletes only the verified root volume ID; another detached
  volume with the same installation and generation tags survives. A refused
  backfill restores the provider record to `retained` without the marker, so
  later resume lookups and alarm passes do not terminate or delete volumes.
  A lost accepted-termination response resumes root-only cleanup under the
  marker instead of refusing and stranding the disk.
- An EC2 termination accepted asynchronously is reported as `accepted`; the
  deletion is confirmed only by the read-only completion check above.
- A failed Durable Object call in a batch preserves the other row outcomes in
  the summary, and a later Postgres lookup failure preserves earlier rows,
  marks the failing row `evidence_unavailable` and later rows `not_attempted`.
  The runner still exits non-zero for these incomplete invocations.
