import { z } from 'zod';
import { AwsRequestError, createAwsClient, readAwsResponse } from './aws-client';
import { createAwsQueryXmlReader } from './aws-query-xml';
import { awsRoleArnAccountId } from './aws-byoc';
import {
  AWS_EC2_INSTANCE_TYPE,
  AWS_EC2_INSTANCE_TYPES,
  AWS_EC2_ROOT_VOLUME_GIB,
  AWS_EC2_TAGS,
  awsEc2AccountIdSchema,
  awsEc2EgressAllocationIdSchema,
  awsEc2ImageIdSchema,
  awsEc2InstanceIdSchema,
  awsEc2InstanceProfileArnSchema,
  awsEc2NetworkInterfaceIdSchema,
  awsEc2SecurityGroupIdSchema,
  awsEc2SnapshotIdSchema,
  awsEc2SubnetIdSchema,
  awsEc2VolumeIdSchema,
  type AwsEc2ByocConfiguration,
  type AwsEc2InstanceType,
} from './aws-ec2';

const version = '2016-11-15';
const namespace = `http://ec2.amazonaws.com/doc/${version}/`;
const instanceState = z.enum([
  'pending',
  'running',
  'stopping',
  'stopped',
  'shutting-down',
  'terminated',
]);
const imageState = z.enum([
  'pending',
  'available',
  'invalid',
  'deregistered',
  'transient',
  'failed',
  'error',
  'disabled',
]);
const volumeState = z.enum(['creating', 'available', 'in-use', 'deleting', 'deleted', 'error']);

// A malformed mutation response can follow a successful AWS operation. Its caller must reconcile.
function invalid(): never {
  throw new AwsRequestError(0, 'InvalidEc2Response');
}
const { parse, child, required, scalar, optionalScalar, items } = createAwsQueryXmlReader(
  namespace,
  invalid
);
type XmlNode = ReturnType<typeof parse>;

function read<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  return result.success ? result.data : invalid();
}

function bool(node: XmlNode, field: string) {
  return read(z.enum(['true', 'false']), scalar(node, field)) === 'true';
}

function tags(node: XmlNode) {
  const result = new Map<string, string>();
  for (const item of items(node, 'tagSet', 'item')) {
    const key = scalar(item, 'key');
    if (result.has(key)) invalid();
    result.set(key, scalar(item, 'value'));
  }
  return result;
}

function instance(node: XmlNode, accountId: string) {
  const profile = child(node, 'iamInstanceProfile');
  const metadata = child(node, 'metadataOptions');
  const subnet = optionalScalar(node, 'subnetId');
  return {
    accountId,
    id: read(awsEc2InstanceIdSchema, scalar(node, 'instanceId')),
    imageId: read(awsEc2ImageIdSchema, scalar(node, 'imageId')),
    state: read(instanceState, scalar(required(node, 'instanceState'), 'name')),
    type: scalar(node, 'instanceType'),
    subnetId: subnet === undefined ? undefined : read(awsEc2SubnetIdSchema, subnet),
    securityGroups: items(node, 'groupSet', 'item').map(group =>
      read(awsEc2SecurityGroupIdSchema, scalar(group, 'groupId'))
    ),
    rootDevice: optionalScalar(node, 'rootDeviceName'),
    privateIp: read(z.ipv4().optional(), optionalScalar(node, 'privateIpAddress')),
    networkInterfaces: items(node, 'networkInterfaceSet', 'item').map(network => ({
      id: read(awsEc2NetworkInterfaceIdSchema, scalar(network, 'networkInterfaceId')),
      publicIp: child(network, 'association') !== undefined,
      hasIpv6: items(network, 'ipv6AddressesSet', 'item').length > 0,
    })),
    publicIp: child(node, 'ipAddress') !== undefined,
    profileArn: profile && read(awsEc2InstanceProfileArnSchema, scalar(profile, 'arn')),
    metadata: metadata && {
      endpoint: scalar(metadata, 'httpEndpoint'),
      tokens: scalar(metadata, 'httpTokens'),
      hopLimit: scalar(metadata, 'httpPutResponseHopLimit'),
      instanceTags: scalar(metadata, 'instanceMetadataTags'),
    },
    volumes: items(node, 'blockDeviceMapping', 'item').map(mapping => {
      const ebs = required(mapping, 'ebs');
      return {
        device: scalar(mapping, 'deviceName'),
        id: read(awsEc2VolumeIdSchema, scalar(ebs, 'volumeId')),
        deleteOnTermination: bool(ebs, 'deleteOnTermination'),
      };
    }),
    tags: tags(node),
  };
}

export type AwsEc2Instance = ReturnType<typeof instance>;

function volume(node: XmlNode) {
  return {
    id: read(awsEc2VolumeIdSchema, scalar(node, 'volumeId')),
    encrypted: bool(node, 'encrypted'),
    state: read(volumeState, scalar(node, 'status')),
    attachments: items(node, 'attachmentSet', 'item').map(attachment => ({
      instanceId: read(awsEc2InstanceIdSchema, scalar(attachment, 'instanceId')),
      device: scalar(attachment, 'device'),
      state: scalar(attachment, 'status'),
      deleteOnTermination: bool(attachment, 'deleteOnTermination'),
    })),
    tags: tags(node),
  };
}

export function assertAwsEc2Ownership(
  vm: AwsEc2Instance,
  config: AwsEc2ByocConfiguration,
  generation: string
) {
  const accountId = awsRoleArnAccountId(config.roleArn);
  if (
    vm.accountId !== accountId ||
    vm.tags.get(AWS_EC2_TAGS.installation) !== config.installation ||
    vm.tags.get(AWS_EC2_TAGS.generation) !== generation
  )
    throw new AwsRequestError(422, 'Ec2OwnershipMismatch');
}

/**
 * Check the actual VM before conveying any runtime grant. A sandbox has no instance role and no
 * metadata service, so its only network identity is its private address on the sandbox subnet.
 */
export function assertAwsEc2Instance(
  vm: AwsEc2Instance,
  config: AwsEc2ByocConfiguration,
  generation: string,
  imageId: string = config.imageId,
  instanceType: AwsEc2InstanceType = AWS_EC2_INSTANCE_TYPE
) {
  assertAwsEc2Ownership(vm, config, generation);
  if (vm.state === 'terminated' || vm.state === 'shutting-down') return;
  if (
    vm.imageId !== imageId ||
    vm.type !== instanceType ||
    vm.subnetId !== config.subnetId ||
    vm.securityGroups.length !== 1 ||
    vm.securityGroups[0] !== config.securityGroupId ||
    vm.publicIp ||
    vm.networkInterfaces.length !== 1 ||
    vm.networkInterfaces[0].publicIp ||
    vm.networkInterfaces[0].hasIpv6 ||
    vm.profileArn !== undefined ||
    vm.metadata?.endpoint !== 'disabled' ||
    vm.metadata.instanceTags !== 'disabled'
  )
    throw new AwsRequestError(422, 'Ec2ConfigurationMismatch');
}

function image(node: XmlNode) {
  return {
    id: read(awsEc2ImageIdSchema, scalar(node, 'imageId')),
    accountId: read(awsEc2AccountIdSchema, scalar(node, 'imageOwnerId')),
    state: read(imageState, scalar(node, 'imageState')),
    rootDevice: optionalScalar(node, 'rootDeviceName'),
    snapshots: items(node, 'blockDeviceMapping', 'item').flatMap(mapping => {
      const ebs = child(mapping, 'ebs');
      const id = ebs && optionalScalar(ebs, 'snapshotId');
      return ebs && id
        ? [
            {
              id: read(awsEc2SnapshotIdSchema, id),
              encrypted: optionalScalar(ebs, 'encrypted') === 'true',
            },
          ]
        : [];
    }),
    tags: tags(node),
  };
}

export type AwsEc2Image = ReturnType<typeof image>;

function tagSpecification(
  resource: 'instance' | 'volume' | 'image' | 'snapshot',
  index: number,
  values: Readonly<Record<string, string>>
): Record<string, string> {
  const prefix = `TagSpecification.${index}`;
  return Object.fromEntries([
    [`${prefix}.ResourceType`, resource] as const,
    ...Object.entries(values).flatMap(([key, value], offset) => [
      [`${prefix}.Tag.${offset + 1}.Key`, key] as const,
      [`${prefix}.Tag.${offset + 1}.Value`, value] as const,
    ]),
  ]);
}

function filter(name: string, value: string, index = 1) {
  return { [`Filter.${index}.Name`]: name, [`Filter.${index}.Value.1`]: value };
}

function assertLaunchTemplate(root: XmlNode, config: AwsEc2ByocConfiguration) {
  function mismatch(): never {
    throw new AwsRequestError(422, 'Ec2LaunchTemplateMismatch');
  }
  const [row, extra] = items(root, 'launchTemplateVersionSet', 'item');
  if (!row || extra || child(root, 'nextToken')) mismatch();
  const data = required(row, 'launchTemplateData');
  const metadata = required(data, 'metadataOptions');
  const [network, extraNetwork] = items(data, 'networkInterfaceSet', 'item');
  const group = network && child(network, 'groupSet');
  if (
    scalar(row, 'launchTemplateId') !== config.launchTemplateId ||
    scalar(row, 'versionNumber') !== String(config.launchTemplateVersion) ||
    scalar(data, 'imageId') !== config.imageId ||
    !(AWS_EC2_INSTANCE_TYPES as readonly string[]).includes(scalar(data, 'instanceType')) ||
    scalar(data, 'instanceInitiatedShutdownBehavior') !== 'stop' ||
    scalar(metadata, 'httpEndpoint') !== 'disabled' ||
    scalar(metadata, 'httpProtocolIpv6') !== 'disabled' ||
    scalar(metadata, 'instanceMetadataTags') !== 'disabled' ||
    !network ||
    extraNetwork ||
    scalar(network, 'deviceIndex') !== '0' ||
    scalar(network, 'subnetId') !== config.subnetId ||
    bool(network, 'associatePublicIpAddress') ||
    !bool(network, 'deleteOnTermination') ||
    group?.children.length !== 1 ||
    scalar(group, 'groupId') !== config.securityGroupId ||
    [
      'iamInstanceProfile',
      'userData',
      'keyName',
      'kernelId',
      'ramDiskId',
      'secondaryInterfaceSet',
      'instanceMarketOptions',
    ].some(field => child(data, field)) ||
    [
      'networkInterfaceId',
      'ipv6AddressesSet',
      'ipv6AddressCount',
      'ipv6PrefixSet',
      'ipv6PrefixCount',
    ].some(field => child(network, field))
  )
    mismatch();
  // One encrypted root disk. It keeps the whole workspace across stop and start.
  const [volume, extraVolume] = items(data, 'blockDeviceMappingSet', 'item');
  if (!volume || extraVolume || scalar(volume, 'deviceName') !== '/dev/xvda') mismatch();
  const ebs = required(volume, 'ebs');
  if (
    !bool(ebs, 'encrypted') ||
    !bool(ebs, 'deleteOnTermination') ||
    scalar(ebs, 'volumeType') !== 'gp3' ||
    scalar(ebs, 'volumeSize') !== String(AWS_EC2_ROOT_VOLUME_GIB) ||
    child(ebs, 'snapshotId')
  )
    mismatch();
}

export function createAwsEc2Client(
  input: Omit<Parameters<typeof createAwsClient>[0], 'service' | 'readErrorCode'>
) {
  const client = createAwsClient({
    ...input,
    service: 'ec2',
    async readErrorCode(response) {
      const root = parse(await readAwsResponse(response, 32_768), 'Response');
      return scalar(required(required(root, 'Errors'), 'Error'), 'Code');
    },
  });
  async function query(action: string, parameters: Record<string, string>, signal?: AbortSignal) {
    const response = await client.request(`https://ec2.${input.region}.amazonaws.com/`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ Action: action, Version: version, ...parameters }).toString(),
      signal,
    });
    return parse(await readAwsResponse(response, 1024 * 1024), `${action}Response`);
  }

  function instances(reservation: XmlNode) {
    const accountId = read(awsEc2AccountIdSchema, scalar(reservation, 'ownerId'));
    return items(reservation, 'instancesSet', 'item').map(row => instance(row, accountId));
  }

  async function findInstance(
    parameters: Record<string, string>,
    signal?: AbortSignal
  ): Promise<AwsEc2Instance | null> {
    const root = await query('DescribeInstances', parameters, signal);
    const matches = items(root, 'reservationSet', 'item').flatMap(instances);
    if (child(root, 'nextToken') || matches.length > 1) invalid();
    return matches[0] ?? null;
  }

  async function changeState(
    action: 'StartInstances' | 'StopInstances' | 'TerminateInstances',
    id: string
  ) {
    const root = await query(action, { 'InstanceId.1': awsEc2InstanceIdSchema.parse(id) });
    const rows = items(root, 'instancesSet', 'item');
    if (rows.length !== 1 || scalar(rows[0], 'instanceId') !== id) invalid();
    return read(instanceState, scalar(required(rows[0], 'currentState'), 'name'));
  }

  async function volumes(parameters: Record<string, string>, signal?: AbortSignal) {
    const root = await query('DescribeVolumes', parameters, signal);
    if (child(root, 'nextToken')) invalid();
    return items(root, 'volumeSet', 'item');
  }

  return {
    async validateLaunchTemplate(config: AwsEc2ByocConfiguration, signal?: AbortSignal) {
      const root = await query(
        'DescribeLaunchTemplateVersions',
        {
          LaunchTemplateId: config.launchTemplateId,
          'LaunchTemplateVersion.1': String(config.launchTemplateVersion),
        },
        signal
      );
      assertLaunchTemplate(root, config);
    },
    /** Launches from the template image, or from an environment image of this installation. */
    async runInstance(
      config: AwsEc2ByocConfiguration,
      generation: string,
      imageId?: string,
      instanceType: AwsEc2InstanceType = AWS_EC2_INSTANCE_TYPE
    ) {
      const ownership = {
        [AWS_EC2_TAGS.installation]: config.installation,
        [AWS_EC2_TAGS.generation]: z.uuid().parse(generation),
      };
      const root = await query('RunInstances', {
        MinCount: '1',
        MaxCount: '1',
        ClientToken: generation,
        ...(instanceType === AWS_EC2_INSTANCE_TYPE ? {} : { InstanceType: instanceType }),
        'LaunchTemplate.LaunchTemplateId': config.launchTemplateId,
        'LaunchTemplate.Version': String(config.launchTemplateVersion),
        ...tagSpecification('instance', 1, ownership),
        ...tagSpecification('volume', 2, ownership),
        ...(imageId === undefined ? {} : { ImageId: awsEc2ImageIdSchema.parse(imageId) }),
      });
      const vms = instances(root);
      if (vms.length !== 1) invalid();
      assertAwsEc2Instance(vms[0], config, generation, imageId, instanceType);
      return vms[0];
    },
    async describeInstance(id: string, signal?: AbortSignal) {
      const vm = await findInstance(
        filter('instance-id', awsEc2InstanceIdSchema.parse(id)),
        signal
      );
      if (vm && vm.id !== id) invalid();
      return vm;
    },
    findGeneration(config: AwsEc2ByocConfiguration, generation: string, signal?: AbortSignal) {
      return findInstance(
        {
          ...filter(`tag:${AWS_EC2_TAGS.installation}`, config.installation),
          ...filter(`tag:${AWS_EC2_TAGS.generation}`, z.uuid().parse(generation), 2),
        },
        signal
      );
    },
    start: (id: string) => changeState('StartInstances', id),
    stop: (id: string) => changeState('StopInstances', id),
    terminate: (id: string) => changeState('TerminateInstances', id),
    async describeVolume(
      id: string,
      signal?: AbortSignal
    ): Promise<ReturnType<typeof volume> | null> {
      const rows = await volumes(filter('volume-id', awsEc2VolumeIdSchema.parse(id)), signal);
      if (rows.length > 1) invalid();
      const found = rows[0] && volume(rows[0]);
      if (found && found.id !== id) invalid();
      return found ?? null;
    },
    async generationVolumes(
      config: AwsEc2ByocConfiguration,
      generation: string,
      signal?: AbortSignal
    ) {
      const rows = await volumes(
        {
          ...filter(`tag:${AWS_EC2_TAGS.installation}`, config.installation),
          ...filter(`tag:${AWS_EC2_TAGS.generation}`, z.uuid().parse(generation), 2),
        },
        signal
      );
      return rows.map(volume);
    },
    async deleteVolume(id: string) {
      try {
        const root = await query('DeleteVolume', { VolumeId: awsEc2VolumeIdSchema.parse(id) });
        if (!bool(root, 'return')) invalid();
      } catch (error) {
        if (!(error instanceof AwsRequestError && error.code === 'InvalidVolume.NotFound'))
          throw error;
      }
    },
    /** Captures a stopped sandbox. AWS gives CreateImage no idempotency token; find it by tag. */
    async createImage(
      config: AwsEc2ByocConfiguration,
      instanceId: string,
      generation: string,
      captureId: string
    ) {
      const ownership = {
        [AWS_EC2_TAGS.installation]: config.installation,
        [AWS_EC2_TAGS.generation]: z.uuid().parse(generation),
        [AWS_EC2_TAGS.capture]: z.uuid().parse(captureId),
      };
      const root = await query('CreateImage', {
        InstanceId: awsEc2InstanceIdSchema.parse(instanceId),
        Name: `kilo-${config.installation}-${captureId}`,
        ...tagSpecification('image', 1, ownership),
        ...tagSpecification('snapshot', 2, ownership),
      });
      return read(awsEc2ImageIdSchema, scalar(root, 'imageId'));
    },
    async findImage(
      config: AwsEc2ByocConfiguration,
      lookup: { id: string } | { captureId: string }
    ) {
      const root = await query('DescribeImages', {
        'Owner.1': 'self',
        ...filter(`tag:${AWS_EC2_TAGS.installation}`, config.installation),
        ...('id' in lookup
          ? filter('image-id', awsEc2ImageIdSchema.parse(lookup.id), 2)
          : filter(`tag:${AWS_EC2_TAGS.capture}`, z.uuid().parse(lookup.captureId), 2)),
      });
      const rows = items(root, 'imagesSet', 'item');
      if (child(root, 'nextToken') || rows.length > 1) invalid();
      if (rows.length === 0) return null;
      const found = image(rows[0]);
      const accountId = awsRoleArnAccountId(config.roleArn);
      if (
        found.accountId !== accountId ||
        found.tags.get(AWS_EC2_TAGS.installation) !== config.installation ||
        ('id' in lookup
          ? found.id !== lookup.id
          : found.tags.get(AWS_EC2_TAGS.capture) !== lookup.captureId)
      )
        invalid();
      return found;
    },
    async deregisterImage(id: string) {
      try {
        const root = await query('DeregisterImage', {
          ImageId: awsEc2ImageIdSchema.parse(id),
          DeleteAssociatedSnapshots: 'true',
        });
        if (!bool(root, 'return')) invalid();
      } catch (error) {
        if (!(error instanceof AwsRequestError && error.code === 'InvalidAMIID.NotFound'))
          throw error;
      }
    },
    /** Full Elastic IP association details for egress-IP pinning and data-path verification. */
    async describeAddressDetails(
      allocationId: string,
      signal?: AbortSignal
    ): Promise<AwsEc2Address | undefined> {
      const parsedId = awsEc2EgressAllocationIdSchema.parse(allocationId);
      const root = await query('DescribeAddresses', { 'AllocationId.1': parsedId }, signal);
      const [row, extra] = items(root, 'addressesSet', 'item');
      if (extra) invalid();
      if (!row) return undefined;
      const returnedId = optionalScalar(row, 'allocationId');
      if (returnedId !== undefined && returnedId !== parsedId) invalid();
      const associationId = optionalScalar(row, 'associationId');
      const instanceId = optionalScalar(row, 'instanceId');
      const networkInterfaceId = optionalScalar(row, 'networkInterfaceId');
      const privateIpAddress = optionalScalar(row, 'privateIpAddress');
      return {
        allocationId: parsedId,
        publicIp: read(z.ipv4(), scalar(row, 'publicIp')),
        ...(associationId ? { associationId } : {}),
        ...(instanceId ? { instanceId: read(awsEc2InstanceIdSchema, instanceId) } : {}),
        ...(networkInterfaceId
          ? { networkInterfaceId: read(awsEc2NetworkInterfaceIdSchema, networkInterfaceId) }
          : {}),
        ...(privateIpAddress ? { privateIpAddress: read(z.ipv4(), privateIpAddress) } : {}),
      };
    },
    /** The stack's static egress address, for display. */
    async describeAddress(allocationId: string, signal?: AbortSignal): Promise<string | undefined> {
      return (await this.describeAddressDetails(allocationId, signal))?.publicIp;
    },
  };
}

export type AwsEc2Client = ReturnType<typeof createAwsEc2Client>;

export type AwsEc2Address = {
  allocationId: string;
  publicIp: string;
  associationId?: string;
  instanceId?: string;
  networkInterfaceId?: string;
  privateIpAddress?: string;
};
