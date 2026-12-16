# Retained AWS BYOC disk backfill

One-time cleanup of old retained AWS EC2 root disks whose workspaces belong to
finished code reviews. The normal release policy (`docs/aws-byoc.md`) handles
new stops. This operator path targets disks that stopped before that policy or
missed its grace timer.

The backfill is manual only. Merge, deploy and normal service traffic never
schedule it. A dry run performs no writes. Apply destroys only the exact
retained disk named by an eligible candidate, through the existing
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
4. Confirm the GitHub Actions repository variable `RUNNER_DEFAULT_LABEL` points
   at the approved runner label (or keep the default
   `blacksmith-2vcpu-ubuntu-2404`).

## Invocation

Run from a checkout of `main` with an authorized GitHub account. Each
candidate is one JSON object with the exact sandbox, Cloud Agent session,
AWS generation and retained allocation. `installation` is optional; when
present it must match the retained disk's stored and live AWS installation.

```sh
gh workflow run retained-disk-backfill.yml --ref main \
  -f mode=dry-run \
  -f candidates_json='[
    {
      "sandboxId": "ses-000000000000000000000000000000000000000000000000",
      "sessionId": "workspace_00000000-0000-4000-8000-000000000000",
      "generation": "00000000-0000-4000-8000-000000000001",
      "allocationId": "00000000-0000-4000-8000-000000000002",
      "installation": "00000000-0000-4000-8000-000000000003"
    }
  ]'
```

One invocation accepts 1 to 25 candidates. Run batches for more candidates.

Review the `retained-disk-backfill-summary-dry-run` artifact and job summary.
Each result reports `eligible` or `skipped` with a fixed blocker code, plus the
matched retained disk state (retained, generation match, allocation match and
installation check). The dry run writes nothing.

Then dispatch apply with the same reviewed candidates:

```sh
gh workflow run retained-disk-backfill.yml --ref main \
  -f mode=apply \
  -f candidates_json='[...]'
```

The apply job runs in the peer-reviewed
`production-operator-scripts-write` environment. A reviewer must approve it.
The `retained-disk-backfill-summary-apply` artifact reports `destroyed`,
`refused`, `retryable` or `skipped`, with the blocker for a skip. A `retryable`
result leaves the existing release record and alarm retry in place; a later
alarm pass repeats the same fenced destroy.

## Decision rules

Dry run and apply share one decision owner inside the Sandbox Durable Object.
Apply rechecks the live state under the serial queue and the provider workspace
lock, and the provider checks the generation, allocation, installation and
live stack identity again inside its destroy lock.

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
- the provider target matches the candidate generation and allocation, is in
  the retained phase, and its installation matches the stored and live BYOC
  stack identity.

Interactive marks or routes, missing or unknown evidence, running reviews,
owner changes, generation drift, a resumed allocation (a newer allocation has
the same generation), a reserved or non-retained disk, and installation
mismatches or unavailable checks all skip without a provider destroy.

Apply preserves the Sandbox workspace record, routes, workspace snapshot
records and every Postgres session, worktree and review record. It reuses the
existing `retained_workspace_release` record, provider destroy and
`retained_workspace_release_*` logs.
