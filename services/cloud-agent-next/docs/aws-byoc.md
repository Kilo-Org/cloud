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

1. Deploy `cloud-agent-next` first. It accepts stack-proxy protocol 3 and projects
   `git.signing` for EC2 only when the connected proxy reports protocol 3.
2. Then publish the signed SSM stack-proxy release (protocol 3). A proxy release
   that sends protocol 3 to an older Worker fails the proof contract and closes the
   link, which drops the stack's egress until the Worker is current. An older proxy
   keeps working for egress after the Worker update; it never receives a signing
   projection, so commits fail closed instead of posting to a missing endpoint.
3. To roll back, restore the proxy release first, or roll the Worker back only to a
   release that accepts protocol 3. A runtime that is already running keeps its signing
   configuration until it restarts; after a proxy rollback its commits fail closed with
   the shim's error instead of being signed.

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

1. Bake the base image: `deploy/aws/ec2-image/bake.sh base <debian-13-amd64-ami>`.
2. Build the release bundle:
   `node deploy/aws/ec2-image/build-bundle.mjs --out <file> --runtime <dir> --release <sha256> --release-keys <file>`.
   Give `--release` once for each `RUNTIME_RELEASE_DESCRIPTOR*` value of the Worker. `<dir>` holds
   those releases with the runtime bucket layout (`runtime-artifacts/v1/releases/` and
   `runtime-artifacts/v1/objects/`). The image keeps their archives, so a VM skips the download
   while the Worker's release matches. `--release-keys` installs the Ed25519 trust store at
   `/opt/kilo/proxy/release-keys.json`; without it the image has an empty store and
   `kilo-proxy-updater.timer` rejects every signed release. Use the same key set that signs the
   manifests with `deploy/aws/ec2-image/sign-proxy-release.mjs`.
3. Bake the release image: `deploy/aws/ec2-image/bake.sh release <base-ami> <bundle>`.
   Set `KILO_BAKE_INSTANCE_PROFILE` to an instance profile whose role can read
   `s3://<KILO_BAKE_BUCKET>/ec2-image/*` in the bake account. The builder reads the private bundle
   with that instance role, so no download credential is written to the image volume. The builder
   powers off only after every step and check passed.
4. Verify both images before making the approved host and proxy AMIs public in the release account.
   The images must be unencrypted: AWS cannot make an AMI with encrypted snapshots public, and
   `CopyImage` cannot decrypt an encrypted AMI. The customer disks stay encrypted because the
   template sets `Encrypted: true` on both root volumes, so EC2 encrypts each new volume with the
   customer's EBS key. `bake.sh` prevents cloud-init from generating SSH host keys on the builder.
   Before any package update, the base toolset disables and purges `openssh-server` and
   `openssh-sftp-server`, removes `/etc/ssh/ssh_host_*` immediately after, and asserts the server
   is absent at the end, so no server upgrade can generate host keys. `bake.sh` fails when EBS
   encryption by default is on in the bake account and Region, when the new image has an encrypted
   EBS mapping, when signed-URL data remains in cloud-init metadata or logs, or when SSH host
   keys, the SSH server, or private key material remains on the image volume. Confirm with the
   output of each bake that the image passed those checks before you share it.

   Inspect both images before publishing either one. Image block public access blocks public AMIs
   by default for each Region. Check it and disable it for `us-east-1`, and check the image
   mappings:

   ```sh
   aws ec2 get-image-block-public-access-state --region us-east-1
   aws ec2 disable-image-block-public-access --region us-east-1
   aws ec2 describe-images --region us-east-1 \
     --image-ids <host-ami> <proxy-ami> \
     --query 'Images[].[ImageId,BlockDeviceMappings[].Ebs.Encrypted]'
   ```

   The `describe-images` check only verifies the EBS mapping encryption. Also verify the image
   content by mounting its root snapshot on a helper instance or booting a temporary instance
   from it: confirm that no `/etc/ssh/ssh_host_*` file exists and that `/usr/sbin/sshd` does not
   exist.

   Do not run the publication commands until every listed mapping is `false` and the
   snapshot-content check passed for both images:

   ```sh
   aws ec2 modify-image-attribute --region us-east-1 --image-id <host-ami> \
     --launch-permission 'Add=[{Group=all}]'
   aws ec2 modify-image-attribute --region us-east-1 --image-id <proxy-ami> \
     --launch-permission 'Add=[{Group=all}]'
   ```
5. Publish `deploy/aws/template.ec2.json` in the release bucket, and set the EC2 release manifest
   and AMI allowlist. CloudFormation reads the template with the customer's console session, so
   allow public `s3:GetObject` on the template prefix only. Keep all other release objects private.
   The proxy artifact objects that the manifest URL points to are the exception: the updater
   downloads them without AWS credentials, so they must also be publicly readable.
   Setup reads the template without credentials and checks its SHA-256 before it offers the link.
   Keep the existing `customerAccounts` list in `AWS_EC2_BYOC_RELEASE` through the Worker rollout.
   The previous Worker rejects a manifest without it, so removing the field before the new Worker
   is live and rollback to the previous Worker is no longer possible disables setup for existing
   organizations.
6. Deploy the Worker and Web build that parse setup intents with `customerAccounts` optional and
   ignored. While Vercel promotion finishes, the previous Web build still parses the prepare
   response with the old schema, so the Worker sets `customerAccounts` to `[accountId]` in that
   response; the compatible Web build accepts a missing field and a new account.
7. Enroll more owners in `BYOC_AWS_IDS` only after the public images and release manifest from
   steps 4-5 are published and the Kilo role can assume new customer controller roles. An owner
   enrolled earlier can start setup, and its CloudFormation stack fails on the private images.
   `org:*` enrolls every organization while keeping personal accounts gated; list a user ID to
   enable that personal account. Verify that a new organization can create a draft through Web with
   no `customerAccounts` field, then launch and verify its CloudFormation stack from Cloud Agent
   Compute settings.
Set `AWS_EC2_BYOC_RELEASE` to JSON with `format`, `templateVersion`, `template`, `imageId`, and
`proxyImageId`. The `template` field contains `bucket`, `key`, and `sha256`. `proxyImageId` is
required when `templateVersion` is 2; the legacy Template v1 manifest has no proxy fields.
`customerAccounts` is optional and ignored by this Worker, and existing manifests that include it
still parse. Keep the existing list in the manifest until the new Worker is live and rollback to a
Worker that requires it is no longer possible; the previous Worker rejects a manifest without it.
Populate `Mappings.KiloRelease` in `deploy/aws/template.ec2.json` with the published
`HostAmiId` and `ProxyAmiId` before uploading the template, and add the `HostAmiId` to
`AWS_EC2_HOST_AMI_IDS`. The controller resolves live `HostAmiId` and numbered
`LaunchTemplateVersion` from settled `DescribeStacks` outputs on every launch.

The stack creates its Elastic IP with `DeletionPolicy: RetainExceptOnCreate` and
`UpdateReplacePolicy: Retain`, so a newly allocated Elastic IP is deleted if initial stack creation
rolls back while surviving normal stack deletion and update replacement. To keep an address that is
already allowlisted, set the `EgressAllocationId` parameter on the CloudFormation review page to an
existing `eipalloc-` ID. Apply `deploy/aws/stack-policy.ec2.json` to guard `EgressAddress`, VPC
subnets, `ProxyAddressReservation`, `StackKey`, and `Artifacts` from accidental replacement or
deletion during updates.

## Stack and proxy updates

- **Routine proxy code updates (~2s, zero VM reboot, zero EIP touch):** Update SSM parameter
  `/kilo/<installation>/proxy-release` (or the stack `ProxyRelease` parameter) with a JSON manifest
  signed via `deploy/aws/ec2-image/sign-proxy-release.mjs` using an Ed25519 key whose public key is
  baked into `/opt/kilo/proxy/release-keys.json`. `kilo-proxy-updater.timer` verifies the signature,
  SHA-256, and `node --check`, atomically swaps `/var/lib/kilo-proxy/current`, restarts only
  `kilo-proxy.service`, and rolls back automatically on readiness failure.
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
