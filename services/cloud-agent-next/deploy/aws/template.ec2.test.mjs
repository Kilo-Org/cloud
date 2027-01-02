import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  AWS_EC2_INSTANCE_TYPE,
  AWS_EC2_INSTANCE_TYPES,
} from '../../../../packages/app-shared/src/aws-ec2-instance-types.ts';
import { AWS_EC2_OPTIONAL_IMAGE_ID_PATTERN } from '../../../../packages/worker-utils/src/aws-patterns.ts';
import {
  AWS_STACK_PROXY_VM_ADDRESS,
  AWS_STACK_PROXY_VM_PORT,
} from '../../../../packages/worker-utils/src/aws-stack-proxy-constants.mjs';
import { proxyReleaseParameterPath } from '../../../sandbox-egress/src/proxy-release.ts';
import { PROTECTED_STACK_RESOURCE_IDS, renderStackPolicy } from './stack-policy.ec2.mjs';

const template = JSON.parse(readFileSync(new URL('template.ec2.json', import.meta.url), 'utf8'));
const publicResolvers = JSON.parse(
  readFileSync(new URL('../../../sandbox-egress/public-resolvers.json', import.meta.url), 'utf8')
);
const resources = template.Resources;
const statements = role =>
  Object.fromEntries(
    resources[role].Properties.Policies.flatMap(policy =>
      policy.PolicyDocument.Statement.map(statement => [statement.Sid, statement])
    )
  );
const controller = statements('ControllerRole');
const proxy = statements('ProxyRole');
const actions = role => Object.values(role).flatMap(statement => [statement.Action].flat());
const ofType = type => Object.values(resources).filter(({ Type }) => Type === type);
const PROXY_ADDRESS = AWS_STACK_PROXY_VM_ADDRESS;

test('the stack policy protects only existing template resources', () => {
  const policy = JSON.parse(
    readFileSync(new URL('stack-policy.ec2.json', import.meta.url), 'utf8')
  );
  assert.deepEqual(policy, renderStackPolicy());
  const deny = policy.Statement.find(statement => statement.Effect === 'Deny');
  assert.ok(Array.isArray(deny.Resource));
  const protectedIds = deny.Resource.map(resource => {
    assert.match(resource, /^LogicalResourceId\/[A-Za-z0-9]+$/);
    return resource.slice('LogicalResourceId/'.length);
  });
  assert.deepEqual(protectedIds, PROTECTED_STACK_RESOURCE_IDS);
  assert.equal(new Set(protectedIds).size, protectedIds.length, 'duplicate protected resource');
  for (const id of protectedIds) {
    assert.ok(Object.hasOwn(resources, id), `${id} is not a resource in template.ec2.json`);
  }
});

test('sandboxes have no route, AWS DNS or AWS identity, only the stack proxy', () => {
  assert.equal(template.Metadata.KiloProvider, 'aws-ec2');
  assert.equal(template.Outputs.Provider.Value, 'aws-ec2');
  for (const [name, { Type }] of Object.entries(resources)) {
    assert.doesNotMatch(Type, /^AWS::(?:ECS|Lambda)::/, name);
    assert.notEqual(Type, 'AWS::EC2::NatGateway', name);
    assert.notEqual(Type, 'AWS::EC2::VPCEndpoint', name);
  }
  assert.equal(resources.Vpc.Properties.EnableDnsSupport, false);
  assert.equal(resources.Vpc.Properties.EnableDnsHostnames, false);
  assert.deepEqual(resources.DhcpOptions.Properties.DomainNameServers, [PROXY_ADDRESS]);
  // The only route leaves the public subnet; the sandbox subnet keeps the implicit local route.
  assert.deepEqual(
    ofType('AWS::EC2::Route').map(({ Properties }) => Properties.RouteTableId),
    [{ Ref: 'PublicRoutes' }]
  );
  assert.deepEqual(resources.PrivateRoutesAssociation.Properties, {
    SubnetId: { Ref: 'PrivateSubnet' },
    RouteTableId: { Ref: 'PrivateRoutes' },
  });

  const sandbox = resources.HostLaunchTemplate.Properties.LaunchTemplateData;
  assert.deepEqual(sandbox.ImageId, template.Outputs.HostAmiId.Value);
  assert.equal(sandbox.InstanceType, AWS_EC2_INSTANCE_TYPE);
  assert.equal(sandbox.IamInstanceProfile, undefined);
  assert.equal(sandbox.UserData, undefined);
  assert.equal(sandbox.MetadataOptions.HttpEndpoint, 'disabled');
  assert.deepEqual(sandbox.NetworkInterfaces, [
    {
      DeviceIndex: 0,
      AssociatePublicIpAddress: false,
      DeleteOnTermination: true,
      SubnetId: { Ref: 'PrivateSubnet' },
      Groups: [{ Ref: 'HostSecurityGroup' }],
    },
  ]);
  assert.deepEqual(sandbox.BlockDeviceMappings, [
    {
      DeviceName: '/dev/xvda',
      Ebs: {
        Encrypted: true,
        DeleteOnTermination: true,
        VolumeType: 'gp3',
        VolumeSize: 32,
        // A new disk loads its image blocks at this rate, not lazily on first read.
        VolumeInitializationRate: 300,
      },
    },
  ]);

  const sandboxGroup = resources.HostSecurityGroup.Properties;
  assert.equal(sandboxGroup.SecurityGroupIngress, undefined);
  assert.ok(sandboxGroup.SecurityGroupEgress.length > 0);
  for (const rule of sandboxGroup.SecurityGroupEgress) {
    assert.deepEqual(rule.DestinationSecurityGroupId, { Ref: 'ProxySecurityGroup' });
    assert.equal(rule.CidrIp, undefined);
  }
  assert.deepEqual(
    sandboxGroup.SecurityGroupEgress.map(({ IpProtocol, FromPort, ToPort }) => [
      IpProtocol,
      FromPort,
      ToPort,
    ]),
    [
      ['udp', 53, 53],
      ['tcp', 53, 53],
      ['tcp', 80, 80],
      ['tcp', 443, 443],
      ['tcp', AWS_STACK_PROXY_VM_PORT, AWS_STACK_PROXY_VM_PORT],
    ]
  );
  const proxyIngress = ofType('AWS::EC2::SecurityGroupIngress');
  assert.deepEqual(
    proxyIngress.map(({ Properties }) => `${Properties.IpProtocol}/${Properties.FromPort}`).sort(),
    [`tcp/${AWS_STACK_PROXY_VM_PORT}`, 'tcp/443', 'tcp/53', 'tcp/80', 'udp/53']
  );
  for (const { Properties } of proxyIngress) {
    assert.deepEqual(Properties.GroupId, { Ref: 'ProxySecurityGroup' });
    assert.deepEqual(Properties.SourceSecurityGroupId, { Ref: 'HostSecurityGroup' });
  }
});

test('proxy DNS egress and image resolver script match the canonical public resolvers', () => {
  assert.ok(publicResolvers.length > 0);
  const proxyEgress = resources.ProxySecurityGroup.Properties.SecurityGroupEgress;
  const dnsRules = proxyEgress
    .filter(rule => rule.FromPort === 53 || rule.ToPort === 53)
    .map(rule => `${rule.IpProtocol}/${rule.FromPort}-${rule.ToPort}@${rule.CidrIp}`)
    .sort();
  const expectedRules = publicResolvers
    .flatMap(address => [`udp/53-53@${address}/32`, `tcp/53-53@${address}/32`])
    .sort();
  assert.deepEqual(dnsRules, expectedRules);

  const pinResolver = readFileSync(new URL('ec2-image/pin-resolver', import.meta.url), 'utf8');
  const nameservers = [...pinResolver.matchAll(/nameserver ([0-9.]+)/g)].map(match => match[1]);
  assert.deepEqual(nameservers, publicResolvers);
});

test('the stack permits only the approved sandbox size tiers', () => {
  assert.deepEqual(controller.CreateSandboxInstance.Condition.StringEquals['ec2:InstanceType'], [
    ...AWS_EC2_INSTANCE_TYPES,
  ]);
  // The launch path refuses a size tier when this output is absent from an older stack.
  assert.equal(template.Outputs.SandboxTierSupport.Value, '1');
});

test('the stack proxy claims 10.84.0.10 and the retained Elastic IP via Option B boot fencing', () => {
  assert.equal(template.Metadata.KiloTemplateVersion, 2);
  assert.equal(template.Outputs.TemplateVersion.Value, '2');
  assert.equal(resources.ProxyInterface, undefined);
  assert.equal(resources.EgressAssociation, undefined);
  assert.equal(template.Outputs.ProxyAddress.Value, PROXY_ADDRESS);
  assert.deepEqual(resources.ProxyAddressReservation.Properties, {
    SubnetId: { Ref: 'PublicSubnet' },
    Cidr: `${PROXY_ADDRESS}/32`,
    ReservationType: 'explicit',
    Description: 'Reserved private IPv4 address claimed by the active Kilo stack proxy.',
  });
  assert.equal(resources.EgressAddress.Condition, 'CreateEgressAddress');
  assert.equal(resources.EgressAddress.DeletionPolicy, 'RetainExceptOnCreate');
  assert.equal(resources.EgressAddress.UpdateReplacePolicy, 'Retain');
  assert.equal(template.Parameters.EgressAllocationId.Default, '');
  assert.equal(template.Parameters.HostAmiId.Default, '');
  assert.equal(template.Parameters.ProxyAmiId.Default, '');
  assert.equal(template.Parameters.ProxyRelease.Default, 'baked');
  assert.equal(template.Parameters.ProxyInstanceType.Default, 't3.small');

  const instance = resources.ProxyInstance.Properties;
  assert.deepEqual(resources.ProxyInstance.CreationPolicy, {
    ResourceSignal: { Count: 1, Timeout: 'PT10M' },
  });
  assert.deepEqual(instance.ImageId, template.Outputs.ProxyAmiId.Value);
  assert.deepEqual(instance.InstanceType, { Ref: 'ProxyInstanceType' });
  assert.deepEqual(instance.NetworkInterfaces, [
    {
      DeviceIndex: '0',
      SubnetId: { Ref: 'PublicSubnet' },
      GroupSet: [{ Ref: 'ProxySecurityGroup' }],
      AssociatePublicIpAddress: true,
      DeleteOnTermination: true,
    },
  ]);
  // ProxyInstance must never carry KiloInstallation so ControllerRole cannot stop/terminate it.
  assert.ok(!instance.Tags.some(tag => tag.Key === 'KiloInstallation'));
  assert.ok(!resources.HostLaunchTemplate.DependsOn.includes('ProxyInstance'));
  assert.equal(resources.ProxyRecoveryAlarm.Type, 'AWS::CloudWatch::Alarm');
  assert.equal(resources.ProxyRecoveryAlarm.Properties.MetricName, 'StatusCheckFailed_System');

  const metadata = resources.ProxyLaunchTemplate.Properties.LaunchTemplateData.MetadataOptions;
  assert.equal(metadata.HttpTokens, 'required');
  assert.equal(metadata.HttpPutResponseHopLimit, 1);
  // The image has cloud-init off. kilo-role writes this env file to /etc/kilo/proxy.env, and
  // kilo-role.test.mjs runs it on this user data.
  const [userDataTemplate, userDataVars] = instance.UserData['Fn::Base64']['Fn::Sub'];
  assert.equal(
    userDataTemplate,
    [
      '#kilo-proxy-env v2',
      'KILO_ORIGIN=${KiloOrigin}',
      'KILO_INSTALLATION_ID=${InstallationId}',
      `KILO_PROXY_ADDRESS=${PROXY_ADDRESS}`,
      'KILO_LAUNCH_BUCKET=${Artifacts}',
      'KILO_KMS_KEY_ARN=${StackKey.Arn}',
      'KILO_EGRESS_ALLOCATION_ID=${ResolvedEgressAllocationId}',
      'KILO_PROXY_RELEASE_PARAM=${ProxyReleaseParameter}',
      'KILO_STACK_NAME=${AWS::StackName}',
      'KILO_PROXY_RESOURCE_ID=ProxyInstance',
      'KILO_PUBLIC_SUBNET_ID=${PublicSubnet}',
      '',
    ].join('\n')
  );
  assert.deepEqual(
    userDataVars.ResolvedEgressAllocationId,
    template.Outputs.EgressAllocationId.Value
  );
  assert.equal(
    resources.ProxyReleaseParameter.Properties.Name['Fn::Sub'],
    proxyReleaseParameterPath('${InstallationId}')
  );
});

test('the proxy role reads launch documents, secrets, release param, and claims only its stack IP and EIP', () => {
  const role = resources.ProxyRole.Properties;
  // Keep in sync with awsStackProxyRoleName in packages/worker-utils/src/aws-stack-proxy.ts.
  assert.deepEqual(role.RoleName, { 'Fn::Sub': 'kilo-proxy-${InstallationId}' });
  assert.deepEqual(role.AssumeRolePolicyDocument.Statement, [
    { Effect: 'Allow', Principal: { Service: 'ec2.amazonaws.com' }, Action: 'sts:AssumeRole' },
  ]);
  assert.equal(role.ManagedPolicyArns, undefined);
  assert.deepEqual(actions(proxy).sort(), [
    'cloudformation:SignalResource',
    'ec2:AssignPrivateIpAddresses',
    'ec2:AssociateAddress',
    'ec2:AssociateAddress',
    'ec2:DescribeAddresses',
    'ec2:DescribeNetworkInterfaces',
    'ec2:UnassignPrivateIpAddresses',
    'kms:Decrypt',
    'kms:Encrypt',
    's3:GetObject',
    's3:PutObject',
    'ssm:GetParameter',
    'ssm:GetParameter',
    'ssm:GetParameter',
    'ssm:PutParameter',
  ]);
  assert.deepEqual(proxy.ReadLaunchDocuments.Resource, {
    'Fn::Sub': '${Artifacts.Arn}/kilo/launch/*',
  });
  assert.deepEqual(proxy.RecordCleanStops.Resource, {
    'Fn::Sub': '${Artifacts.Arn}/kilo/stopped/*',
  });
  assert.match(
    proxy.KeepProxyAuthority.Resource['Fn::Sub'],
    /:parameter\/kilo\/\$\{InstallationId\}\/proxy-ca$/
  );
  assert.equal(
    proxy.ReadProxyRelease.Resource['Fn::Sub'],
    'arn:${AWS::Partition}:ssm:${AWS::Region}:${AWS::AccountId}:parameter${ProxyReleaseParameter}'
  );
  assert.match(
    proxy.ReadSandboxSecrets.Resource['Fn::Sub'],
    /:parameter\/kilo\/\$\{InstallationId\}\/secrets\/\*$/
  );
  assert.deepEqual(proxy.ClaimProxyAddress.Condition.StringEquals, {
    'ec2:Subnet': {
      'Fn::Sub':
        'arn:${AWS::Partition}:ec2:${AWS::Region}:${AWS::AccountId}:subnet/${PublicSubnet}',
    },
  });
  assert.deepEqual(proxy.AssociateStackEgressIpInterface.Condition.StringEquals, {
    'ec2:Subnet': {
      'Fn::Sub':
        'arn:${AWS::Partition}:ec2:${AWS::Region}:${AWS::AccountId}:subnet/${PublicSubnet}',
    },
  });
  assert.deepEqual(proxy.SignalProxyReady.Resource, { Ref: 'AWS::StackId' });
  assert.deepEqual(proxy.UseStackKeyThroughSsm.Condition, {
    StringEquals: { 'kms:ViaService': { 'Fn::Sub': 'ssm.${AWS::Region}.amazonaws.com' } },
  });
  assert.deepEqual(resources.Artifacts.Properties.PublicAccessBlockConfiguration, {
    BlockPublicAcls: true,
    BlockPublicPolicy: true,
    IgnorePublicAcls: true,
    RestrictPublicBuckets: true,
  });
});

test('the controller writes secrets and images but never reads secrets or passes a role', () => {
  const granted = actions(controller);
  for (const action of ['iam:PassRole', 'ssm:GetParameter', 'kms:Decrypt', 'ec2:CreateSnapshot'])
    assert.ok(!granted.includes(action), action);
  assert.deepEqual(controller.WriteSandboxSecrets.Action, [
    'ssm:PutParameter',
    'ssm:DeleteParameter',
  ]);
  assert.match(
    controller.WriteSandboxSecrets.Resource['Fn::Sub'],
    /:parameter\/kilo\/\$\{InstallationId\}\/secrets\/\*$/
  );
  // Values over 4 KB use the advanced tier, which encrypts with a data key.
  assert.deepEqual(controller.EncryptSandboxSecrets.Action, ['kms:Encrypt', 'kms:GenerateDataKey']);
  assert.deepEqual(controller.EncryptSandboxSecrets.Condition, {
    StringEquals: { 'kms:ViaService': { 'Fn::Sub': 'ssm.${AWS::Region}.amazonaws.com' } },
  });
  for (const sid of [
    'ManageOwnedInstances',
    'DeleteOwnedDetachedVolumes',
    'CaptureOwnedInstances',
    'DeregisterOwnedImages',
    'DeleteOwnedSnapshots',
  ]) {
    assert.deepEqual(
      controller[sid].Condition.StringEquals,
      { 'aws:ResourceTag/KiloInstallation': { Ref: 'InstallationId' } },
      sid
    );
  }
  for (const sid of ['UseOwnEnvironmentImages', 'UseOwnEnvironmentSnapshots']) {
    assert.deepEqual(
      controller[sid].Condition,
      {
        ArnEquals: { 'ec2:LaunchTemplate': controller.UseOwnLaunchTemplate.Resource },
        StringEquals: { 'aws:ResourceTag/KiloInstallation': { Ref: 'InstallationId' } },
        Null: { 'aws:ResourceTag/KiloSnapshotCapture': 'false' },
      },
      sid
    );
  }
  assert.deepEqual(controller.CreateTaggedImages.Condition, {
    StringEquals: { 'aws:RequestTag/KiloInstallation': { Ref: 'InstallationId' } },
    Null: {
      'aws:RequestTag/KiloSandboxGeneration': 'false',
      'aws:RequestTag/KiloSnapshotCapture': 'false',
    },
  });
  assert.deepEqual(controller.CreateSandboxVolumes.Condition.Bool, { 'ec2:Encrypted': 'true' });
});

test('the EC2 controller role name follows the installation, so Kilo knows its ARN before launch', () => {
  // Keep in sync with awsEc2ControllerRoleArn in src/byoc/aws-ec2-setup.ts.
  assert.deepEqual(resources.ControllerRole.Properties.RoleName, {
    'Fn::Sub': 'kilo-controller-${InstallationId}',
  });
  assert.match(template.Parameters.InstallationId.AllowedPattern, /^\[a-f0-9\]\{8\}-/);
});

test('a new customer account creates the controller role without a per-account policy edit', () => {
  assert.deepEqual(resources.ControllerRole.Properties.AssumeRolePolicyDocument, {
    Version: '2012-10-17',
    Statement: [
      {
        Effect: 'Allow',
        Principal: { AWS: { Ref: 'KiloRoleArn' } },
        Action: 'sts:AssumeRole',
        Condition: { StringEquals: { 'sts:ExternalId': { Ref: 'ExternalId' } } },
      },
    ],
  });
  assert.equal(template.Parameters.KiloRoleArn.AllowedValues, undefined);
});

test('both stack IAM roles attach an optional permissions boundary when supplied', () => {
  assert.equal(template.Parameters.PermissionsBoundaryArn.Default, '');
  assert.deepEqual(template.Conditions.HasPermissionsBoundary, {
    'Fn::Not': [{ 'Fn::Equals': [{ Ref: 'PermissionsBoundaryArn' }, ''] }],
  });
  const expectedBoundary = {
    'Fn::If': [
      'HasPermissionsBoundary',
      { Ref: 'PermissionsBoundaryArn' },
      { Ref: 'AWS::NoValue' },
    ],
  };
  assert.deepEqual(resources.ProxyRole.Properties.PermissionsBoundary, expectedBoundary);
  assert.deepEqual(resources.ControllerRole.Properties.PermissionsBoundary, expectedBoundary);
});

test('the AMI override parameters use the shared optional image ID pattern', () => {
  for (const name of ['HostAmiId', 'ProxyAmiId']) {
    const parameter = template.Parameters[name];
    assert.equal(parameter.AllowedPattern, AWS_EC2_OPTIONAL_IMAGE_ID_PATTERN);
    // CloudFormation requires AllowedPattern to match the entire parameter value.
    const accepts = value => new RegExp(`^(?:${parameter.AllowedPattern})$`).test(value);
    assert.ok(accepts(''), 'empty override');
    assert.ok(accepts('ami-0123abcd'), '8 hex characters');
    assert.ok(accepts('ami-0123456789abcdef0'), '17 hex characters');
    for (const length of [9, 12, 16]) {
      assert.ok(!accepts(`ami-${'a'.repeat(length)}`), `${length} hex characters`);
    }
  }
});

test('the permissions boundary parameter accepts managed and customer-managed policy ARNs or empty', () => {
  // CloudFormation requires AllowedPattern to match the entire parameter value.
  const accepts = value =>
    new RegExp(`^(?:${template.Parameters.PermissionsBoundaryArn.AllowedPattern})$`).test(value);
  for (const value of [
    '',
    'arn:aws:iam::aws:policy/PermissionsBoundary',
    'arn:aws:iam::aws:policy/aws-service-role/KiloBoundary',
    'arn:aws:iam::123456789012:policy/kilo-workload-boundary',
    'arn:aws:iam::123456789012:policy/team/kilo-boundary',
  ]) {
    assert.ok(accepts(value), value);
  }
  assert.ok(
    !accepts('arn:aws:iam::123456789012:role/kilo-controller'),
    'a role ARN is not a policy ARN'
  );
});
