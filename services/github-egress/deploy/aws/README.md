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
| `AvailabilityZoneA` | no | First Availability Zone, default `us-east-1a`. It must support the load balancer and the instance type. |
| `AvailabilityZoneB` | no | Second Availability Zone, default `us-east-1b`. It must differ from `AvailabilityZoneA` and support the load balancer and the instance type. |
| `AlarmTopicArn` | no | SNS topic for the denial alarm. Leave empty to create the alarm without an action. |
| `EnableCloudTrail` | no | `true` creates a single-region trail and its private bucket. Keep `false` when an organization trail covers this account. |
| `EnableGuardDuty` | no | `true` creates a detector. Keep `false` when an organization detector already exists; a second detector in the same account and region fails. |

The stack outputs `EgressAddressA` and `EgressAddressB` (the addresses to allow), the load balancer
DNS name, and the service log group name.

Both Availability Zones must support the Application Load Balancer and the instance type; the stack
rejects two identical zones.

## Bake the AMI

The service is baked into the image, so an instance needs no artifact access at boot. The image has
the service, its systemd unit and the CloudWatch agent; the stack writes only the public origin and
the port at boot.

1. Build the bundle on a workstation:

   ```sh
   pnpm --filter @kilocode/github-egress build
   ```

   The output is `services/github-egress/dist/server.mjs`.

2. Start an Amazon Linux 2023 arm64 builder in an isolated build subnet (outside the production
   `github-egress` VPC so build traffic never egresses through the allow-listed NAT Elastic IPs).
   Install Node 24 for arm64 (verifying its SHA-256 checksum), the CloudWatch agent, and
   `aws-cfn-bootstrap` (for `/opt/aws/bin/cfn-signal`), then install the bundle and the two files
   below. The automated script `bake-ami.sh` runs these steps through cloud-init without SSH.

   ```sh
   sudo dnf install -y amazon-cloudwatch-agent aws-cfn-bootstrap
   curl -fsSL https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-arm64.tar.xz \
     -o /tmp/node.tar.xz \
     && echo "1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31  /tmp/node.tar.xz" \
       | sha256sum -c - \
     && tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 \
     && rm -f /tmp/node.tar.xz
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

   The agent publishes each journal entry as a JSON event with the journal fields under `body`;
   the service line is the string in `body.MESSAGE`. The stack's denial metric filter reads
   `body.MESSAGE`, so keep this collector configuration when you update the image.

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
       PublicUrl=https://egress.example.com \
       AvailabilityZoneA=us-east-1a \
       AvailabilityZoneB=us-east-1b
   ```

3. Read the outputs, then point the public host name at the load balancer:

   ```sh
   aws cloudformation describe-stacks --region us-east-1 --stack-name github-egress \
     --query 'Stacks[0].Outputs[].{Key:OutputKey,Value:OutputValue}' --output table
   ```

   Create a Cloudflare-proxied (`orange-cloud`) CNAME from the host name in `PublicUrl` to
   `LoadBalancerDnsName`. `AlbSecurityGroup` restricts HTTPS port 443 to Cloudflare's IPv4 ranges,
   so direct (unproxied) CNAMEs or Route 53 aliases will not reach the load balancer or `/healthz`.
4. Add `EgressAddressA` and `EgressAddressB` to the IP allow list of both GitHub Apps,
   `kiloconnect` and `kiloconnect-lite`. Each organization that uses the shared egress must enable
   "IP allow list configuration for installed GitHub Apps". The customer steps, including the
   enrollment request and the AWS compute address, and the v1 limits are in
   [GitHub IP allow lists with Kilo fixed egress](../../../../docs/github-ip-allow-list.md).
   The load balancer addresses are not fixed and are never declared. The stack retains both egress
   addresses, so a stack delete or a replacement does not release them; see
   [Retained addresses](#retained-addresses).

## Verify the denial filter after the first apply

The stack creates the denial metric filter from a pattern that must match the CloudWatch agent's
journald envelope. The repository test only simulates that JSON filter, so check the real
evaluator once the stack runs and the public host name points at the load balancer:

1. Record a start time, then send one refused request:

   ```sh
   START=$(( $(date +%s) - 60 ))000
   ```

   Send one request to a destination outside the allow list, for example
   `POST https://egress.example.com/example-caller/not-allowed.example/`. The service refuses it
   before authentication and writes two lines with the same request ID: `github_egress_request`
   and `github_egress_denied`.

   The response carries the request ID in `kilo-egress-request-id`; the service logs it as
   `egress_request_id`. Note that value, or send your own UUID in that header. The service writes
   the lines to the stack's `/kilo/github-egress` log group; the agent flushes the journal every
   5 seconds.
2. Read the events since the start time:

   ```sh
   aws logs filter-log-events --region us-east-1 --log-group-name /kilo/github-egress \
     --start-time "$START" --query 'events[].message' --output json
   ```

   Select the two messages that carry the one request ID, and tell them apart by their event
   names: `github_egress_request` and `github_egress_denied`.
3. Run the CloudWatch evaluator with the pattern from `DenialMetricFilter` in
   `template.egress.json`:

   ```sh
   aws logs test-metric-filter --region us-east-1 \
     --filter-pattern '{ $.body.MESSAGE = "*github_egress_denied*" }' \
     --log-event-messages '<request message>' '<denied message>'
   ```

   Only the `github_egress_denied` message must match; the `github_egress_request` message must
   not. If either message is missing, the check has not passed: wait for the journal flush and
   read again, or investigate the log shipping. If the denial does not match, correct
   `DenialMetricFilter` in `template.egress.json` and deploy the stack again before you rely on
   the denial alarm.

## Retained addresses

`EipA` and `EipB` have `DeletionPolicy: Retain` and `UpdateReplacePolicy: Retain`. A stack delete
or an address replacement does not release the two addresses that customers allow-list: both
allocations stay in the account.

Record `EgressAddressA` and `EgressAddressB` when you first apply. A replacement creates a new
allocation with the same `Name` tag as the retained one, so match an address by its public IP
before you reuse it:

```sh
aws ec2 describe-addresses --region us-east-1 \
  --filters 'Name=tag:Name,Values=github-egress-egress-a,github-egress-egress-b' \
  --query 'Addresses[].{Address:PublicIp,AllocationId:AllocationId,Tags:Tags}'
```

CloudFormation cannot import an address and create the rest of the stack in one operation. To
create the stack again with the retained addresses, import them into an address-only stack, then
update that stack to the full template.

1. Write `eip-only.json`. It holds only the two address resources. The logical IDs, the `Name`
   tags and the stack name must match the full template:

   ```json
   {
     "AWSTemplateFormatVersion": "2010-09-09",
     "Resources": {
       "EipA": {
         "Type": "AWS::EC2::EIP",
         "DeletionPolicy": "Retain",
         "UpdateReplacePolicy": "Retain",
         "Properties": {
           "Domain": "vpc",
           "Tags": [{ "Key": "Name", "Value": { "Fn::Sub": "${AWS::StackName}-egress-a" } }]
         }
       },
       "EipB": {
         "Type": "AWS::EC2::EIP",
         "DeletionPolicy": "Retain",
         "UpdateReplacePolicy": "Retain",
         "Properties": {
           "Domain": "vpc",
           "Tags": [{ "Key": "Name", "Value": { "Fn::Sub": "${AWS::StackName}-egress-b" } }]
         }
       }
     }
   }
   ```

2. Write `resources-to-import.json` with the public address and allocation ID of each retained
   allocation from `describe-addresses`:

   ```json
   [
     {
       "ResourceType": "AWS::EC2::EIP",
       "LogicalResourceId": "EipA",
       "ResourceIdentifier": {
         "PublicIp": "203.0.113.10",
         "AllocationId": "eipalloc-0123456789abcdef0"
       }
     },
     {
       "ResourceType": "AWS::EC2::EIP",
       "LogicalResourceId": "EipB",
       "ResourceIdentifier": {
         "PublicIp": "203.0.113.11",
         "AllocationId": "eipalloc-0123456789abcdef1"
       }
     }
   ]
   ```

3. Create the address-only stack and import the allocations:

   ```sh
   aws cloudformation create-change-set \
     --region us-east-1 \
     --stack-name github-egress \
     --change-set-name import-addresses \
     --change-set-type IMPORT \
     --template-body file://eip-only.json \
     --resources-to-import file://resources-to-import.json
   aws cloudformation wait change-set-create-complete \
     --region us-east-1 --stack-name github-egress --change-set-name import-addresses
   aws cloudformation describe-change-set --region us-east-1 --stack-name github-egress \
     --change-set-name import-addresses
   aws cloudformation execute-change-set --region us-east-1 --stack-name github-egress \
     --change-set-name import-addresses
   aws cloudformation wait stack-import-complete --region us-east-1 --stack-name github-egress
   ```

4. Update the stack to the full template. `deploy` creates a change set and waits for the update;
   the two imported allocations stay in place, so the NAT gateways use the retained addresses:

   ```sh
   aws cloudformation deploy \
     --region us-east-1 \
     --stack-name github-egress \
     --template-file services/github-egress/deploy/aws/template.egress.json \
     --capabilities CAPABILITY_IAM \
     --parameter-overrides \
       AmiId=ami-0123456789abcdef0 \
       CertificateArn=arn:aws:acm:us-east-1:123456789012:certificate/00000000-0000-0000-0000-000000000000 \
       PublicUrl=https://egress.example.com \
       AvailabilityZoneA=us-east-1a \
       AvailabilityZoneB=us-east-1b
   ```

5. Run drift detection and confirm that `EgressAddressA` and `EgressAddressB` still match the
   recorded allow-list entries.

A replacement allocates a new address and keeps the old allocation. The old address is no longer
attached to a NAT gateway, so update the allow list with the new `EgressAddressA` or
`EgressAddressB` output. An unassociated address is billed, so release a retained allocation that
you no longer need:

```sh
aws ec2 release-address --region us-east-1 --allocation-id eipalloc-0123456789abcdef0
```

## After the apply

- **Log shipping:** the stack creates the service log group and the denial metric filter and alarm.
  It does not ship the group to Axiom. To make the request and denial lines countable in Axiom,
  subscribe `/kilo/github-egress` to the Axiom CloudWatch Logs forwarder (Axiom's AWS integration)
  after the apply. The metric filter and alarm read the same group and work without that step.
- **Alarm action:** when `AlarmTopicArn` is empty, attach the topic that your operations team uses
  to the `DenialAlarm` action. The alarm records its state without an action.
- **Automated CI deployment:** `.github/workflows/deploy-github-egress.yml` builds
  `dist/server.mjs` in an unprivileged job, runs local behavioral issuer tests, then assumes the
  GitHub OIDC `CiDeployRole` provisioned by `template.ci-bootstrap.json` to run `bake-ami.sh` and
  `deploy.sh`. `stack-policy.json` protects all resources in `github-egress` except in-place
  modifications to `LaunchTemplate`, `EgressGroupA`, and `EgressGroupB`.
- **Protected listener/ALB changes (manual admin apply):** Changes to `HttpsListener` (such as
  upgrading `SslPolicy` to `ELBSecurityPolicy-TLS13-1-3-CNSA2-INTEROP1-FIPS-PQ-2026-07`) are
  intentionally blocked by both `stack-policy.json` and `deploy.sh`, and `CiDeployRole` holds only
  read-only `elasticloadbalancing:Describe*` permissions. `template.egress.json` on `main` must
  always match the live `HttpsListener.SslPolicy` (currently `ELBSecurityPolicy-TLS13-1-2-2021-06`)
  so automated CI deploys see zero diff. To upgrade `SslPolicy`, first apply a local candidate
  template (`template.egress.candidate.json`) with the new `SslPolicy` using an AWS admin role on
  account `098250135336`, verify live readback, and only then merge that same `SslPolicy` update to
  `template.egress.json` (and remove the `PQC-018` waiver in `scripts/pqc-crypto-guard.mjs`):

  ```sh
  aws cloudformation update-stack \
    --region us-east-1 \
    --stack-name github-egress \
    --template-body file://template.egress.candidate.json \
    --no-use-previous-template \
    --capabilities CAPABILITY_IAM \
    --parameters \
      ParameterKey=AmiId,UsePreviousValue=true \
      ParameterKey=CertificateArn,UsePreviousValue=true \
      ParameterKey=PublicUrl,UsePreviousValue=true \
      ParameterKey=AvailabilityZoneA,UsePreviousValue=true \
      ParameterKey=AvailabilityZoneB,UsePreviousValue=true \
      ParameterKey=AlarmTopicArn,UsePreviousValue=true \
      ParameterKey=EnableCloudTrail,UsePreviousValue=true \
      ParameterKey=EnableGuardDuty,UsePreviousValue=true \
    --stack-policy-during-update-body '{"Statement":[{"Effect":"Allow","Action":"Update:Modify","Principal":"*","Resource":"LogicalResourceId/HttpsListener"},{"Effect":"Deny","Action":["Update:Replace","Update:Delete"],"Principal":"*","Resource":"*"}]}'
  ```
- **Load balancer ingress:** `AlbSecurityGroup` restricts port 443 to the 15 published Cloudflare
  IPv4 ranges (`https://www.cloudflare.com/ips-v4/`). Any Cloudflare customer can still reach the
  load balancer through those ranges; the STS bearer token is the caller security boundary, and the
  security group only reduces direct internet noise. Keep `GroupDescription` unchanged so
  CloudFormation never replaces `AlbSecurityGroup`.
- **Service changes:** an `AmiId` change rolls `EgressGroupA` first and waits for a credential-free
  `/opt/aws/bin/cfn-signal` after local `/healthz` passes before rolling `EgressGroupB`. The stack
  writes only `GITHUB_EGRESS_PUBLIC_URL` and `GITHUB_EGRESS_PORT`; every other service setting is
  the image default, so a different limit needs a new AMI.
- **No shell:** the instance role grants only log writes, the security group accepts only the load
  balancer, and there is no key pair. Diagnose from the log group, the alarm and flow logs.
- **Stack deletion:** the service log group is deleted with the stack. Both Elastic IPs and the
  CloudTrail bucket are retained, so the allow-listed addresses and the audit records survive; see
  [Retained addresses](#retained-addresses), and empty and delete the bucket by hand when you no
  longer need it.
