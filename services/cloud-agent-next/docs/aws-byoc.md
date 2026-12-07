# AWS BYOC

## EC2 sandboxes

Cloud Agent provisions one private `m7i.large` VM per workspace or standalone sandbox.
The VM provides two vCPUs and 8 GiB of memory, and one encrypted 32 GiB root disk.
The workload runs directly on the VM. There is no Docker.
A new root disk loads its image at 300 MiB/s (`VolumeInitializationRate`), so the first boot does
not wait for blocks to load lazily. AWS bills this per GiB of the image snapshot.
The customer owns the VPC, the VMs, their disks, the images, the stack proxy, and the artifact bucket.
The Cloud Agent Worker controls admission and lifecycle.

The image has cloud-init off. At boot, `kilo-role` chooses the VM's role. A sandbox has IMDS
off, so the token request fails with 403 at once. The proxy reads its settings from its user data,
a `#kilo-proxy-env v1` file. Any other answer fails the boot, so a proxy never starts as a sandbox.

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

## Stack proxy

One proxy VM per stack applies the egress policy of every sandbox in the stack. It proves its
instance role to the Worker over one WebSocket link. The Worker's `AwsStackProxy` Durable Object
holds the stack's grants, keyed by sandbox source address. A VM becomes active only after its
grant is recorded. It stops or terminates only after the proxy confirms the grant is gone.

Sandbox VMs hold no Worker credential. The proxy sends SCM credential headers over the link for
each request, applies the headers the Worker returns, and sends the request from its own address.
The proxy CA lives in SSM, so a proxy restart keeps sandbox trust.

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
   `node deploy/aws/ec2-image/build-bundle.mjs --out <file> --runtime <dir> --release <sha256>`.
   Give `--release` once for each `RUNTIME_RELEASE_DESCRIPTOR*` value of the Worker. `<dir>` holds
   those releases with the runtime bucket layout (`runtime-artifacts/v1/releases/` and
   `runtime-artifacts/v1/objects/`). The image keeps their archives, so a VM skips the download
   while the Worker's release matches.
3. Bake the release image: `deploy/aws/ec2-image/bake.sh release <base-ami> <bundle>`.
   The builder powers off only after every step and check passed.
4. Share the approved AMI and its encrypted root snapshot with the authorized customer accounts.
5. Publish `deploy/aws/template.ec2.json` in the release bucket, and set the EC2 release manifest
   and AMI allowlist. CloudFormation reads the template with the customer's console session, so
   allow public `s3:GetObject` on the template prefix only. Keep all other release objects private.
   Setup reads the template without credentials and checks its SHA-256 before it offers the link.
6. Enable the owner in `BYOC_AWS_IDS`. In Cloud Agent Compute settings, launch and verify the
   customer CloudFormation stack.

Set `AWS_EC2_BYOC_RELEASE` to JSON with `format`, `templateVersion`, `template`, `imageId`, and
`customerAccounts`. The `template` field contains `bucket`, `key`, and `sha256`. Add the same AMI
ID to `AWS_EC2_HOST_AMI_IDS`. The controller verifies the stack outputs and the immutable
launch-template version before launch.

The stack creates its Elastic IP. To keep an address that is already allowlisted, set the
`EgressAllocationId` parameter on the CloudFormation review page to an existing `eipalloc-` ID.

## Limitations

- The proxy code is in the AMI. A proxy update needs a new image and a new stack, because the
  proxy's fixed network interface blocks a replacement. A stack-owned Elastic IP then changes,
  so set `EgressAllocationId` to keep the address. A `KiloOrigin` change also needs a new stack.
- A root disk size change also needs a new stack. The controller accepts only a launch template
  with the exact size, and an image cannot launch on a disk smaller than its snapshot.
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
