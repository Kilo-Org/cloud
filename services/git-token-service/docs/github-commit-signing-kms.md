# Kilo-managed AWS KMS GitHub commit signing

Cloud Agent personal GitHub commit signing can use one non-exportable Ed25519 key per
connected user in Kilo's AWS KMS account. The browser and the sandbox never receive AWS
credentials, the key ARN, or private key material. The sandbox sees only the public SSH
signing key and the existing signing endpoint.

## Flow

1. `apps/web` (server) creates the KMS key with `CreateKey`:
   `KeySpec=ECC_NIST_EDWARDS25519`, `KeyUsage=SIGN_VERIFY`, `Origin=AWS_KMS`, tags
   `kilo:service=git-token-service` and `kilo:purpose=github-commit-signing`. It reads the
   public key with `GetPublicKey`, converts the DER SPKI to `ssh-ed25519 <base64>`, and stores
   the key ARN, public key, update time and revision on `user_github_app_tokens`.
2. A Cloud Agent sandbox asks the existing provider path to sign raw commit bytes:
   `POST /api/git-sign` for Cloudflare Containers (runtime-proxy origin proof) or the AWS
   stack-proxy `git_sign` link for EC2 BYOC. The quote/allowlist, capability sealing,
   sandbox/session authorization, workspace unanimity, commit validation and per-day quota
   run unchanged before `git-token-service`.
3. `git-token-service` re-reads the authorization row, checks the sealed identity tuple and
   commit shape, resolves the key reference from that trusted row only, and calls
   `Sign` with `MessageType=RAW`, `SigningAlgorithm=ED25519_SHA_512` over the 95-byte SSHSIG
   signed-data preimage (`SSHSIG`, `git`, empty reserved field, `sha512`, commit SHA-512
   digest). It verifies the raw signature against the stored public key, then returns the
   `-----BEGIN SSH SIGNATURE-----` armor. Commit bytes never reach KMS (4096-byte limit) and
   no private key exists outside KMS. Credential/cache reads, role assumption and signing
   share one 10-second deadline, below the sandbox helper's 15-second request timeout, so a
   slow AWS call returns a typed refusal instead of making Git time out.

Existing uploaded OpenSSH keys stay supported by the legacy local signer without an identity
change. New and replacement keys are KMS-only; the private-key upload mutation and UI are
removed.

## Data model

- `user_github_app_tokens.signing_key_kms_key_arn` — active KMS key ARN (null for legacy
  uploaded rows and removed rows).
- `user_github_app_tokens.signing_public_key`, `signing_key_updated_at`,
  `signing_key_version` — active public key, lifecycle timestamp, optimistic lock and grant
  binding revision.
- `user_github_app_tokens.signing_key_encrypted` — legacy uploaded key only; cleared on
  replacement or removal.
- `github_signing_key_cleanups` — outbox of retired KMS key ARNs awaiting
  `ScheduleKeyDeletion` (reason, attempts, next attempt time; no user identity). Rows are
  written in the same transaction that retires/replaces/deletes the active key.

A database check constraint allows either all-null signing fields, a legacy uploaded key, or
a KMS key, never both.

## Lifecycle

- **Rotate:** create a new KMS key, update the row under the identity write lock and expected
  `signing_key_version`, enqueue the old ARN as `replaced`, then best-effort schedule the old
  key for deletion with a 7-day pending window. The user adds the new public key in GitHub
  Settings → SSH and GPG keys → New SSH key → Key type **Signing Key**, then removes the old
  GitHub key. Old capabilities fail the key revision check (`stale_grant`) before any KMS call.
- **Remove:** clears all signing columns and increments the version, even when the GitHub
  connection is revoked/expired; the ARN is enqueued as `removed` and scheduled for deletion.
- **Revoke/disconnect/account deletion:** token rejection, webhook revocation, disconnect and
  `softDeleteUser` clear/delete the active key and enqueue its ARN in the same transaction.
- **Lost access:** disabled, pending-deletion or missing KMS keys fail closed as
  `key_unavailable`; the shim exits non-zero so Git aborts the commit. There is no fallback
  key and no unsigned commit. IAM/transport/config/throttling failures and the shared KMS
  deadline return `signing_unavailable` (HTTP 503). The user can replace or remove the key;
  cleanup removes the outbox row when KMS confirms scheduling or reports that the key is missing.
- **Cleanup retry:** `GET /api/cron/cleanup-github-signing-keys` (hourly Vercel schedule,
  `CRON_SECRET`) processes due outbox rows in a bounded batch. Failures, including
  configuration errors and an uncertain KMS state, retain the record and back off from 1 hour
  to 24 hours. If the database cannot establish whether a key is in use, cleanup defers.
  A process crash or database outage before the outbox write can leave a tagged key for
  operator reconciliation. Confirm that no authorization references it before retiring it.

## IAM least privilege

Provision a dedicated AWS member account and region for this signing workload. Keep unrelated
customer-managed keys out of the signing account. Use separate roles and STS bootstrap
credentials per workload.

AWS requires `kms:TagResource` to create a tagged key. The same grant can let the Web
role tag an existing key within scope, and those tags grant access to that key. Request
tags alone cannot isolate unrelated keys in a shared account. Without a dedicated account,
enforce an equivalent resource boundary before enabling generation. Verify both roles with
a disposable key and confirm the Web role cannot tag or schedule deletion of an unrelated
key and the signer cannot sign with one.

Example policies for a dedicated account follow.

Signer role (assumed by `git-token-service` only):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "kms:Sign",
      "Resource": "arn:aws:kms:<region>:<signing-account>:key/*",
      "Condition": {
        "StringEquals": {
          "aws:ResourceTag/kilo:service": "git-token-service",
          "aws:ResourceTag/kilo:purpose": "github-commit-signing",
          "kms:SigningAlgorithm": "ED25519_SHA_512",
          "kms:MessageType": "RAW"
        }
      }
    }
  ]
}
```

Key admin role (assumed by the Web server only; no `kms:Sign`):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "kms:CreateKey",
      "Resource": "*",
      "Condition": {
        "StringEquals": {
          "aws:RequestedRegion": "<region>",
          "kms:CallerAccount": "<signing-account>",
          "kms:KeySpec": "ECC_NIST_EDWARDS25519",
          "kms:KeyUsage": "SIGN_VERIFY",
          "aws:RequestTag/kilo:service": "git-token-service",
          "aws:RequestTag/kilo:purpose": "github-commit-signing"
        }
      }
    },
    {
      "Effect": "Allow",
      "Action": "kms:TagResource",
      "Resource": "arn:aws:kms:<region>:<signing-account>:key/*",
      "Condition": {
        "StringEquals": {
          "kms:KeySpec": "ECC_NIST_EDWARDS25519",
          "kms:KeyUsage": "SIGN_VERIFY",
          "aws:RequestTag/kilo:service": "git-token-service",
          "aws:RequestTag/kilo:purpose": "github-commit-signing"
        }
      }
    },
    {
      "Effect": "Allow",
      "Action": ["kms:GetPublicKey", "kms:ScheduleKeyDeletion"],
      "Resource": "arn:aws:kms:<region>:<signing-account>:key/*",
      "Condition": {
        "StringEquals": {
          "aws:ResourceTag/kilo:service": "git-token-service",
          "aws:ResourceTag/kilo:purpose": "github-commit-signing"
        }
      }
    }
  ]
}
```

The bootstrap principals should only be able to assume these roles from the owning workload.
`kms:GetPublicKey` may be granted to the signer role scoped the same way if a future health
check needs it; signing itself needs only `kms:Sign`. Scope `aws:RequestedRegion` to the
configured region if the deployment uses a narrower policy.

## Cost and quotas

- **Storage:** $1.00 per customer-managed KMS key per month (prorated hourly), same for
  asymmetric keys. Keys scheduled for deletion are not charged. One active key per signing user;
  1,000 users cost about $1,000/month while active.
- **Requests:** asymmetric `Sign`/`GetPublicKey`/`Verify` requests are excluded from the
  20,000/month free tier; $0.15 per 10,000 requests (us-east-1 example). One `Sign` per signed
  commit; `CreateKey`/`GetPublicKey` only on key generation; `ScheduleKeyDeletion` on retirement.
- **Quotas (defaults, adjustable):** 100,000 customer-managed keys per account/region;
  1,000 ECC `Sign`/`Verify` requests per second per account/region; `CreateKey` 5 rps;
  `GetPublicKey` 2,000 rps; `ScheduleKeyDeletion` 15 rps. Monitor active key count against the
  key quota.

## Monitoring and log hygiene

- Axiom events: `github_user_commit_sign_denied` (fixed reason), `github_user_commit_sign_kms_error`
  (fixed reason + bounded KMS error code), `github_user_signing_key_cleanup_deferred` and
  `github_user_signing_key_cleanup_failed` (fixed error code), plus the cron summary counts.
- Alarm on `signing_unavailable` and `key_unavailable` rates and on non-empty/stale cleanup
  outbox rows.
- Logs never include private key material, commit bytes/contents, key ARN, account id, or AWS
  response text.

## Authorized-service caveat

KMS makes the key non-exportable; it does not stop an authorized caller from requesting a
signature. Anyone who can act as `git-token-service` or assume its signer role can request a
signature for any key the role policy allows. The security boundary is the service's
authorization and commit-validation checks, the sealed capability and grant model, the
least-privilege role, and AWS CloudTrail `kms:Sign` audit events.

## Rollout and rollback

1. Apply the additive migration (`0497_github_signing_kms`).
2. Provision IAM roles and policies. Configure these STS workload secrets.
   - `web`: `GITHUB_COMMIT_SIGNING_KMS_KEY_ADMIN_CREDENTIALS` and
     `GITHUB_COMMIT_SIGNING_KMS_KEY_ADMIN_ROLE_ARN`
   - `git-token-service`: `GITHUB_COMMIT_SIGNING_KMS_SIGNER_CREDENTIALS` and
     `GITHUB_COMMIT_SIGNING_KMS_SIGNER_ROLE_ARN`

   Set `GITHUB_COMMIT_SIGNING_KMS_REGION` on `kilocode-app`.
3. Deploy `git-token-service` (KMS signer + legacy compatibility + cleanup enqueue).
4. Deploy `apps/web` (KMS generation/removal, upload removed, cleanup cron, UI).

To stop new keys and replacements, disable `kms:CreateKey` for the Web key-admin role.
Keep the permissions for existing-key signing and retirement. Keep KMS-aware versions of Web
and `git-token-service` deployed while any KMS authorization or pending cleanup exists.

Only roll back to a release that predates KMS after generation has stopped, all KMS keys
have been removed from authorization records through the KMS-aware lifecycle, and the cleanup
outbox has drained. The older revocation writers cannot clear the new ARN field and can fail
the signing-key constraint. Verify revocation, removal, disconnect, and account deletion
before any rollback that retains KMS records. Existing uploaded keys keep their legacy
signing path throughout.
