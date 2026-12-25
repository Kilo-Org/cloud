import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { CLOUDFLARE_IPV4_RANGES } from '../../../../packages/web-shared/src/lib/cloudflare-ip.ts';
import {
  GITHUB_EGRESS_DENIED_EVENT,
  GITHUB_EGRESS_EVENT_PREFIX,
  GITHUB_EGRESS_REQUEST_EVENT,
} from '../../../../packages/github-egress-client/src/events.ts';

const template = JSON.parse(readFileSync(new URL('template.egress.json', import.meta.url), 'utf8'));
// journald-events.fixture.json holds hand-written synthetic records. They follow the documented
// CloudWatch agent journald envelope: the journal fields are a JSON body with string values, and
// the service line is the string in body.MESSAGE.
const journaldEvents = JSON.parse(
  readFileSync(new URL('journald-events.fixture.json', import.meta.url), 'utf8')
);
const resources = template.Resources;
const ofType = type => Object.entries(resources).filter(([, resource]) => resource.Type === type);
const ref = name => ({ Ref: name });
const getAtt = (name, attribute) => ({ 'Fn::GetAtt': [name, attribute] });

test('the service port parameter is bounded and referenced by every network and startup path', () => {
  const port = template.Parameters.ServicePort;
  assert.equal(port.Type, 'Number');
  assert.equal(port.Default, 8080);
  assert.equal(port.MinValue, 1);
  assert.equal(port.MaxValue, 65535);
});

test('the stack is fixed to us-east-1 and spreads two zones over public and private subnets', () => {
  assert.deepEqual(template.Rules.Region.Assertions[0].Assert, {
    'Fn::Equals': [ref('AWS::Region'), 'us-east-1'],
  });

  const vpc = resources.Vpc.Properties;
  assert.equal(vpc.CidrBlock, '10.60.0.0/16');
  // The VM resolves GitHub and the STS JWKS host through the VPC resolver; no public name.
  assert.equal(vpc.EnableDnsSupport, true);
  assert.equal(vpc.EnableDnsHostnames, false);

  const publicSubnets = [
    ['PublicSubnetA', '10.60.0.0/24', 'AvailabilityZoneA'],
    ['PublicSubnetB', '10.60.1.0/24', 'AvailabilityZoneB'],
  ];
  const privateSubnets = [
    ['PrivateSubnetA', '10.60.10.0/24', 'AvailabilityZoneA'],
    ['PrivateSubnetB', '10.60.11.0/24', 'AvailabilityZoneB'],
  ];
  for (const [name, cidr, availabilityZone] of [...publicSubnets, ...privateSubnets]) {
    const subnet = resources[name].Properties;
    assert.equal(subnet.VpcId.Ref, 'Vpc', name);
    assert.equal(subnet.CidrBlock, cidr, name);
    assert.deepEqual(subnet.AvailabilityZone, ref(availabilityZone), name);
    assert.equal(
      subnet.MapPublicIpOnLaunch,
      publicSubnets.some(([publicName]) => publicName === name),
      name
    );
  }
  // The zones are chosen parameters, not the default-subnet list that Fn::GetAZs returns.
  for (const [name, defaultValue] of [
    ['AvailabilityZoneA', 'us-east-1a'],
    ['AvailabilityZoneB', 'us-east-1b'],
  ]) {
    assert.equal(template.Parameters[name].Type, 'AWS::EC2::AvailabilityZone::Name', name);
    assert.equal(template.Parameters[name].Default, defaultValue, name);
  }
  assert.deepEqual(template.Rules.AvailabilityZones.Assertions[0].Assert, {
    'Fn::Not': [{ 'Fn::Equals': [ref('AvailabilityZoneA'), ref('AvailabilityZoneB')] }],
  });
  assert.doesNotMatch(JSON.stringify(template), /Fn::GetAZs/);
  assert.deepEqual(resources.GatewayAttachment.Properties, {
    VpcId: ref('Vpc'),
    InternetGatewayId: ref('InternetGateway'),
  });
});

test('each Availability Zone keeps its own NAT gateway and its own Elastic IP', () => {
  const eips = ofType('AWS::EC2::EIP');
  assert.deepEqual(
    eips.map(([name]) => name),
    ['EipA', 'EipB']
  );
  for (const [name, resource] of eips) {
    assert.equal(resource.Properties.Domain, 'vpc', name);
    // Customers allow-list these addresses: a delete or a replacement must not release them.
    assert.equal(resource.DeletionPolicy, 'Retain', name);
    assert.equal(resource.UpdateReplacePolicy, 'Retain', name);
  }

  const nats = ofType('AWS::EC2::NatGateway');
  assert.equal(nats.length, 2);
  assert.deepEqual(
    nats.map(([, { Properties }]) => Properties.AllocationId),
    [getAtt('EipA', 'AllocationId'), getAtt('EipB', 'AllocationId')]
  );
  assert.deepEqual(
    nats.map(([, { Properties }]) => Properties.SubnetId),
    [ref('PublicSubnetA'), ref('PublicSubnetB')]
  );
  // Two distinct addresses, one per zone: a zone failure leaves the other allow-listed address.
  assert.notDeepEqual(nats[0][1].Properties.AllocationId, nats[1][1].Properties.AllocationId);

  assert.deepEqual(resources.PublicRoute.Properties, {
    RouteTableId: ref('PublicRouteTable'),
    DestinationCidrBlock: '0.0.0.0/0',
    GatewayId: ref('InternetGateway'),
  });
  assert.equal(resources.PublicRoute.DependsOn, 'GatewayAttachment');
  assert.deepEqual(
    [resources.PublicSubnetARouteAssociation, resources.PublicSubnetBRouteAssociation].map(
      ({ Properties }) => Properties.SubnetId
    ),
    [ref('PublicSubnetA'), ref('PublicSubnetB')]
  );

  const privateRoutes = {
    PrivateRouteA: ['PrivateRouteTableA', 'NatGatewayA'],
    PrivateRouteB: ['PrivateRouteTableB', 'NatGatewayB'],
  };
  for (const [name, [table, nat]] of Object.entries(privateRoutes)) {
    assert.deepEqual(resources[name].Properties, {
      RouteTableId: ref(table),
      DestinationCidrBlock: '0.0.0.0/0',
      NatGatewayId: ref(nat),
    });
  }
  assert.deepEqual(
    [resources.PrivateSubnetARouteAssociation, resources.PrivateSubnetBRouteAssociation].map(
      ({ Properties }) => Properties.RouteTableId
    ),
    [ref('PrivateRouteTableA'), ref('PrivateRouteTableB')]
  );
});

test('the public addresses, NAT gateways and load balancer wait for the internet gateway', () => {
  // AWS requires the gateway attachment before an address is allocated in the VPC, and the
  // public NAT gateways and load balancer need the attachment to become reachable.
  for (const name of ['EipA', 'EipB', 'NatGatewayA', 'NatGatewayB', 'LoadBalancer']) {
    assert.equal(resources[name].DependsOn, 'GatewayAttachment', name);
  }
  assert.equal(resources.PublicRoute.DependsOn, 'GatewayAttachment');
});

test('one Auto Scaling group runs in each private subnet and both roll on an AMI update', () => {
  const groups = ofType('AWS::AutoScaling::AutoScalingGroup');
  assert.deepEqual(
    groups.map(([name]) => name),
    ['EgressGroupA', 'EgressGroupB']
  );
  const subnets = [];
  for (const [name, { Properties, CreationPolicy, UpdatePolicy }] of groups) {
    assert.equal(Properties.MinSize, '1', name);
    assert.equal(Properties.MaxSize, '2', name);
    assert.equal(Properties.DesiredCapacity, '1', name);
    assert.equal(Properties.HealthCheckType, 'ELB', name);
    assert.equal(Properties.HealthCheckGracePeriod, 60, name);
    assert.deepEqual(Properties.TargetGroupARNs, [ref('TargetGroup')], name);
    assert.deepEqual(Properties.LaunchTemplate, {
      LaunchTemplateId: ref('LaunchTemplate'),
      Version: getAtt('LaunchTemplate', 'LatestVersionNumber'),
    });
    assert.equal(Properties.VPCZoneIdentifier.length, 1, name);
    subnets.push(Properties.VPCZoneIdentifier[0]);
    assert.deepEqual(CreationPolicy, {
      ResourceSignal: {
        Count: 1,
        Timeout: 'PT5M',
      },
    });
    // Rolling updates wait for cfn-signal from the new instance before terminating the old one.
    assert.deepEqual(UpdatePolicy, {
      AutoScalingRollingUpdate: {
        MinInstancesInService: 1,
        MaxBatchSize: 1,
        PauseTime: 'PT5M',
        WaitOnResourceSignals: true,
      },
    });
  }
  // Fresh stacks must create each AZ's full outbound path (public IGW route + NAT subnet
  // association + private NAT route + private subnet association) before instances boot and call
  // cfn-signal, and EgressGroupB rolls only after EgressGroupA proves healthy.
  assert.deepEqual(resources.EgressGroupA.DependsOn, [
    'PublicRoute',
    'PublicSubnetARouteAssociation',
    'PrivateRouteA',
    'PrivateSubnetARouteAssociation',
  ]);
  assert.deepEqual(resources.EgressGroupB.DependsOn, [
    'EgressGroupA',
    'PublicRoute',
    'PublicSubnetBRouteAssociation',
    'PrivateRouteB',
    'PrivateSubnetBRouteAssociation',
  ]);
  assert.deepEqual(subnets, [ref('PrivateSubnetA'), ref('PrivateSubnetB')]);
  assert.deepEqual(
    subnets.map(subnet => resources[subnet.Ref].Properties.AvailabilityZone),
    [ref('AvailabilityZoneA'), ref('AvailabilityZoneB')]
  );
});

test('the launch template takes the approved AMI, has no public address and requires IMDSv2', () => {
  assert.equal(template.Parameters.AmiId.Type, 'AWS::EC2::Image::Id');
  const data = resources.LaunchTemplate.Properties.LaunchTemplateData;
  assert.deepEqual(data.ImageId, ref('AmiId'));
  assert.equal(data.InstanceType, 't4g.small');
  // No key pair and no SSH: the only way in is the load balancer.
  assert.equal(data.KeyName, undefined);
  assert.deepEqual(data.MetadataOptions, {
    HttpEndpoint: 'enabled',
    HttpTokens: 'required',
    HttpPutResponseHopLimit: 1,
  });
  assert.deepEqual(data.IamInstanceProfile, { Arn: getAtt('InstanceProfile', 'Arn') });
  assert.deepEqual(data.NetworkInterfaces, [
    {
      DeviceIndex: 0,
      AssociatePublicIpAddress: false,
      DeleteOnTermination: true,
      Groups: [ref('InstanceSecurityGroup')],
    },
  ]);
  // The Auto Scaling group supplies the private subnet, so the template names none.
  assert.equal(data.NetworkInterfaces[0].SubnetId, undefined);
  assert.deepEqual(data.BlockDeviceMappings, [
    {
      DeviceName: '/dev/xvda',
      Ebs: {
        Encrypted: true,
        DeleteOnTermination: true,
        VolumeType: 'gp3',
        VolumeSize: 20,
      },
    },
  ]);

  // The image already holds the service; the instance fetches nothing at boot.
  const userData = data.UserData['Fn::Base64']['Fn::Sub'];
  assert.match(userData, /^#!\/bin\/sh\n/);
  assert.match(userData, /GITHUB_EGRESS_PUBLIC_URL=\$\{PublicUrl\}/);
  assert.match(userData, /GITHUB_EGRESS_PORT=\$\{ServicePort\}/);
  assert.match(userData, /systemctl enable --now github-egress\.service/);
  assert.match(userData, /169\.254\.169\.254\/latest\/api\/token/);
  assert.match(userData, /placement\/availability-zone/);
  assert.match(userData, /127\.0\.0\.1:\$\{ServicePort\}\/healthz/);
  assert.match(
    userData,
    /\/opt\/aws\/bin\/cfn-signal -e "\$rc" --stack "\$\{AWS::StackName\}" --resource "\$resource" --region "\$\{AWS::Region\}"/
  );
  // Every Fn::Sub placeholder in UserData must be a known parameter or pseudo-parameter.
  const subPlaceholders = [...userData.matchAll(/\$\{([^}]+)\}/g)].map(match => match[1]);
  assert.deepEqual([...new Set(subPlaceholders)].sort(), [
    'AWS::Region',
    'AWS::StackName',
    'AvailabilityZoneA',
    'AvailabilityZoneB',
    'PublicUrl',
    'ServicePort',
  ]);
  assert.doesNotMatch(userData, /s3:\/\/|aws s3|ssm:/);
});

test('no SSH, and the load balancer is the only ingress source for the instances', () => {
  const inlineIngress = name => resources[name].Properties.SecurityGroupIngress ?? [];
  const inlineEgress = name => resources[name].Properties.SecurityGroupEgress ?? [];
  assert.deepEqual(ofType('AWS::EC2::KeyPair'), []);

  // The instance ingress is a standalone rule so the two groups cannot form a dependency cycle.
  // A standalone rule only adds permission; it does not replace the default egress rule.
  const standaloneIngress = ofType('AWS::EC2::SecurityGroupIngress');
  assert.equal(standaloneIngress.length, 1);
  assert.deepEqual(standaloneIngress[0][1].Properties, {
    Description: 'The load balancer is the only ingress source.',
    GroupId: ref('InstanceSecurityGroup'),
    IpProtocol: 'tcp',
    FromPort: ref('ServicePort'),
    ToPort: ref('ServicePort'),
    SourceSecurityGroupId: ref('AlbSecurityGroup'),
  });
  assert.deepEqual(ofType('AWS::EC2::SecurityGroupEgress'), []);

  const allIngress = [
    ...Object.entries(resources).flatMap(([name, resource]) =>
      resource.Type === 'AWS::EC2::SecurityGroup'
        ? inlineIngress(name).map(rule => ({ name, rule }))
        : []
    ),
    ...standaloneIngress.map(([, resource]) => ({ name: 'standalone', rule: resource.Properties })),
  ];
  assert.ok(allIngress.length > 0);
  for (const { name, rule } of allIngress) {
    assert.notEqual(rule.FromPort, 22, name);
    assert.notEqual(rule.ToPort, 22, name);
  }

  // Keep GroupDescription stable: changing it replaces AlbSecurityGroup in CloudFormation.
  assert.equal(
    resources.AlbSecurityGroup.Properties.GroupDescription,
    'Public HTTPS load balancer for the GitHub egress.'
  );
  assert.deepEqual(
    inlineIngress('AlbSecurityGroup'),
    CLOUDFLARE_IPV4_RANGES.map(cidr => ({
      Description: 'Cloudflare proxied HTTPS',
      IpProtocol: 'tcp',
      FromPort: 443,
      ToPort: 443,
      CidrIp: cidr,
    }))
  );
  for (const { name, rule } of allIngress) {
    assert.notEqual(rule.CidrIp, '0.0.0.0/0', name);
    assert.notEqual(rule.CidrIpv6, '::/0', name);
  }

  // The instance holds no inline ingress, so it does not reference the load balancer group.
  assert.equal(resources.InstanceSecurityGroup.Properties.SecurityGroupIngress, undefined);
  assert.doesNotMatch(JSON.stringify(resources.InstanceSecurityGroup), /AlbSecurityGroup/);

  // The service port is the only egress the load balancer may use. The rule is inline because
  // an empty egress list does not remove the default allow-all rule.
  assert.deepEqual(inlineEgress('AlbSecurityGroup'), [
    {
      Description: 'The service port on the private instances only.',
      IpProtocol: 'tcp',
      FromPort: ref('ServicePort'),
      ToPort: ref('ServicePort'),
      DestinationSecurityGroupId: ref('InstanceSecurityGroup'),
    },
  ]);

  const instanceEgress = inlineEgress('InstanceSecurityGroup');
  assert.deepEqual(
    instanceEgress.map(rule => [rule.IpProtocol, rule.FromPort, rule.ToPort, rule.CidrIp]),
    [
      ['tcp', 443, 443, '0.0.0.0/0'],
      ['udp', 53, 53, '10.60.0.2/32'],
      ['tcp', 53, 53, '10.60.0.2/32'],
    ]
  );
  // A non-empty inline list is the only form that removes the default allow-all egress rule.
  assert.ok(inlineEgress('AlbSecurityGroup').length > 0);
  assert.ok(instanceEgress.length > 0);
});

test('the internet-facing load balancer terminates TLS on 443 and probes the health path', () => {
  const alb = resources.LoadBalancer.Properties;
  assert.equal(alb.Type, 'application');
  assert.equal(alb.Scheme, 'internet-facing');
  assert.deepEqual(alb.Subnets, [ref('PublicSubnetA'), ref('PublicSubnetB')]);
  assert.deepEqual(alb.SecurityGroups, [ref('AlbSecurityGroup')]);

  const listeners = ofType('AWS::ElasticLoadBalancingV2::Listener');
  assert.equal(listeners.length, 1);
  const listener = listeners[0][1].Properties;
  assert.equal(listener.Protocol, 'HTTPS');
  assert.equal(listener.Port, 443);
  assert.deepEqual(listener.Certificates, [{ CertificateArn: ref('CertificateArn') }]);
  assert.match(listener.SslPolicy, /^ELBSecurityPolicy-TLS13-1-2-/);
  assert.deepEqual(listener.DefaultActions, [
    { Type: 'forward', TargetGroupArn: ref('TargetGroup') },
  ]);
  assert.match(template.Parameters.CertificateArn.AllowedPattern, /^arn:aws:acm:us-east-1:/);

  const target = resources.TargetGroup.Properties;
  assert.equal(target.TargetType, 'instance');
  assert.equal(target.Protocol, 'HTTP');
  assert.deepEqual(target.Port, ref('ServicePort'));
  assert.equal(target.VpcId.Ref, 'Vpc');
  assert.equal(target.HealthCheckPath, '/healthz');
  assert.equal(target.HealthCheckIntervalSeconds, 10);
  assert.equal(target.UnhealthyThresholdCount, 3);
  assert.deepEqual(target.Matcher, { HttpCode: '200' });
});

test('the instance role writes only the egress log group and has no S3 access', () => {
  const role = resources.InstanceRole.Properties;
  assert.deepEqual(role.AssumeRolePolicyDocument.Statement, [
    { Effect: 'Allow', Principal: { Service: 'ec2.amazonaws.com' }, Action: 'sts:AssumeRole' },
  ]);
  assert.equal(role.ManagedPolicyArns, undefined);
  assert.equal(role.Policies.length, 1);

  const statements = role.Policies.flatMap(policy => policy.PolicyDocument.Statement);
  assert.equal(statements.length, 1);
  const [statement] = statements;
  assert.deepEqual(statement.Action, ['logs:CreateLogStream', 'logs:PutLogEvents']);
  // The log group Arn attribute ends with :* for its streams; a second suffix matches nothing.
  assert.deepEqual(statement.Resource, getAtt('EgressLogGroup', 'Arn'));
  assert.doesNotMatch(JSON.stringify(statement.Resource), /:\*/);
  // Group-level actions belong to the flow-log role; the service writes streams only.
  assert.doesNotMatch(JSON.stringify(statement), /CreateLogGroup|DescribeLogGroups/);
  for (const action of [statement.Action].flat()) {
    assert.match(action, /^logs:/);
    assert.doesNotMatch(action, /^s3:/);
  }
  // The service log group is created here, so the agent needs no CreateLogGroup.
  assert.deepEqual(resources.EgressLogGroup.Properties.LogGroupName, ref('EgressLogGroupName'));
  assert.equal(template.Parameters.EgressLogGroupName.Default, '/kilo/github-egress');
  assert.equal(resources.EgressLogGroup.Properties.RetentionInDays, 30);
});

test('the denial filter selects a collector denial and not a normal request', () => {
  const filter = resources.DenialMetricFilter.Properties;
  assert.deepEqual(filter.LogGroupName, ref('EgressLogGroup'));

  // The fixture entries are synthetic records that follow the documented CloudWatch agent
  // journald envelope: the journal fields are a JSON body with string values, and the service
  // line is the string in body.MESSAGE.
  const collected = name => {
    const record = journaldEvents[name];
    assert.equal(typeof record?.body?.MESSAGE, 'string', name);
    return record;
  };
  const serviceLine = record => JSON.parse(record.body.MESSAGE);
  assert.equal(serviceLine(collected('denied')).event, GITHUB_EGRESS_DENIED_EVENT);
  assert.equal(serviceLine(collected('request')).event, GITHUB_EGRESS_REQUEST_EVENT);
  assert.equal(template.Metadata.KiloEventPrefix, GITHUB_EGRESS_EVENT_PREFIX);
  assert.equal(template.Parameters.DenialEventName.Default, GITHUB_EGRESS_DENIED_EVENT);
  assert.deepEqual(template.Parameters.DenialEventName.AllowedValues, [GITHUB_EGRESS_DENIED_EVENT]);
  assert.ok(template.Parameters.DenialEventName.Default.startsWith(GITHUB_EGRESS_EVENT_PREFIX));

  // The template uses a JSON field equality with an asterisk wildcard on each side. The helper
  // below is a local simulation of that JSON filter, not the CloudWatch evaluator.
  assert.deepEqual(filter.FilterPattern, {
    'Fn::Sub': '{ $.body.MESSAGE = "*${DenialEventName}*" }',
  });
  const resolvedFilter = filter.FilterPattern['Fn::Sub'].replace(
    '${DenialEventName}',
    template.Parameters.DenialEventName.Default
  );
  const matches = (pattern, record) => {
    const parsed = /^\{ \$\.([\w.]+) = "(.*)" \}$/.exec(pattern);
    assert.ok(parsed, `the test supports the documented JSON filter shape: ${pattern}`);
    const [, field, glob] = parsed;
    const value = field.split('.').reduce((node, key) => node?.[key], record);
    if (typeof value !== 'string') return false;
    const expression = glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${expression}$`).test(value);
  };
  // A denied request increments the metric; a normal request does not.
  assert.equal(matches(resolvedFilter, collected('denied')), true);
  assert.equal(matches(resolvedFilter, collected('request')), false);
  // The raw stdout line has no collector envelope, so the filter does not select it.
  assert.equal(matches(resolvedFilter, serviceLine(collected('denied'))), false);

  assert.deepEqual(filter.MetricTransformations, [
    {
      MetricNamespace: ref('DenialMetricNamespace'),
      MetricName: ref('DenialMetricName'),
      MetricValue: '1',
      DefaultValue: 0,
    },
  ]);
  assert.equal(template.Parameters.DenialMetricNamespace.Default, 'Kilo/GitHubEgress');
  assert.equal(template.Parameters.DenialMetricName.Default, 'DeniedRequests');

  const alarm = resources.DenialAlarm.Properties;
  assert.deepEqual(alarm.Namespace, ref('DenialMetricNamespace'));
  assert.deepEqual(alarm.MetricName, ref('DenialMetricName'));
  assert.equal(alarm.Statistic, 'Sum');
  assert.equal(alarm.ComparisonOperator, 'GreaterThanOrEqualToThreshold');
  assert.equal(alarm.Threshold, 1);
  assert.equal(alarm.Period, 300);
  assert.equal(alarm.TreatMissingData, 'notBreaching');
  // A notification target is optional; without one the alarm still records the state.
  assert.deepEqual(alarm.AlarmActions['Fn::If'], [
    'HasAlarmTopic',
    [ref('AlarmTopicArn')],
    { Ref: 'AWS::NoValue' },
  ]);
  assert.equal(template.Parameters.AlarmTopicArn.Default, '');
});

test('VPC flow logs publish to their own log group', () => {
  const flow = resources.VpcFlowLog.Properties;
  assert.deepEqual(flow.ResourceId, ref('Vpc'));
  assert.equal(flow.ResourceType, 'VPC');
  assert.equal(flow.TrafficType, 'ALL');
  assert.equal(flow.LogDestinationType, 'cloud-watch-logs');
  // The destination is the log group, not its :* stream ARN.
  assert.deepEqual(flow.LogGroupName, ref('FlowLogGroup'));
  assert.equal(flow.LogDestination, undefined);
  assert.deepEqual(flow.DeliverLogsPermissionArn, getAtt('FlowLogRole', 'Arn'));
  assert.deepEqual(resources.FlowLogGroup.Properties.LogGroupName, ref('FlowLogGroupName'));
  assert.equal(template.Parameters.FlowLogGroupName.Default, '/kilo/github-egress-flow-logs');
  assert.equal(resources.FlowLogGroup.Properties.RetentionInDays, 14);
  assert.deepEqual(resources.FlowLogRole.Properties.AssumeRolePolicyDocument.Statement, [
    {
      Effect: 'Allow',
      Principal: { Service: 'vpc-flow-logs.amazonaws.com' },
      Action: 'sts:AssumeRole',
    },
  ]);

  // Writes are scoped to the streams; the group-level actions need the bare group ARN, and
  // DescribeLogGroups has no resource-level scope.
  const policy = resources.FlowLogRole.Properties.Policies[0].PolicyDocument.Statement;
  assert.deepEqual(policy, [
    {
      Effect: 'Allow',
      Action: ['logs:CreateLogGroup', 'logs:DescribeLogStreams'],
      Resource: {
        'Fn::Sub':
          'arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}:log-group:${FlowLogGroup}',
      },
    },
    {
      Effect: 'Allow',
      Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
      Resource: getAtt('FlowLogGroup', 'Arn'),
    },
    {
      Effect: 'Allow',
      Action: ['logs:DescribeLogGroups'],
      Resource: '*',
    },
  ]);
  assert.doesNotMatch(JSON.stringify(policy[0].Resource), /:\*/);
  assert.doesNotMatch(JSON.stringify(policy[1].Resource), /:\*/);
  assert.equal(policy[2].Resource, '*');
});

test('CloudTrail and GuardDuty stay off unless the account does not already cover them', () => {
  for (const [name, condition, resourcesOfCondition] of [
    ['EnableCloudTrail', 'CreateTrail', ['TrailBucket', 'TrailBucketPolicy', 'Trail']],
    ['EnableGuardDuty', 'CreateDetector', ['GuardDutyDetector']],
  ]) {
    assert.equal(template.Parameters[name].Default, 'false');
    assert.deepEqual(template.Parameters[name].AllowedValues, ['true', 'false']);
    assert.deepEqual(template.Conditions[condition], {
      'Fn::Equals': [ref(name), 'true'],
    });
    for (const resource of resourcesOfCondition) {
      assert.equal(resources[resource].Condition, condition, resource);
    }
  }

  const bucket = resources.TrailBucket.Properties;
  assert.deepEqual(bucket.PublicAccessBlockConfiguration, {
    BlockPublicAcls: true,
    BlockPublicPolicy: true,
    IgnorePublicAcls: true,
    RestrictPublicBuckets: true,
  });
  assert.equal(resources.TrailBucket.DeletionPolicy, 'Retain');

  const trail = resources.Trail.Properties;
  assert.equal(trail.IsLogging, true);
  assert.equal(trail.EnableLogFileValidation, true);
  assert.equal(trail.IsMultiRegionTrail, false);
  assert.deepEqual(trail.S3BucketName, ref('TrailBucket'));
});

test('the outputs expose the two fixed egress addresses and the load balancer name', () => {
  assert.deepEqual(template.Outputs.EgressAddressA.Value, ref('EipA'));
  assert.deepEqual(template.Outputs.EgressAddressB.Value, ref('EipB'));
  assert.deepEqual(template.Outputs.LoadBalancerDnsName.Value, getAtt('LoadBalancer', 'DNSName'));
});
