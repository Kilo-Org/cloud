# Deploy the GitHub egress stack

This stack runs the GitHub egress service on AWS. Customers allow the two fixed NAT addresses, and
callers reach the service through the load balancer on 443. The template creates the network, the
load balancer, one instance per Availability Zone, the log group and alarm, flow logs, and optional
CloudTrail and GuardDuty. It does not create the AMI, the certificate or the DNS record.

## Account and region

- Apply the stack in the separate Kilo production AWS account for GitHub egress. Do not apply it
  in a customer BYOC account or a shared test account.
- Use `us-east-1`. The ACM certificate must be in the same region. A CloudFormation rule rejects
  every other region.
- Run one stack per account and region. The service log group name is fixed at
  `/kilo/github-egress` because the image's CloudWatch agent configuration names it.
- Confirm the caller before the first apply: `aws sts get-caller-identity`.

The stack creates one VPC (`10.60.0.0/16`) with two public and two private subnets across two
Availability Zones. Each zone has one NAT gateway with one Elastic IP, and each private subnet has
one instance under its own Auto Scaling group. A zone failure leaves the other zone and the other
allow-listed address.

## Parameters

| Parameter | Required | Meaning |
|:---|:---|:---|
| `AmiId` | yes | Approved arm64 Amazon Linux 2023 image with the service baked in; see [Bake the AMI](#bake-the-ami). |
| `CertificateArn` | yes | Validated ACM certificate in `us-east-1` for the public egress host name. |
| `PublicUrl` | yes | Public origin of that host name, such as `https://egress.example.com`. The service reports it in its authentication challenge. |
| `AlarmTopicArn` | no | SNS topic for the denial alarm. Leave empty to create the alarm without an action. |
| `EnableCloudTrail` | no | `true` creates a single-region trail and its private bucket. Keep `false` when an organization trail covers this account. |
| `EnableGuardDuty` | no | `true` creates a detector. Keep `false` when an organization detector already exists; a second detector in the same account and region fails. |

The stack outputs `EgressAddressA` and `EgressAddressB` (the addresses to allow), the load balancer
DNS name, and the service log group name.

## Bake the AMI

The service is baked into the image, so an instance needs no artifact access at boot. The image has
the service, its systemd unit and the CloudWatch agent; the stack writes only the public origin and
the port at boot.

1. Build the bundle on a workstation:

   ```sh
   pnpm --filter @kilocode/github-egress build
   ```

   The output is `services/github-egress/dist/server.mjs`.

2. Start an Amazon Linux 2023 arm64 builder in a subnet with internet access. Install Node 24 for
   arm64 and the CloudWatch agent, then copy the bundle and the two files below to the builder.

   ```sh
   sudo dnf install -y amazon-cloudwatch-agent
   curl -fsSL https://nodejs.org/dist/v24.22.1/node-v24.22.1-linux-arm64.tar.xz \
     | tar -xJ -C /usr/local --strip-components=1
   useradd --system --user-group --no-create-home --shell /usr/sbin/nologin kilo-egress
   install -d -m 0755 /opt/github-egress
   install -m 0755 server.mjs /opt/github-egress/server.mjs
   ```

3. Write `/etc/systemd/system/github-egress.service`:

   ```ini
   [Unit]
   Description=Kilo GitHub egress
   Wants=network-online.target
   After=network-online.target
   ConditionPathExists=/etc/kilo/github-egress.env

   [Service]
   EnvironmentFile=/etc/kilo/github-egress.env
   ExecStart=/usr/local/bin/node /opt/github-egress/server.mjs
   Restart=always
   RestartSec=2
   User=kilo-egress
   Group=kilo-egress
   NoNewPrivileges=yes
   ProtectSystem=strict
   ProtectHome=yes
   PrivateTmp=yes
   LimitNOFILE=65536

   [Install]
   WantedBy=multi-user.target
   ```

4. Write the CloudWatch agent configuration to
   `/opt/aws/amazon-cloudwatch-agent/etc/egress.json`. It sends the unit's journal to the log group
   that the stack creates and that the denial metric filter reads:

   ```json
   {
     "agent": { "run_as_user": "root" },
     "logs": {
       "logs_collected": {
         "journald": {
           "collect_list": [
             {
               "units": ["github-egress.service"],
               "log_group_name": "/kilo/github-egress",
               "log_stream_name": "{instance_id}"
             }
           ]
         }
       },
       "force_flush_interval": 5
     }
   }
   ```

   ```sh
   systemctl enable github-egress.service amazon-cloudwatch-agent.service
   /opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl \
     -a fetch-config -m ec2 -s \
     -c file:/opt/aws/amazon-cloudwatch-agent/etc/egress.json
   cloud-init clean --logs
   systemctl poweroff
   ```

5. Create an AMI from the stopped builder, record its ID for `AmiId`, and terminate the builder.
   The image must not contain `/etc/kilo/github-egress.env`: the stack writes it for each instance.

## Apply

1. Create and DNS-validate an ACM certificate in `us-east-1` for the public host name, for example
   `egress.example.com`.
2. Apply:

   ```sh
   aws cloudformation deploy \
     --region us-east-1 \
     --stack-name github-egress \
     --template-file services/github-egress/deploy/aws/template.egress.json \
     --capabilities CAPABILITY_IAM \
     --parameter-overrides \
       AmiId=ami-0123456789abcdef0 \
       CertificateArn=arn:aws:acm:us-east-1:123456789012:certificate/00000000-0000-0000-0000-000000000000 \
       PublicUrl=https://egress.example.com
   ```

3. Read the outputs, then point the public host name at the load balancer:

   ```sh
   aws cloudformation describe-stacks --region us-east-1 --stack-name github-egress \
     --query 'Stacks[0].Outputs[].{Key:OutputKey,Value:OutputValue}' --output table
   ```

   Create a CNAME (or Route 53 alias) from the host name in `PublicUrl` to `LoadBalancerDnsName`.
4. Add `EgressAddressA` and `EgressAddressB` to the GitHub App's IP allow list. Each organization
   that uses the shared egress must enable "IP allow list configuration for installed GitHub Apps".
   The load balancer addresses are not fixed and are never declared. The stack retains both egress
   addresses, so a stack delete or a replacement does not release them; see
   [Retained addresses](#retained-addresses).

## Retained addresses

`EipA` and `EipB` have `DeletionPolicy: Retain` and `UpdateReplacePolicy: Retain`. A stack delete
or an address replacement does not release the two addresses that customers allow-list: both
allocations stay in the account, tagged `<stack name>-egress-a` and `<stack name>-egress-b`.

Find them after a stack delete:

```sh
aws ec2 describe-addresses --region us-east-1 \
  --filters 'Name=tag:Name,Values=github-egress-egress-a,github-egress-egress-b' \
  --query 'Addresses[].{Address:PublicIp,AllocationId:AllocationId,Tags:Tags}'
```

To use a retained address in a stack again, import the allocation into the `EipA` or `EipB`
resource with a CloudFormation import change set. The import needs the allocation in the same
account and Region, and it needs the `DeletionPolicy` that this template sets. The identifier
property for an address is listed in the template summary, and the value comes from
`describe-addresses`:

```sh
aws cloudformation get-template-summary \
  --template-body file://services/github-egress/deploy/aws/template.egress.json \
  --query "ResourceIdentifierSummaries[?ResourceType=='AWS::EC2::EIP']"
```

Then follow [Import existing resources into a CloudFormation stack][import] with this template.
Run drift detection after the import, and confirm that `EgressAddressA` and `EgressAddressB` still
match the allow-list entries.

A replacement allocates a new address and keeps the old allocation. The old address is no longer
attached to a NAT gateway, so update the allow list with the new `EgressAddressA` or
`EgressAddressB` output. An unassociated address is billed, so release a retained allocation that
you no longer need:

```sh
aws ec2 release-address --region us-east-1 --allocation-id eipalloc-0123456789abcdef0
```

[import]: https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/import-resources.html

## After the apply

- **Log shipping:** the stack creates the service log group and the denial metric filter and alarm.
  It does not ship the group to Axiom. To make the request and denial lines countable in Axiom,
  subscribe `/kilo/github-egress` to the Axiom CloudWatch Logs forwarder (Axiom's AWS integration)
  after the apply. The metric filter and alarm read the same group and work without that step.
- **Alarm action:** when `AlarmTopicArn` is empty, attach the topic that your operations team uses
  to the `DenialAlarm` action. The alarm records its state without an action.
- **Service changes:** an `AmiId` change rolls one instance at a time in each group. The stack
  writes only `GITHUB_EGRESS_PUBLIC_URL` and `GITHUB_EGRESS_PORT`; every other service setting is
  the image default, so a different limit needs a new AMI.
- **No shell:** the instance role grants only log writes, the security group accepts only the load
  balancer, and there is no key pair. Diagnose from the log group, the alarm and flow logs.
- **Stack deletion:** the service log group is deleted with the stack. Both Elastic IPs and the
  CloudTrail bucket are retained, so the allow-listed addresses and the audit records survive; see
  [Retained addresses](#retained-addresses), and empty and delete the bucket by hand when you no
  longer need it.
