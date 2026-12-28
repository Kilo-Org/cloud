import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const bootstrap = JSON.parse(
  readFileSync(new URL('template.ci-bootstrap.json', import.meta.url), 'utf8')
);
const egressTemplate = JSON.parse(
  readFileSync(new URL('template.egress.json', import.meta.url), 'utf8')
);
const stackPolicy = JSON.parse(readFileSync(new URL('stack-policy.json', import.meta.url), 'utf8'));
const resources = bootstrap.Resources;

test('CI bootstrap stack is pinned to us-east-1 and isolates the AMI builder outside the egress VPC', () => {
  assert.deepEqual(bootstrap.Rules.Region.Assertions[0].Assert, {
    'Fn::Equals': [{ Ref: 'AWS::Region' }, 'us-east-1'],
  });
  // Production github-egress uses 10.60.0.0/16; the builder must never share its VPC or NAT EIPs.
  assert.equal(resources.BakeVpc.Properties.CidrBlock, '10.61.0.0/24');
  assert.equal(resources.BakePublicSubnet.Properties.MapPublicIpOnLaunch, true);
  assert.equal(resources.BakeSecurityGroup.Properties.SecurityGroupIngress, undefined);
  assert.deepEqual(
    resources.BakeSecurityGroup.Properties.SecurityGroupEgress.map(rule => [
      rule.IpProtocol,
      rule.FromPort,
      rule.ToPort,
      rule.CidrIp,
    ]),
    [
      ['tcp', 443, 443, '0.0.0.0/0'],
      ['udp', 53, 53, '10.61.0.2/32'],
      ['tcp', 53, 53, '10.61.0.2/32'],
    ]
  );
});

test('staging bucket is private, encrypted, TLS-only, and auto-expires staged bundles in 1 day', () => {
  const bucket = resources.StagingBucket.Properties;
  assert.deepEqual(bucket.PublicAccessBlockConfiguration, {
    BlockPublicAcls: true,
    BlockPublicPolicy: true,
    IgnorePublicAcls: true,
    RestrictPublicBuckets: true,
  });
  assert.equal(
    bucket.BucketEncryption.ServerSideEncryptionConfiguration[0].ServerSideEncryptionByDefault
      .SSEAlgorithm,
    'AES256'
  );
  assert.equal(bucket.LifecycleConfiguration.Rules[0].ExpirationInDays, 1);

  const policyStatements = resources.StagingBucketPolicy.Properties.PolicyDocument.Statement;
  assert.equal(policyStatements.length, 1);
  assert.equal(policyStatements[0].Effect, 'Deny');
  assert.equal(policyStatements[0].Condition.Bool['aws:SecureTransport'], 'false');
});

test('CI log group parameters default to the egress stack values and scope IAM via Fn::Sub', () => {
  for (const [name, resource] of [
    ['EgressLogGroupName', 'EgressLogGroup'],
    ['FlowLogGroupName', 'FlowLogGroup'],
  ]) {
    assert.equal(bootstrap.Parameters[name].Type, 'String', name);
    assert.equal(
      bootstrap.Parameters[name].Default,
      egressTemplate.Resources[resource].Properties.LogGroupName,
      name
    );
  }
  const statements = resources.CiDeployRole.Properties.Policies[0].PolicyDocument.Statement;
  const bySid = Object.fromEntries(statements.map(statement => [statement.Sid, statement]));
  assert.deepEqual(bySid.ReadEgressLogs.Resource, {
    'Fn::Sub':
      'arn:${AWS::Partition}:logs:us-east-1:${AWS::AccountId}:log-group:${EgressLogGroupName}:*',
  });
  assert.deepEqual(bySid.ReadEgressLogGroupTags.Resource, [
    {
      'Fn::Sub':
        'arn:${AWS::Partition}:logs:us-east-1:${AWS::AccountId}:log-group:${EgressLogGroupName}',
    },
    {
      'Fn::Sub':
        'arn:${AWS::Partition}:logs:us-east-1:${AWS::AccountId}:log-group:${FlowLogGroupName}',
    },
  ]);
});

test('builder instance role only reads from the staging prefix', () => {
  const statements = resources.BuilderInstanceRole.Properties.Policies[0].PolicyDocument.Statement;
  assert.deepEqual(statements, [
    {
      Effect: 'Allow',
      Action: 's3:GetObject',
      Resource: { 'Fn::Sub': '${StagingBucket.Arn}/github-egress/*' },
    },
  ]);
});

test('CI bootstrap policies share one base AMI parameter, staging prefix, and builder Purpose tag', () => {
  const ciStatements = Object.fromEntries(
    resources.CiDeployRole.Properties.Policies[0].PolicyDocument.Statement.map(statement => [
      statement.Sid,
      statement,
    ])
  );

  const baseAmiResource = ciStatements.ReadBaseAmiParameter.Resource['Fn::Sub'];
  const baseAmiMatch =
    /^arn:\$\{AWS::Partition\}:ssm:us-east-1::parameter(\/[A-Za-z0-9._/-]+)$/.exec(baseAmiResource);
  assert.ok(baseAmiMatch, `malformed ReadBaseAmiParameter resource: ${baseAmiResource}`);
  assert.match(baseAmiMatch[1], /^\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/);

  const stagingPrefixPattern = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
  const stagingPrefixFromResource = (resource, label) => {
    const match = /^\$\{StagingBucket\.Arn\}\/(.+)\/\*$/.exec(resource['Fn::Sub']);
    assert.ok(match, `${label} must target the staging bucket prefix: ${resource['Fn::Sub']}`);
    assert.match(match[1], stagingPrefixPattern, label);
    return match[1];
  };
  const builderPolicy = resources.BuilderInstanceRole.Properties.Policies.find(
    policy => policy.PolicyName === 'ReadStagedArtifact'
  );
  assert.ok(builderPolicy, 'BuilderInstanceRole must define ReadStagedArtifact');
  assert.equal(builderPolicy.PolicyDocument.Statement.length, 1);
  const builderStagingPrefix = stagingPrefixFromResource(
    builderPolicy.PolicyDocument.Statement[0].Resource,
    'BuilderInstanceRole ReadStagedArtifact'
  );
  const stageArtifactsPrefix = stagingPrefixFromResource(
    ciStatements.StageArtifacts.Resource,
    'CiDeployRole StageArtifacts'
  );
  assert.equal(stageArtifactsPrefix, builderStagingPrefix);
  assert.equal(
    ciStatements.ListStagedArtifacts.Condition.StringLike['s3:prefix'],
    `${builderStagingPrefix}/*`
  );

  const builderPurpose =
    ciStatements.LaunchBuilderInstanceAndVolume.Condition.StringEquals['aws:RequestTag/Purpose'];
  assert.match(builderPurpose, /^[A-Za-z0-9._-]+$/);
  assert.equal(
    ciStatements.ManageTaggedBuilders.Condition.StringEquals['ec2:ResourceTag/Purpose'],
    builderPurpose
  );
  for (const resource of [
    'BakeVpc',
    'BakePublicSubnet',
    'BakeSecurityGroup',
    'BuilderInstanceRole',
  ]) {
    const purposeTag = resources[resource].Properties.Tags.find(tag => tag.Key === 'Purpose');
    assert.equal(purposeTag?.Value, builderPurpose, `${resource} Purpose tag`);
  }
});

test('CI deploy role trust policy pins immutable Kilo-Org/cloud sub, environment, ref, and job_workflow_ref', () => {
  assert.equal(
    resources.GitHubOidcProvider.Properties.Url,
    'https://token.actions.githubusercontent.com'
  );
  assert.deepEqual(resources.GitHubOidcProvider.Properties.ClientIdList, ['sts.amazonaws.com']);

  const trust = resources.CiDeployRole.Properties.AssumeRolePolicyDocument.Statement;
  assert.equal(trust.length, 1);
  assert.equal(trust[0].Action, 'sts:AssumeRoleWithWebIdentity');
  assert.deepEqual(trust[0].Condition, {
    StringEquals: {
      'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
      'token.actions.githubusercontent.com:sub': {
        'Fn::Sub':
          'repo:${GitHubOrg}@${GitHubOwnerId}/${GitHubRepo}@${GitHubRepoId}:environment:${GitHubEnvironment}',
      },
      'token.actions.githubusercontent.com:repository_owner_id': { Ref: 'GitHubOwnerId' },
      'token.actions.githubusercontent.com:repository_id': { Ref: 'GitHubRepoId' },
      'token.actions.githubusercontent.com:ref': 'refs/heads/main',
      'token.actions.githubusercontent.com:environment': { Ref: 'GitHubEnvironment' },
      'token.actions.githubusercontent.com:job_workflow_ref': {
        'Fn::Sub':
          '${GitHubOrg}/${GitHubRepo}/.github/workflows/deploy-github-egress.yml@refs/heads/main',
      },
    },
  });
  assert.equal(bootstrap.Parameters.GitHubOwnerId.Default, '201822503');
  assert.equal(bootstrap.Parameters.GitHubRepoId.Default, '1145038391');
  assert.equal(bootstrap.Parameters.GitHubEnvironment.Default, 'production-github-egress');
});

test('CI deploy role restricts writes to tagged builders, change sets, and explicitly denies destructive actions', () => {
  const statements = resources.CiDeployRole.Properties.Policies[0].PolicyDocument.Statement;
  const bySid = Object.fromEntries(statements.map(statement => [statement.Sid, statement]));

  // Builder launch must be pinned to the isolated bake subnet + SG and tagged.
  assert.deepEqual(bySid.LaunchBuilderInstanceAndVolume.Condition, {
    StringEquals: { 'aws:RequestTag/Purpose': 'github-egress-builder' },
  });

  // Auto Scaling UpdateAutoScalingGroup validates the caller via an internal ec2:RunInstances
  // dry-run against the production launch template, private subnets, and instance security group.
  assert.deepEqual(bySid.AllowEgressLaunchTemplateResource.Resource, {
    'Fn::Sub':
      'arn:${AWS::Partition}:ec2:us-east-1:${AWS::AccountId}:launch-template/${EgressLaunchTemplateId}',
  });
  assert.deepEqual(bySid.ValidateEgressAutoScalingLaunch.Condition, {
    ArnEquals: {
      'ec2:LaunchTemplate': {
        'Fn::Sub':
          'arn:${AWS::Partition}:ec2:us-east-1:${AWS::AccountId}:launch-template/${EgressLaunchTemplateId}',
      },
    },
  });
  assert.deepEqual(bySid.ValidateEgressAutoScalingLaunch.Resource, [
    {
      'Fn::Sub':
        'arn:${AWS::Partition}:ec2:us-east-1:${AWS::AccountId}:subnet/${EgressPrivateSubnetAId}',
    },
    {
      'Fn::Sub':
        'arn:${AWS::Partition}:ec2:us-east-1:${AWS::AccountId}:subnet/${EgressPrivateSubnetBId}',
    },
    {
      'Fn::Sub':
        'arn:${AWS::Partition}:ec2:us-east-1:${AWS::AccountId}:security-group/${EgressInstanceSecurityGroupId}',
    },
    { 'Fn::Sub': 'arn:${AWS::Partition}:ec2:us-east-1:${AWS::AccountId}:instance/*' },
    { 'Fn::Sub': 'arn:${AWS::Partition}:ec2:us-east-1:${AWS::AccountId}:volume/*' },
  ]);
  assert.deepEqual(bySid.ManageTaggedBuilders.Condition, {
    StringEquals: { 'ec2:ResourceTag/Purpose': 'github-egress-builder' },
  });
  assert.ok(bySid.ManageTaggedBuilders.Action.includes('ec2:GetConsoleOutput'));
  assert.ok(!bySid.ReadOnlyInspect.Action.includes('ec2:GetConsoleOutput'));
  assert.deepEqual(bySid.UpdateEgressAutoScalingGroups.Action, [
    'autoscaling:UpdateAutoScalingGroup',
    'autoscaling:SetDesiredCapacity',
    'autoscaling:TerminateInstanceInAutoScalingGroup',
    'autoscaling:SuspendProcesses',
    'autoscaling:ResumeProcesses',
  ]);
  const imagePurpose = egressTemplate.Metadata.KiloImagePurpose;
  assert.equal(imagePurpose, 'github-egress');
  assert.deepEqual(bySid.PruneOldEgressAmis.Condition, {
    StringEquals: { 'ec2:ResourceTag/Purpose': imagePurpose },
  });

  // EC2 image and snapshot ARNs omit the account segment (arn:aws:ec2:region::snapshot/*).
  for (const sid of ['TagOnCreation', 'CreateImageOutputs', 'PruneOldEgressAmis']) {
    const serialized = JSON.stringify(bySid[sid].Resource);
    assert.match(serialized, /ec2:us-east-1::snapshot\/\*/);
    assert.doesNotMatch(serialized, /ec2:us-east-1:\$\{AWS::AccountId\}:snapshot\/\*/);
  }

  // PassRole is pinned to the builder role and the production egress instance role only.
  assert.deepEqual(bySid.PassScopedInstanceRoles.Resource, [
    { 'Fn::GetAtt': ['BuilderInstanceRole', 'Arn'] },
    { Ref: 'EgressInstanceRoleArn' },
  ]);

  // Explicit Deny protects EIPs, NAT gateways, VPC, security groups, IAM, and stack deletion/policy.
  const deny = bySid.DenyDestructiveNetworkStackAndIamChanges;
  assert.equal(deny.Effect, 'Deny');
  for (const action of [
    'cloudformation:DeleteStack',
    'cloudformation:SetStackPolicy',
    'ec2:ReleaseAddress',
    'ec2:DisassociateAddress',
    'ec2:DeleteNatGateway',
    'ec2:DeleteVpc',
    'ec2:AuthorizeSecurityGroupIngress',
    'ec2:RevokeSecurityGroupIngress',
    'iam:Create*',
    'iam:Delete*',
  ]) {
    assert.ok(deny.Action.includes(action), `missing explicit Deny for ${action}`);
  }
});

test('checked-in stack policy only allows in-place Modify on LaunchTemplate and the two ASGs', () => {
  assert.deepEqual(stackPolicy, {
    Statement: [
      {
        Effect: 'Allow',
        Action: 'Update:Modify',
        Principal: '*',
        Resource: [
          'LogicalResourceId/LaunchTemplate',
          'LogicalResourceId/EgressGroupA',
          'LogicalResourceId/EgressGroupB',
        ],
      },
      {
        Effect: 'Deny',
        Action: ['Update:Replace', 'Update:Delete'],
        Principal: '*',
        Resource: '*',
      },
    ],
  });
});
