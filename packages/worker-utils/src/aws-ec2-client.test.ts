import { describe, expect, it } from 'vitest';
import { AwsRequestError } from './aws-client';
import { assertAwsEc2Instance, assertAwsEc2Ownership, createAwsEc2Client } from './aws-ec2-client';
import {
  AWS_EC2_TAGS,
  awsEc2ByocConfigurationSchema,
  type AwsEc2ByocConfiguration,
} from './aws-ec2';

const config = awsEc2ByocConfigurationSchema.parse({
  region: 'us-east-1',
  roleArn: 'arn:aws:iam::123456789012:role/customer',
  externalId: '00000000000000000000000000000001',
  stackId: 'arn:aws:cloudformation:us-east-1:123456789012:stack/customer/12345678-abcd',
  bucket: 'sandbox-bucket',
  templateVersion: 1,
  subnetId: 'subnet-0123456789abcdef0',
  securityGroupId: 'sg-0123456789abcdef0',
  imageId: 'ami-0123456789abcdef0',
  launchTemplateId: 'lt-0123456789abcdef0',
  launchTemplateVersion: 4,
  installation: '52ba9247-26af-434a-8dd7-ae70cc4cac47',
});
const instanceId = 'i-0123456789abcdef0';
const volumeId = 'vol-0123456789abcdef0';
const snapshotId = 'snap-0123456789abcdef0';
const imageId = 'ami-0fedcba9876543210';
const generation = '1f9c29e6-4414-45b7-ae8f-2955a3557567';
const captureId = '76801a51-bcf3-43e7-95c6-2a96132bdad0';

const malformedRoleArns = [
  'arn:aws:iam::123456789012:user/customer',
  'arn:aws:iam::123456789012:role/',
  'arn:aws:iam::12345678901:role/customer',
  '',
];

function configWithRoleArn(roleArn: string): AwsEc2ByocConfiguration {
  // Bypass schema parsing to simulate a stored configuration with a malformed ARN.
  return { ...config, roleArn } as AwsEc2ByocConfiguration;
}

async function expectAwsRequestError(action: () => Promise<unknown>, status: number, code: string) {
  try {
    await action();
  } catch (error) {
    expect(error).toBeInstanceOf(AwsRequestError);
    expect(error).toMatchObject({ status, code });
    return;
  }
  throw new Error(`Expected AwsRequestError(${status}, ${code})`);
}

function tags(values: Record<string, string>) {
  return `<tagSet>${Object.entries(values)
    .map(([name, value]) => `<item><key>${name}</key><value>${value}</value></item>`)
    .join('')}</tagSet>`;
}

const ownership = {
  [AWS_EC2_TAGS.installation]: config.installation,
  [AWS_EC2_TAGS.generation]: generation,
};

const vm = `<item><instanceId>${instanceId}</instanceId><imageId>${config.imageId}</imageId>
<instanceState><name>running</name></instanceState><instanceType>m7i.large</instanceType>
<subnetId>${config.subnetId}</subnetId><groupSet><item><groupId>${config.securityGroupId}</groupId></item></groupSet>
<networkInterfaceSet><item><networkInterfaceId>eni-0123456789abcdef0</networkInterfaceId></item></networkInterfaceSet>
<privateIpAddress>10.84.1.20</privateIpAddress><rootDeviceName>/dev/xvda</rootDeviceName>
<metadataOptions><httpEndpoint>disabled</httpEndpoint><httpTokens>required</httpTokens><httpPutResponseHopLimit>1</httpPutResponseHopLimit><instanceMetadataTags>disabled</instanceMetadataTags></metadataOptions>
<blockDeviceMapping><item><deviceName>/dev/xvda</deviceName><ebs><volumeId>${volumeId}</volumeId><deleteOnTermination>true</deleteOnTermination></ebs></item></blockDeviceMapping>
${tags(ownership)}</item>`;
const reservation = (rows: string) =>
  `<ownerId>123456789012</ownerId><instancesSet>${rows}</instancesSet>`;
const observedImage = `<imageId>${imageId}</imageId><imageOwnerId>123456789012</imageOwnerId>
<imageState>available</imageState><rootDeviceName>/dev/xvda</rootDeviceName>
<blockDeviceMapping><item><deviceName>/dev/xvda</deviceName><ebs><snapshotId>${snapshotId}</snapshotId><encrypted>true</encrypted></ebs></item></blockDeviceMapping>
${tags({ ...ownership, [AWS_EC2_TAGS.capture]: captureId })}`;

function fixture(response: (action: string) => string) {
  const requests: URLSearchParams[] = [];
  const client = createAwsEc2Client({
    region: config.region,
    credentials: { accessKeyId: 'ASIATEST000000000000', secretAccessKey: 'synthetic-secret' },
    fetch: async request => {
      expect(request.url).toBe('https://ec2.us-east-1.amazonaws.com/');
      const body = new URLSearchParams(await request.text());
      requests.push(body);
      expect(body.get('Version')).toBe('2016-11-15');
      const action = body.get('Action') ?? '';
      return new Response(
        `<${action}Response xmlns="http://ec2.amazonaws.com/doc/2016-11-15/">${response(action)}</${action}Response>`
      );
    },
  });
  return { client, requests };
}

describe('EC2 sandbox query client', () => {
  it('pins the launch template and generation, and starts an environment image when given one', async () => {
    const restored = vm.replace(config.imageId, imageId);
    const { client, requests } = fixture(() => reservation(restored));
    const observed = await client.runInstance(config, generation, imageId);
    expect(observed).toMatchObject({ id: instanceId, imageId, privateIp: '10.84.1.20' });
    expect(observed.volumes).toEqual([
      { device: '/dev/xvda', id: volumeId, deleteOnTermination: true },
    ]);
    expect(Object.fromEntries(requests[0])).toMatchObject({
      Action: 'RunInstances',
      ClientToken: generation,
      MinCount: '1',
      MaxCount: '1',
      ImageId: imageId,
      'LaunchTemplate.Version': '4',
      'LaunchTemplate.LaunchTemplateId': config.launchTemplateId,
      'TagSpecification.1.ResourceType': 'instance',
      'TagSpecification.2.ResourceType': 'volume',
      'TagSpecification.2.Tag.2.Value': generation,
    });
    // The legacy request omits the launch template default, so a retried launch
    // of an old request keeps the same ClientToken parameters.
    expect(requests[0].has('InstanceType')).toBe(false);
    expect(requests[0].has('UserData')).toBe(false);
    expect([...requests[0].keys()].some(key => key.startsWith('BlockDeviceMapping'))).toBe(false);
  });

  it('overrides the launch template instance type and requires the VM to match it', async () => {
    const larger = vm.replace(
      '<instanceType>m7i.large</instanceType>',
      '<instanceType>c7i.xlarge</instanceType>'
    );
    const { client, requests } = fixture(() => reservation(larger));
    const observed = await client.runInstance(config, generation, undefined, 'c7i.xlarge');
    expect(observed.type).toBe('c7i.xlarge');
    expect(requests[0].get('InstanceType')).toBe('c7i.xlarge');
  });

  it('keeps the legacy request shape when the size is the template default', async () => {
    const { client, requests } = fixture(() => reservation(vm));
    await client.runInstance(config, generation, undefined, 'm7i.large');
    expect(requests[0].has('InstanceType')).toBe(false);
  });

  it('rejects a VM whose instance type differs from the allocation', async () => {
    const { client } = fixture(() => reservation(vm));
    await expect(
      client.runInstance(config, generation, undefined, 'c7i.xlarge')
    ).rejects.toMatchObject({ code: 'Ec2ConfigurationMismatch' });
  });

  it('rejects a VM that can reach the metadata service', async () => {
    const exposed = vm.replace(
      '<httpEndpoint>disabled</httpEndpoint>',
      '<httpEndpoint>enabled</httpEndpoint>'
    );
    await expect(
      fixture(() => reservation(exposed)).client.runInstance(config, generation)
    ).rejects.toMatchObject({ code: 'Ec2ConfigurationMismatch' });
  });

  it('rejects a returned instance with a public address or modified ownership', async () => {
    const publicVm = vm.replace('<subnetId>', '<ipAddress>192.0.2.1</ipAddress><subnetId>');
    await expect(
      fixture(() => reservation(publicVm)).client.runInstance(config, generation)
    ).rejects.toMatchObject({ code: 'Ec2ConfigurationMismatch' });
    const { client } = fixture(
      () => `<reservationSet><item>${reservation(vm)}</item></reservationSet>`
    );
    const found = await client.describeInstance(instanceId);
    if (found === null) throw new Error('Expected the test instance');
    expect(() => assertAwsEc2Instance(found, config, captureId)).toThrow('Ec2OwnershipMismatch');
  });

  it('fails closed for malformed role ARNs and other-account instances', async () => {
    const { client } = fixture(
      () => `<reservationSet><item>${reservation(vm)}</item></reservationSet>`
    );
    const found = await client.describeInstance(instanceId);
    if (found === null) throw new Error('Expected the test instance');
    for (const roleArn of malformedRoleArns) {
      await expectAwsRequestError(
        async () => assertAwsEc2Ownership(found, configWithRoleArn(roleArn), generation),
        422,
        'Ec2OwnershipMismatch'
      );
    }
    const mismatchedReservation = reservation(vm).replace(
      '<ownerId>123456789012</ownerId>',
      '<ownerId>999999999999</ownerId>'
    );
    const otherAccount = fixture(
      () => `<reservationSet><item>${mismatchedReservation}</item></reservationSet>`
    );
    const mismatched = await otherAccount.client.describeInstance(instanceId);
    if (mismatched === null) throw new Error('Expected the mismatched instance');
    expect(mismatched.accountId).toBe('999999999999');
    await expectAwsRequestError(
      async () => assertAwsEc2Ownership(mismatched, config, generation),
      422,
      'Ec2OwnershipMismatch'
    );
  });

  it('fails closed when findImage sees a malformed role ARN or another account image', async () => {
    const response = () => `<imagesSet><item>${observedImage}</item></imagesSet>`;
    const { client } = fixture(response);
    for (const roleArn of malformedRoleArns) {
      await expectAwsRequestError(
        () => client.findImage(configWithRoleArn(roleArn), { captureId }),
        0,
        'InvalidEc2Response'
      );
    }
    const otherAccountImage = observedImage.replace(
      '<imageOwnerId>123456789012</imageOwnerId>',
      '<imageOwnerId>999999999999</imageOwnerId>'
    );
    const { client: otherAccountClient } = fixture(
      () => `<imagesSet><item>${otherAccountImage}</item></imagesSet>`
    );
    await expectAwsRequestError(
      () => otherAccountClient.findImage(config, { captureId }),
      0,
      'InvalidEc2Response'
    );
  });

  it('keeps the ownership proof AWS returns after terminating an instance', async () => {
    const terminated = vm
      .replace('<name>running</name>', '<name>terminated</name>')
      .replace(/<subnetId>.*?<\/subnetId>/, '')
      .replace(/<networkInterfaceSet>.*?<\/networkInterfaceSet>/, '<networkInterfaceSet/>');
    const { client } = fixture(
      () => `<reservationSet><item>${reservation(terminated)}</item></reservationSet>`
    );
    const observed = await client.describeInstance(instanceId);
    expect(observed).toMatchObject({ state: 'terminated', subnetId: undefined });
    if (observed === null) throw new Error('Expected the test instance');
    expect(() => assertAwsEc2Instance(observed, config, generation)).not.toThrow();
  });

  it.each([
    [vm + vm, ''],
    [vm, '<nextToken>more</nextToken>'],
  ])('rejects an ambiguous instance lookup', async (rows, page) => {
    const { client } = fixture(
      () => `<reservationSet><item>${reservation(rows)}</item></reservationSet>${page}`
    );
    await expect(client.findGeneration(config, generation)).rejects.toMatchObject({
      code: 'InvalidEc2Response',
    });
  });

  it('accepts stop submission as stopping and finds a captured image by its durable capture tag', async () => {
    const { client, requests } = fixture(action => {
      if (action === 'StopInstances') {
        return `<instancesSet><item><instanceId>${instanceId}</instanceId><currentState><name>stopping</name></currentState></item></instancesSet>`;
      }
      return action === 'CreateImage'
        ? `<imageId>${imageId}</imageId>`
        : `<imagesSet><item>${observedImage}</item></imagesSet>`;
    });
    expect(await client.stop(instanceId)).toBe('stopping');
    expect(await client.createImage(config, instanceId, generation, captureId)).toBe(imageId);
    expect(Object.fromEntries(requests[1])).toMatchObject({
      InstanceId: instanceId,
      'TagSpecification.1.ResourceType': 'image',
      'TagSpecification.2.ResourceType': 'snapshot',
    });
    expect(await client.findImage(config, { captureId })).toMatchObject({
      id: imageId,
      state: 'available',
      snapshots: [{ id: snapshotId, encrypted: true }],
    });
    expect(Object.fromEntries(requests[2])).toMatchObject({
      'Owner.1': 'self',
      'Filter.1.Value.1': config.installation,
      'Filter.2.Value.1': captureId,
    });
  });

  it('treats a missing image as deregistered after a lost successful response', async () => {
    const client = createAwsEc2Client({
      region: config.region,
      credentials: { accessKeyId: 'ASIATEST000000000000', secretAccessKey: 'synthetic-secret' },
      fetch: async () =>
        new Response(
          '<Response><Errors><Error><Code>InvalidAMIID.NotFound</Code><Message>private text</Message></Error></Errors></Response>',
          { status: 400 }
        ),
    });
    await expect(client.deregisterImage(imageId)).resolves.toBeUndefined();
  });
});
