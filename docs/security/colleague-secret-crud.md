# Colleague secret CRUD

How a Kilo colleague creates, reads, updates, and deletes a secret. Local work is self-service.
Production work needs a second person for every operation.

## Why the two-person control is in GitHub

Production secrets live in the `kilo` Infisical project in the EU region. The project has one
environment, `production`. The Infisical plan in use has no native Change Request
(`secretApproval: false`), so Infisical cannot hold an approval by itself. The approval lives in
GitHub instead:

- `.github/workflows/prod-secret-crud.yml` runs one reviewed gate on `main`.
- The gate runs in the protected GitHub environment `production-secret-crud`.
- Two owners must approve the run before it starts.

The gate reads the repository tree and checks the request. It never reads, writes, or prints a
secret value. The colleague performs the console step after the approval. A stolen approval
therefore cannot disclose a value.

## Local development

Local work is self-service. It uses an Infisical instance on the laptop that shares no value and no
machine identity with production.

1. Start a local instance:

   ```bash
   docker run -d --name infisical-local -p 8080:8080 infisical/infisical:latest
   ```

2. Point the CLI at that instance for this shell only:

   ```bash
   export INFISICAL_API_URL=http://localhost:8080/api
   ```

3. Create a local project and its `dev` environment. Create the machine identity `local-dev` in
   that project.

4. Store the values of your dev stack:

   ```bash
   infisical secrets set DEV_DATABASE_URL=postgresql://localhost/kilo \
     --env=dev --path=/local
   ```

5. Run the stack with those values:

   ```bash
   infisical run --env=dev --path=/local -- pnpm dev:start
   ```

Rules for local work:

- Do not use the production `kilo` project on a laptop. Do not add a `dev` environment to it: a
  shared project lets one identity read every environment.
- Do not copy a production value into the local instance. Create a local value instead.
- Do not store a production machine identity or a production user token on a laptop.
- Treat the local store as disposable. It holds no value that production needs.

## Production rules

| Operation | Who acts | Required control |
|---|---|---|
| Create | One colleague, one reviewer | Merged policy declaration, then a blind write under `production-secret-crud` approval |
| Read | Two people, break-glass only | Two approvals, at most one hour, an alert, and a rotation |
| Update | One colleague, one reviewer | `production-secret-crud` approval and a dual-key overlap check |
| Delete | One colleague, one reviewer | Zero policy references, zero Axiom reads, and `production-secret-crud` approval |

A human read of a production secret is denied by default. Workloads read through STS bundles. No
person holds a standing read path.

### Create

1. Open a pull request that adds the secret key to the policy of the workload that reads it, for
   example `services/sts/policy/ci-deploy-cloud.yaml`. Merge it after review.
2. Dispatch `prod-secret-crud.yml` with `operation: create`, the key, the workload folder, and a
   reason.
3. A second owner approves `production-secret-crud`.
4. The gate proves four things:
   - the key is declared in a merged policy;
   - the key name is valid and the folder is that policy's own manager folder;
   - no policy declares the key twice for the same folder;
   - the folder is not `/ci/minting`.
5. Enter the value in the Infisical console at that folder. Paste it as a masked value. Do not put
   the value in a pull request, a workflow input, a ticket, or a chat message.
6. Confirm the read path: the workload reads one STS bundle, and no human read appears.

### Read (break-glass)

Read only when an incident cannot be closed any other way.

1. Dispatch `prod-secret-crud.yml` with `operation: break-glass-read`, the key, the folder, a
   reason, and `ttl_seconds`. The gate clamps a value above `3600` down to `3600`.
2. The gate requires the post-read rotation flag and a target outside `/ci/minting`.
3. A second owner approves `production-secret-crud`.
4. The gate writes the redacted payload for `#kilo-admin-actions-feed`. The payload names the key,
   the folder, the time box, the rotation flag, and a masked reason. It carries no value.
5. Grant the one-hour read to the approved colleague only. Read the value once.
6. Rotate the secret before the hour ends. Update the STS bundle. Confirm one bundle read and no
   human read after the rotation.
7. Close the grant. Record the rotation in the incident.

A missed rotation is an incident. Treat the secret as disclosed.

### Update

1. Dispatch `prod-secret-crud.yml` with `operation: update`. Use the same gate as create: the key
   must stay declared, and the folder must stay valid.
2. A second owner approves `production-secret-crud`.
3. Where the consumer supports two active keys, write the new value beside the old value. Confirm
   the new value serves traffic. Remove the old value.
4. Where the consumer holds one key, rotate in one step and watch the workload's error rate for the
   next interval.

### Delete

1. Open a pull request that removes the key from every policy. Merge it.
2. Query Axiom for reads of the key over at least the last 30 days. The query must return zero
   reads.
3. Dispatch `prod-secret-crud.yml` with `operation: delete`, the key, and the attestation:

   ```json
   {"windowStart":"<ISO>","windowEnd":"<ISO>","readCount":0}
   ```

4. A second owner approves `production-secret-crud`.
5. The gate refuses the delete on one reference in a policy, a `services/*/wrangler*.jsonc`, or any
   file under `scripts/`. It also refuses a read count above zero, a window older than one day, and
   a window shorter than the lookback.
6. Delete the key in the Infisical console.

## The gate

`scripts/security/sts-secret-crud-gate.mjs` is the reviewed half of every production operation. It
takes no network access and installs no dependency.

```bash
node scripts/security/sts-secret-crud-gate.mjs check-create \
  --repo-root . --secret-name EXAMPLE_KEY --folder /ci/example --reason "why now"
```

Each check prints one JSON document on success and exits `0`. A refusal prints one fixed code and
exits `1`:

```json
{"ok":false,"check":"check-create","code":"secret_not_declared"}
```

The script never repeats a caller value on refusal. The codes are:

- `invalid_arguments`, `invalid_secret_name`, `invalid_folder`
- `minting_folder_forbidden`: `/ci/minting` is not a self-service target.
- `secret_not_declared`, `folder_not_declared`, `duplicate_secret_declaration`
- `secret_referenced`, `attestation_missing`, `attestation_invalid`, `attestation_expired`,
  `attestation_window_too_short`, `axiom_reads_present`, `invalid_lookback`
- `reason_required`, `reason_too_long`, `invalid_ttl`, `rotation_not_confirmed`

## Prerequisites before this workflow can run

The protected environment is a mandatory fail-closed prerequisite. Create it and verify it before
the workflow merges:

| Setting | Value |
|---|---|
| Deployment branches | `main` only |
| Required reviewers | `@Kilo-Org/cloud-codeowners`, two approvals |
| Prevent self-review | on |
| Allow administrators to bypass | off |

Without the environment the run gets no approval. Without `main` the run cannot start.

## Evidence and alerting

- Each run writes `secret-crud-audit.json` and repeats it in the job summary. The file holds the
  check, the key, the folder, the declared policies, the attestation window, and the masked reason.
- The artifact keeps for 14 days.
- A break-glass payload goes to `#kilo-admin-actions-feed` through the audit relay.
- The gate proves a request is allowed. It cannot prove what happened in the console. The Infisical
  audit log and the STS audit stream cover the console and bundle side.

## Incident links

- Compromised laptop or stolen session: run the panic-button runbook.
- Suspected secret disclosure: start an incident, rotate first, then investigate.
- Broken production access: dispatch `break-glass-read`, and close the grant after the rotation.
