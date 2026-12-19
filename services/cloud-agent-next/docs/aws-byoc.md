# AWS BYOC

## EC2 sandboxes

Cloud Agent provisions one private `m7i.large` VM per workspace or standalone sandbox.
The VM provides two vCPUs and 8 GiB of memory, and one encrypted 32 GiB root disk.
The workload runs directly on the VM. There is no Docker.
A new root disk loads its image at 300 MiB/s (`VolumeInitializationRate`), so the first boot does
not wait for blocks to load lazily. AWS bills this per GiB of the image snapshot.
The customer owns the VPC, the VMs, their disks, the images, the stack proxy, and the artifact bucket.
The Cloud Agent Worker controls admission and lifecycle.

An EC2 account quota can refuse a create (`VolumeLimitExceeded`, `VcpuLimitExceeded`,
`InstanceLimitExceeded`, `AddressLimitExceeded` or `MaxSpotInstanceCountExceeded`). The turn then
fails at once with `byoc_aws_quota_exceeded` instead of spending its create retry: the customer
frees resources or raises the quota in their AWS account. With the default-off
`CLOUD_AGENT_COMPUTE_ACCOUNT_LIMIT_CODE=1` rollout gate enabled, the run report, terminal
callback, and polling projection classify it as the user compute account limit
(`compute_account_limit_reached`); before activation they keep the legacy `container_limit_reached`
classification. See [runtime-rollout.md](runtime-rollout.md#compute-account-limit-failure-code-rollout).
A capacity error such as `InsufficientInstanceCapacity` keeps the retry.

The image has cloud-init off, no SSH server, and no SSH host keys; the stack exposes no SSH port.
At boot, `kilo-role` chooses the VM's role. A sandbox has IMDS
off, so the token request fails with 403 at once. The proxy reads its settings from its user data,
a `#kilo-proxy-env v1` or `#kilo-proxy-env v2` file. Any other answer fails the boot, so a proxy
never starts as a sandbox.
The sandbox subnet has no route to the internet, no AWS DNS, and no instance identity.
DHCP points DNS at the stack proxy (`10.84.0.10`). All sandbox egress, Git included, goes
through that proxy and leaves from the stack's Elastic IP. Customers can allowlist that address.
Setup shows it in Compute settings, and revalidation refreshes it. The customer steps for a
GitHub organization IP allow list, including the separate Kilo egress pair, are in
[GitHub IP allow lists with Kilo fixed egress](../../../docs/github-ip-allow-list.md).

An idle stop keeps the VM and its disk. The next allocation starts the same VM. Kilo does not
snapshot a disk on idle stop. A prepared environment is an image of a stopped builder's root disk.
New workspaces of that environment boot from the image. Start fresh and permanent deletion retire
the exact workspace generation. Images can contain private files, so keep them in the enrolled
AWS account.

A retained disk is the fast resume point, not a permanent allocation. The Worker releases a stopped
workspace's disk after one of two grace periods:

- `BYOC_RETAINED_DISK_IDLE_MS` (default 10 minutes) for a workspace with no interactive session.
  Webhook, code-review and scheduled work rarely resumes its disk, and every retained disk is a paid
  EBS volume. A production account filled its gp3 quota with one-off workspaces that were held for a
  full day.
- `BYOC_RETAINED_INTERACTIVE_DISK_IDLE_MS` (default 14 days) for a workspace that ever had an
  interactive session (`cloud-agent-web`, `desktop`, `agent-manager`). The user may return, so the
  disk is worth keeping longer.

The workspace records the interactive classification when such a route attaches and keeps it until
the workspace is deleted. The stop path retires routes before the release is scheduled, so the
persisted mark, not a live route, selects the grace period. Deleting the last session of a stopped
workspace starts the same grace period for that workspace, and an interactive origin no longer
blocks the release.

The release waits while any of these is true:

- the workspace is a `sandbox_v1` workspace, whose preserved disk is part of its resume contract;
- a route or the workspace is preparing, so a create, prepare, restore or wake is in flight;
- a restore from the retained disk has not reported success, or its failure still offers recovery;
- the workspace has an explicit `idle_timeout_ms`, whose owner asked for that lifetime;
- the stop was never confirmed, so the VM may still run.

The Worker calls `retainedWorkspace.destroy({ generation, allocationId })` for a release, and
`destroy({ generation })` for Start fresh and permanent deletion. The provider checks the
generation and allocation id, and the retained-or-destroying phase, inside its workspace lock, so
a newer allocation that reserved the same generation keeps its disk. A resumed workspace
cancels a pending release and keeps its disk; a workspace that resumes after the release cold-starts
on a new disk. Deleting the whole workspace keeps its immediate path and destroys the disk at
once.

A release of an interactive workspace leaves one notice for its first interactive resume, written
only after the provider confirms the disk is gone. That resume starts a fresh VM and its preparation
row reports that the workspace files were reset and the period the workspace was unused. The notice
is recorded once per workspace, dropped after that resume, and cleared with the workspace. A warm
resume, a refused teardown or an unattended release leaves no notice.

Each release is logged as `retained_workspace_release_scheduled`, `_cancelled`, `_succeeded` or
`_failed`, and a scheduling failure is logged as `retained_workspace_release_schedule_failed`:

- `_scheduled` carries `graceKind` (`unattended` or `interactive`), `graceMs` and `diskSizeGiB`.
- `_cancelled` carries `reason`, `idleMs` and `diskSizeGiB`.
- `_succeeded` carries `outcome` (`destroyed` or `refused`), `graceKind`, `idleMs`, `attempts` and
  `diskSizeGiB`.
- `_failed` from a teardown attempt carries `idleMs`, `diskSizeGiB` and either
  `reason: 'retryable'` or `errorName`. The alarm catch logs only `errorName`.
- `retained_workspace_release_schedule_failed` logs only `errorName`.

## Stack proxy

One proxy VM per stack applies the egress policy of every sandbox in the stack. It proves its
instance role to the Worker over one WebSocket link. The Worker's `AwsStackProxy` Durable Object
holds the stack's grants, keyed by sandbox source address. A VM becomes active only after its
grant is recorded. It stops or terminates only after the proxy confirms the grant is gone.

Sandbox VMs hold no Worker credential. The proxy sends SCM credential headers over the link for
each request, applies the headers the Worker returns, and sends the request from its own address.
The proxy CA lives in SSM, so a proxy restart keeps sandbox trust.

The proxy sends one bounded diagnostics message per minute over the link (protocol 5). Each
failure counter names only the failure layer (`listener_max_connections`,
`tls_client_hello_timeout`, `grant_connection_limit`, `grant_unavailable`, `audit_failed`,
`doh_resolution_failed`, `upstream_connect_or_tls_failed` or
`tunnel_closed_before_response`), the destination host family (`kilo_worker`, `models_dev`,
`scm`, `other` or `unknown`) and the protocol. It carries no hostnames, URLs, headers, tokens or
payloads. The message also reports one capacity entry per listener (`http` and `https`), also in
quiet intervals with no failures or rejections: the listener's actual `limit`, `activeSockets` at
the interval end, `peakSockets` and `peakUtilization` (peak divided by limit) within the interval,
`rejected` listener-cap rejections, and whether utilization was sustained high. `rejected` counts
the same rejections as the `listener_max_connections` failure counter, so a rejection is never
counted twice. A listener is warned when peak utilization stays at or above 80% for two
consecutive intervals (2 minutes at the default 60 second interval); the proxy writes
`aws_stack_proxy_listener_capacity_warning` to its journal while the condition holds.

The Worker logs every nonzero failure counter with `logTag: aws_stack_proxy_egress_failures` and
the interval's `endedAt` time. It logs each capacity entry with
`logTag: aws_stack_proxy_listener_capacity` at info level, and a sustained high interval also logs
`logTag: aws_stack_proxy_listener_capacity_warning` at warn level. The proxy also writes the
aggregate and one rate-limited first-failure line per key to its journal
(`aws_stack_proxy_egress_failures` and `aws_stack_proxy_egress_failure`). Diagnostics change no
listener cap, policy decision or timeout, and the reported limit comes from the listener rather
than a fixed constant. Unsent intervals are retained in memory across a brief Worker link outage,
including sends attempted while the socket is closing, and sent after reconnect up to ten
intervals. See
[Axiom capacity monitoring](aws-stack-proxy-capacity-observability.md) for queries and alert setup.

## Personal commit signing

An EC2 sandbox signs Git commits with the user's personal GitHub signing key when the
workspace's SCM grant carries one. The private key stays in `git-token-service`; the
sandbox only posts raw commit bytes.

- The wrapper runs `kilo-git-sign` as Git's `gpg.ssh.program`, and the platform sets
  `KILO_GIT_SIGN_URL=http://10.84.0.10:3129/git-sign` for the workspace.
- The stack proxy looks up the sandbox's live grant by source address and sends
  `git_sign` over the link with the sandbox's runtime handle and the commit bytes.
- `AwsStackProxy` validates the commit shape, asks the session's Durable Object for
  the handle and fence, and the Sandbox Durable Object authenticates the grant row
  against the live EC2 workspace. It then applies the workspace-wide unanimity rule
  and the 1,000-attempts-per-UTC-day quota before `GIT_COMMIT_SIGNER` signs.
- A refusal is final for that commit: 400 malformed bytes, 401 stale handle, 403
  denied, 429 quota, 503 unavailable. Malformed bytes never consume quota.
- The direct facade `POST /api/git-sign` stays 403 for EC2: only the authenticated
  stack-proxy link can present the grant proof.

### Rollout order

1. Deploy `cloud-agent-next` first. It accepts stack-proxy protocol 5, still
   accepts protocol 4 `egress_diagnostics` without capacity fields, projects
   `git.signing` for EC2 when the connected proxy reports protocol 3 or later, and
   accepts `egress_diagnostics` from protocol 4 and capacity entries from protocol 5.
2. Then publish the signed SSM stack-proxy release (protocol 5). A proxy release
   that sends protocol 5 to an older Worker fails the proof contract and closes the
   link, which drops the stack's egress until the Worker is current. A protocol 4
   proxy keeps egress, signing and failure diagnostics (without capacity) after the
   Worker update; a protocol 3 proxy keeps egress and signing after the Worker update
   but sends no diagnostics; a protocol 1 or 2 proxy keeps egress only and receives
   no signing projection.
3. A protocol 5 proxy needs a Worker that accepts protocol 5. To roll back the
   Worker while a protocol 5 proxy is connected, restore that proxy to protocol 4 or
   roll the Worker only to a release that still accepts protocol 5. A protocol 4
   proxy keeps egress, signing and failure diagnostics on any Worker that accepts
   protocol 4 and sends no capacity diagnostics. A protocol 3 proxy keeps egress and
   signing on any Worker that accepts protocol 3 and sends no egress diagnostics. A
   protocol 1 or 2 proxy keeps egress only; it has no signing projection, so commits
   fail closed until the proxy is updated. A runtime that is already running keeps
   its signing configuration until it restarts.

## Network secrets

An EC2 environment keeps each network secret value in the stack's SSM Parameter Store, as a
`SecureString` under `/kilo/<installation>/secrets/<id>`, encrypted with the stack key.
Postgres keeps only `{ "aws": { installation, parameter, version } }`.
A new value is a new version of the same parameter. A workspace keeps the version it captured,
also after a VM restart or resume, so only new workspaces get the new value. To revoke a leaked
value, delete the secret. Existing workspaces then fail with `503 network_secret_unavailable`.

The web app sends the value, sealed to the Worker key, to the Worker setup route. The Worker
writes it with the stack's controller role, which can encrypt but cannot read. A failed save
removes the parameters it created. A deleted secret or environment removes its parameters after
commit, unless a setup draft or revert snapshot still names them.

At request time the proxy terminates TLS only for the grant's secret hosts. It asks the Worker to
admit each placeholder. The Worker checks the live grant, host, and allowlist, and returns the
parameter version, never a value. The proxy reads that version with its own role and caches it
for 60 seconds.

## Publish a release and enroll a connection

The `BYOC Image Release` workflow bakes and publishes each release in the BYOC release account.
Do not bake images on a workstation. The release account holds only the release roles, the bake
network, the release bucket and the public images; it holds no Kilo role that can reach customer
accounts.

### Set up the release account once

1. Deploy `deploy/aws/template.release-account.json` in `us-east-1` with `CAPABILITY_IAM`. The
   defaults name this repository. An account holds one GitHub OIDC provider, so the account must
   not have one already. The stack creates:
   - a bake role for the `byoc-image-bake` environment, which launches tagged builders in the bake
     subnet and creates private images;
   - a publish role for the `byoc-image-publication` environment, which makes a tagged image public
     and uploads templates;
   - the release bucket, with public `s3:GetObject` on `templates/*` only;
   - a bake subnet with a security group that has no inbound rules.

   Neither role can change IAM, and the bake role cannot publish an image.
2. Disable image block public access for `us-east-1` and confirm that it stays `unblocked`. An
   organization declarative policy can turn it on again:

   ```sh
   aws ec2 disable-image-block-public-access --region us-east-1
   aws ec2 get-image-block-public-access-state --region us-east-1
   ```

   Keep EBS encryption by default off in `us-east-1`: AWS cannot make an AMI with encrypted
   snapshots public, and `bake.sh` stops when encryption by default is on. Account-level S3 Block
   Public Access must allow the public template policy of the release bucket.
3. A repository admin creates the `byoc-image-bake` and `byoc-image-publication` environments.
   Limit both to the `main` branch. For `byoc-image-publication`, require a reviewer and disable
   self-review and administrator bypass. Verify these rules before setting each role ARN in its
   environment. The approval gate comes from the environment rules. Keep the role ARNs scoped to
   their environments. Declare the other stack outputs in `config/env/github.yaml` for env sync.

### Publish a release

1. Run `BYOC Image Release` from `main` with `publish` selected to queue this candidate for approval.
   Clear `publish` for a private rehearsal. A new dispatch bakes a new candidate.
   - `bundle` tests the image tooling and builds the release bundle. The bundle has no runtime
     archives, so each VM downloads its runtime from the Worker on first use. It includes the
     Ed25519 public keys that [verify signed proxy updates](#stack-and-proxy-updates).
   - `bake` bakes a base layer from the latest Debian 13 AMI, or reuses `base_ami` when it has the
     current toolset digest. It then bakes the release layer. Hosts and the stack proxy boot the same image. Each
     builder carries the tag `kilo:bake-run=<run>-<attempt>`, and the last step of the job
     terminates every builder of the run that is still there, also after a failure or a cancel.
2. Review the candidate in the bake summary. It identifies the commit, AMIs, and bundle, proxy,
   trust store, and template digests. Approve `byoc-image-publication` for that run. The publish job
   checks the image tags against the bake, compares the rendered template digest with the candidate,
   and verifies the image is available and unencrypted. Image block public access must be `unblocked`.
   It uploads `template.ec2.json` with the image in both `HostAmiId` and `ProxyAmiId` to
   `templates/<sha256>/template.ec2.json`, checks the SHA-256 of the public copy, and then makes
   the image public. The publish role can make a tagged release layer public and can create new
   template keys. Retry the publish job to use the same candidate. It accepts a key that already
   holds the same bytes. The job summary reports image visibility and template state on failure.
   Any AWS account can copy the image while it is public.
3. Test the published candidate in `BYOC Test` before updating the production release manifest.
   Use an isolated Worker with both images in `AWS_EC2_HOST_AMI_IDS`. Use the previous manifest to
   create a test stack, then set the candidate manifest and try the update in Compute settings.
   Verify a new install, upgrade, rollback, retained workspace resume, and a signed Git commit.
   Check that the stack keeps its public egress IP during an upgrade.
4. In `config/env/workers.yaml`, append the candidate host AMI to
   `AWS_EC2_BYOC_CONFIG.approvedHostAmiIds`. Keep older IDs for retained workspaces. After the
   candidate passes, set `AWS_EC2_BYOC_CONFIG.release` to the manifest in the publish job summary.
   Run `pnpm env:sync` and `pnpm --filter cloud-agent-next run types`. Deploy the Worker and confirm
   Compute shows the candidate before applying a stack update.
5. Enroll more owners in `BYOC_AWS_IDS` after the release manifest is live and the Kilo role can
   assume new customer controller roles. An owner
   enrolled earlier can start setup, and its CloudFormation stack fails on a private image.
   `org:*` enrolls every organization while keeping personal accounts gated; list a user ID to
   enable that personal account. Verify that a new organization can create a draft through Web with
   no `customerAccounts` field, then launch and verify its CloudFormation stack from Cloud Agent
   Compute settings.

### Image checks

The images must be unencrypted to be public. The customer disks stay encrypted because the
template sets `Encrypted: true` on both root volumes, so EC2 encrypts each new volume with the
customer's EBS key. `bake.sh` prevents cloud-init from generating SSH host keys on the builder.
Before any package update, the base toolset disables and purges `openssh-server` and
`openssh-sftp-server`, removes `/etc/ssh/ssh_host_*` immediately after, and asserts the server is
absent at the end, so no server upgrade can generate host keys. The release builder reads the
private bundle with its instance role, so no download credential is written to the image volume.
`bake.sh` fails when EBS encryption by default is on, when the new image has an encrypted EBS
mapping, when signed-URL data remains in cloud-init metadata or logs, or when SSH host keys, the
SSH server, or private key material remains on the image volume. The builder powers off only after
every step and check passed.

### Release manifest

The production Worker takes the public release values from `AWS_EC2_BYOC_CONFIG` in `wrangler.jsonc`.
`config/env/workers.yaml` manages that variable. `pnpm env:sync` generates it in Wrangler.
`approvedHostAmiIds` lists the images added through Worker deploys. `release` contains the published
manifest: `format`, `templateVersion`, `imageId`, `proxyImageId` for v2, and `template` with `bucket`,
`key`, and `sha256`. Setup checks the template hash before it offers the link.

The Worker also reads the existing STS host allowlist so pre-migration stacks and retained
workspaces can use older images. Leave those values in place during the migration. Future releases
update the Worker environment manifest. Local environments without `AWS_EC2_BYOC_CONFIG` can still use
`AWS_EC2_HOST_AMI_IDS` and `AWS_EC2_BYOC_RELEASE` from `.dev.vars`.

To restore the pre-migration offer, set `release` to `"legacy"` and sync the environment manifest.
Deploy the Worker with the expanded `approvedHostAmiIds` list. For later rollbacks, set `release`
to the previous manifest and keep the expanded list. The controller resolves live `HostAmiId` and
numbered `LaunchTemplateVersion` from settled `DescribeStacks` outputs on every launch.

The stack creates its Elastic IP with `DeletionPolicy: RetainExceptOnCreate` and
`UpdateReplacePolicy: Retain`, so a newly allocated Elastic IP is deleted if initial stack creation
rolls back while surviving normal stack deletion and update replacement. To keep an address that is
already allowlisted, set the `EgressAllocationId` parameter on the CloudFormation review page to an
existing `eipalloc-` ID. Apply `deploy/aws/stack-policy.ec2.json` to guard `EgressAddress`, VPC
subnets, `ProxyAddressReservation`, `StackKey`, and `Artifacts` from accidental replacement or
deletion during updates.

## Stack and proxy updates

- **Signed proxy code updates.** `kilo-proxy-updater.timer` can apply a JSON manifest from
  SSM parameter `/kilo/<installation>/proxy-release` (or the stack `ProxyRelease` parameter),
  signed with `deploy/aws/ec2-image/sign-proxy-release.mjs`. It accepts a manifest only when its
  Ed25519 key is in `/opt/kilo/proxy/release-keys.json`, then verifies the SHA-256 and
  `node --check`, swaps `/var/lib/kilo-proxy/current`, restarts only `kilo-proxy.service`, and
  rolls back on readiness failure. The image includes the public verification keys in
  `ec2-image/release-keys.json`. Keep the private signing keys outside CI. To rotate a key, ship
  its public key in an image before offering releases signed with the new key.
- **OS / AMI / instance-type / IAM stack updates on v2 stacks (single Change Set with automatic rollback):**
  Template v2 uses Option B (`ProxyAddressReservation` for `10.84.0.10/32`, `CreationPolicy` on
  `ProxyInstance`, decoupled `ProxyAmiId`, and active 2s IMDS ownership fencing + 15s reclaim timer).
  On v2 stacks, `10.84.0.10` is a secondary private IP on the proxy ENI, so a single CloudFormation
  Change Set from Compute settings ("Update stack") using `UsePreviousValue=true` on preserved
  parameters can replace `ProxyInstance` while keeping `EgressAddress` untouched and rolling back
  automatically on failure. Existing retained workspaces resume cleanly on their creation-time AMI
  while new sandboxes launch on the updated `HostAmiId`.
- **Upgrading a legacy v1 stack to v2 is not available yet:** In v1, `ProxyInterface` owns
  `10.84.0.10` as its **primary** private IP attached to the old `ProxyInstance` at device 0. EC2
  `AssignPrivateIpAddresses` can only reassign secondary IPs, while CloudFormation
  create-before-delete waits for the replacement v2 `ProxyInstance` to signal before deleting the
  old instance and ENI. A single Change Set therefore cannot move a live v1 stack to v2. Compute
  settings gates v1→v2 updates and shows no Change Set action. Kilo has not shipped the staged
  migration that releases the v1 proxy network interface while keeping the retained Elastic IP, so
  **live v1 stacks must stay as they are**. Do not release or change the v1 proxy interface.
- **No Change Set for a live v1 stack:** In-place updates need Template v2 on both the live stack
  and the published release. Compute settings offers no Change Set action for a v1 stack, also
  when its host AMI differs from a v1 release, so its proxy interface and fixed egress address stay
  untouched.
- **Clean disconnect:** Use "Disconnect AWS compute" in Compute settings to revoke the proxy
  Durable Object link and remove the Kilo connection record while leaving the AWS stack and
  retained Elastic IP intact. A disconnect is final for that installation: a connection check that
  finishes later cannot restore the proxy link. Start a new setup to connect the stack again.
- **Rollout order:** Deploy the Worker and the Web code with this change first, and keep the
  legacy Template v1 release manifest until both are live. Then switch `AWS_EC2_BYOC_RELEASE` to
  Template v2. The manifest is the activation switch: `prepare` returns its `templateVersion`, and
  an older Web build rejects a Template v2 setup intent. A Template v1 draft reports exactly the v1
  connection fields, so an older Web build can finish a v1 setup against a newer Worker.
- **SCM body field rollout:** Deploy the Worker that accepts the base64 GitHub GraphQL body on an
  SCM decision before the proxy release that sends it. A proxy release that sends the field to an
  older Worker fails the message contract and closes the link, which drops the stack's egress until
  the Worker is current. An older proxy keeps working after the Worker update; its GraphQL requests
  fail closed at redemption instead of carrying a body.
- **Rollback floor:** Once disconnect is enabled, never roll the Worker back below the first
  release that honors disconnect markers (this change), for v1 and v2 connections. An older
  Worker's `grant()` calls `configure()` from the allocation, so a rollback would let a
  disconnected proxy reclaim authority. Rolling back below Template v2 support also leaves
  existing Template v2 connections unreadable.

## Limitations

- A Template v1 stack cannot be updated to Template v2 yet. The staged migration has not shipped,
  so live v1 stacks must stay unchanged.
- The update panel detects a new template version, a changed host or proxy AMI, and a missing
  size-tier output. It cannot see a template change that keeps the same template version and AMIs,
  for example an IAM-only change: publish it in the CloudFormation console, or ship it as a new
  template version when the code supports one.
- A root disk size change still requires updating the stack and controller check together, because
  the controller verifies the launch template's exact 32 GiB root volume size.
- A new host AMI invalidates the environment images of the old one.
- A runtime release that is not in the image is downloaded on the first start of each VM.
- Automatic signed updates default to off. See the [proxy release runbook](proxy-release.md) for activation and recovery.
- EC2 environment builds refuse network secrets.
- A workspace captures its secrets, their hosts and their versions once, when it is created.
  Restarts, resumes and sibling chats keep them.
- Profile network secrets are stored by Kilo, so an EC2 session refuses them. Save them in the
  EC2 environment instead.
- A new setup of the same owner creates a new installation. Secrets saved for the old stack then
  fail as unknown until they are saved again.
- In unrestricted egress mode the proxy does not inspect a placeholder sent to a host that no
  secret names. That request leaves with the placeholder, not the value.
- A save that fails after its SSM write can leave an orphaned parameter if the cleanup call also
  fails. Deleting the stack does not delete its secret parameters or the proxy CA parameter
  (`/kilo/<installation>/proxy-ca`). The stack deletion schedules the stack key for deletion,
  after which these values cannot be decrypted. Delete the parameters by hand.
