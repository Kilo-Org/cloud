# Production proxy releases

Keep automation disabled until the release operator verifies all prerequisites.
Never enroll BYOC Test, grant its account a role, or include it in a rehearsal.
Use local fixtures for rehearsals.

## Provisioning

1. Deploy the Worker first. Its production health endpoint checks the GitHub OIDC
   issuer, audience, repository, main ref, environment and workflow. It returns
   the supported protocol range and the active link for the requested stack.
   The link must match the account and region and acknowledge its grant snapshot.
   Keep the Worker compatible with both versions until recovery finishes.
   Increase the protocol number for incompatible message changes.
2. Use an asymmetric KMS signing key in us-east-1 with
   `ECC_NIST_EDWARDS25519` and `SIGN_VERIFY`. Verify that the SPKI public
   key matches the selected entry in `deploy/aws/ec2-image/release-keys.json`
   and every enrolled image. If the current private key cannot sign remotely,
   add a new public key alongside the existing key. Publish and install the
   updated image through the separate approved image process first. Keep old
   public keys and artifacts available for rollback. Never export private keys to CI.
3. Prepare a dedicated S3 release bucket in us-east-1. Permit anonymous HTTPS
   reads only for `proxy/<sha256>/stack-proxy.mjs`. Require conditional creates
   with `If-None-Match: *` and deny overwrites and deletion. Use a separate
   private versioned state bucket. Seed `production.json` once with
   `{"run":0,"pending":[]}`. Restrict state access to release operations.
   Retain prior versions for incident recovery and expire noncurrent versions
   after the operational retention period. Never reset the run counter.
4. Protect the GitHub environment `byoc-proxy-production` for main only.
   Follow the image role trust conditions in `deploy/aws/template.release-account.json`.
   Use a separate GitHub OIDC role. Require the STS audience, canonical repository
   environment subject, main ref and the exact main workflow
   `.github/workflows/byoc-proxy-release.yml`. Allow the reusable workflow
   and its direct recovery run. Check the direct workflow claim during setup.
   Allow one-hour sessions. Grant only the following permissions.

| Resource | Actions |
|---|---|
| One signing key | `kms:Sign` with `ED25519_SHA_512` |
| Release object prefix | `s3:PutObject` for conditional creates |
| Private journal object | `s3:GetObject`, `s3:PutObject` with conditional writes |
| Explicit production role ARNs | `sts:AssumeRole` |

5. For each opted-in production installation, provision the dedicated role
   `byoc-proxy-production-<installation>`. Trust only the release role.
   Grant only `ssm:GetParameter` and `ssm:PutParameter` on that installation's
   existing `/kilo/<installation>/proxy-release` parameter. Require overwrite
   on writes. Exclude test accounts in the release role policy. Keep the
   controller and image roles unchanged. The deploy job needs no CloudFormation,
   EC2, shell, database or Worker write access.
6. Enroll only supported v2 stacks with the updater timer running. Verify the
   signed baseline, public download, live version and protocol first. Bootstrap
   baked stacks separately with an approved signed release. When a stack enables
   `RequirePrivilegedSourcePort`, publish a signed release built from a source
   that reads `KILO_VM_ENDPOINT_REQUIRE_PRIVILEGED_PORT` before keeping a signed
   release on that stack; the updater rejects older bundles while the setting is
   enabled. Never reuse a version for different bytes or rename unchanged bytes.
   CloudFormation owns the parameter resource. The job changes its live value
   directly. Keep `UsePreviousValue` for routine stack updates. Avoid concurrent
   stack updates, replacement and manual SSM writes. Reconcile the live value
   before replacement.

## Environment and activation

Set these seven variables in the protected GitHub environment `byoc-proxy-production`.

| Name | Content |
|---|---|
| `PROXY_RELEASE_ROLE` | Release role ARN |
| `PROXY_SIGNING_KEY`, `PROXY_KEY_ID` | KMS key ARN and image trust store key name |
| `PROXY_RELEASE_BUCKET`, `PROXY_STATE_BUCKET` | Dedicated bucket names |
| `PROXY_BASELINE_ORIGIN` | Optional exact HTTPS origin of existing signed artifacts, without trailing slash |
| `PROXY_WORKER_ORIGIN` | Direct production Worker HTTPS origin |

Store only `PROXY_TARGETS` as an environment secret. It contains the private
installation mapping as an ordered JSON array of approved production targets.

Each entry requires `installation` (UUID), `account` (12 digit string),
`region`, `environment` equal to `production`, `optIn` equal to true and
`stage`. Start with one entry whose stage is `internal`. Verify this internal
production stack independently. Add up to eight opted-in entries with stage
`production` after the first successful release. The limit bounds five waves
and leaves recovery time within the 50-minute job. Keep the role allowlist
and enrollment synchronized. Do not remove permissions during recovery.

Set `BYOC_PROXY_RELEASE_ENABLED` to `'true'` in `config/env/github.yaml`
through a separate reviewed change. The next recorded production deployment
builds the selected CI-green main SHA. The build has no signing permissions.
The protected job verifies the digest, signs the existing canonical payload
and verifies the signature and public bytes. Identical manifests skip SSM writes.
The deployment record covers the application and Workers. Check the proxy job
separately. A failed proxy release does not revert the application.

## Monitoring and recovery

Monitor both Deploy to Production and BYOC proxy release for failure,
cancellation or timeout. Alert on a nonempty journal after either job finishes.
Inspect sensitive state only in the restricted account. The updater polls
every minute. Each wave requires advancing heartbeats for 60 seconds on
the same link within four minutes. Every wave includes earlier stacks. Before writing the next wave, the job
checks that each earlier link still has the connection time that passed the last window.
The check covers authenticated link health, not a full session or egress probe.

A failure restores the exact signed strings from the journal and checks
SSM and fresh heartbeats again. A failed or cancelled deployment triggers an
independent recovery run. The next release also checks for interrupted work
before promotion. A recovered interruption stops that promotion. An unexpected
SSM value blocks automatic overwrite. Never clear a pending journal by hand.

If rollback remains unverified, stop new deployments and inspect the journal,
parameter versions, artifact access, Worker protocol range, updater service
and proxy service. Restore the compatible Worker first if necessary.
Resolve conflicting writes with the stack owner. Retry the failed recovery
workflow while enrollment and permissions remain intact. If recovery cannot
run, restore each recorded baseline through the authorized operator role.
Verify the exact SSM values and sustained live versions, then rerun recovery.
Keep automation enabled until recovery completes. Disable it through the
manifest before maintenance. A new recorded main deployment retries promotion.
A release rejected locally by the updater may require a corrected artifact
because the updater remembers failed digests.
