import { z } from 'zod';
import { AwsRequestError } from '@kilocode/worker-utils/aws-client';
import {
  AWS_EC2_TAGS,
  awsEc2ByocConfigurationSchema,
  awsEc2ImageIdSchema,
  awsEc2InstanceIdSchema,
} from '@kilocode/worker-utils/aws-ec2';
import type { AwsEc2Client, AwsEc2Image } from '@kilocode/worker-utils/aws-ec2-client';
import { awsEc2RequestRejected, awsEc2RetryableRejection } from '../byoc/aws-errors.js';
import { logger } from '../logger.js';
import type { SnapshotCaptureResult } from './snapshots.js';

const CAPTURE_SETTLE_MS = 5 * 60_000;

const sourceSchema = z.object({
  config: awsEc2ByocConfigurationSchema,
  generation: z.uuid(),
  instanceId: awsEc2InstanceIdSchema,
  baseImage: z.string().min(1),
});
export type AwsEc2SnapshotSource = z.infer<typeof sourceSchema>;

export const awsEc2SnapshotOperationSchema = z.object({
  source: sourceSchema,
  requestedAt: z.number().int().nonnegative(),
  imageId: awsEc2ImageIdSchema.optional(),
});
export type AwsEc2SnapshotOperation = z.infer<typeof awsEc2SnapshotOperationSchema>;

export type AwsEc2SnapshotStorage = {
  get(captureId: string): Promise<unknown>;
  /** The owning DO must read and write in a single storage transaction. */
  update(captureId: string, update: (current: unknown) => AwsEc2SnapshotOperation): Promise<void>;
  delete(captureId: string): Promise<void>;
};

type ImageClient = Pick<AwsEc2Client, 'createImage' | 'findImage' | 'deregisterImage'>;

/**
 * An environment snapshot is an image of a stopped sandbox's single disk, so a later sandbox boots
 * from it. AWS gives CreateImage no idempotency token; after an uncertain call, find it by tag.
 */
export function createAwsEc2SnapshotCapture(deps: {
  storage: AwsEc2SnapshotStorage;
  client(config: AwsEc2SnapshotSource['config']): Promise<ImageClient>;
  now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  async function read(captureId: string) {
    return awsEc2SnapshotOperationSchema
      .optional()
      .parse(await deps.storage.get(z.uuid().parse(captureId)));
  }
  async function accepted(captureId: string, imageId: string) {
    await deps.storage.update(captureId, raw => {
      const operation = awsEc2SnapshotOperationSchema.parse(raw);
      if (operation.imageId && operation.imageId !== imageId)
        throw new AwsRequestError(422, 'Ec2ImageIdentityMismatch');
      return { ...operation, imageId };
    });
  }
  async function find(
    captureId: string,
    operation: AwsEc2SnapshotOperation,
    resolved?: ImageClient
  ) {
    const ec2 = resolved ?? (await deps.client(operation.source.config));
    const found = await ec2.findImage(
      operation.source.config,
      operation.imageId ? { id: operation.imageId } : { captureId }
    );
    if (
      found &&
      (found.tags.get(AWS_EC2_TAGS.generation) !== operation.source.generation ||
        found.tags.get(AWS_EC2_TAGS.capture) !== captureId)
    )
      throw new AwsRequestError(422, 'Ec2ImageIdentityMismatch');
    return { ec2, found };
  }
  function result(operation: AwsEc2SnapshotOperation, found: AwsEc2Image): SnapshotCaptureResult {
    if (found.state === 'pending') return { status: 'in_progress' };
    if (
      found.state !== 'available' ||
      found.snapshots.length !== 1 ||
      !found.snapshots[0].encrypted
    )
      return { status: 'failed', reason: 'snapshot_failed' };
    return {
      status: 'stored',
      snapshotId: found.id,
      capturedAt: operation.requestedAt,
      durationMs: now() - operation.requestedAt,
      baseImage: operation.source.baseImage,
    };
  }
  return {
    /** Call while holding the source stopped. `accepted` durably records AWS's capture request. */
    async start(
      captureId: string,
      source: AwsEc2SnapshotSource
    ): Promise<'accepted' | 'uncertain'> {
      z.uuid().parse(captureId);
      const checked = sourceSchema.parse(source);
      const operation = { source: checked, requestedAt: now() };
      // Resolve credentials before claiming the one non-idempotent request.
      const ec2 = await deps.client(checked.config);
      let reserved = false;
      let existing: AwsEc2SnapshotOperation | undefined;
      await deps.storage.update(captureId, raw => {
        const previous = awsEc2SnapshotOperationSchema.optional().parse(raw);
        reserved = previous === undefined;
        if (!previous) return operation;
        if (JSON.stringify(previous.source) !== JSON.stringify(checked))
          throw new AwsRequestError(422, 'Ec2ImageIdentityMismatch');
        existing = previous;
        return previous;
      });
      if (!reserved) {
        if (!existing) throw new AwsRequestError(422, 'Ec2ImageIdentityMismatch');
        if (existing.imageId) return 'accepted';
        const { found } = await find(captureId, existing, ec2);
        if (!found) return 'uncertain';
        await accepted(captureId, found.id);
        return 'accepted';
      }
      try {
        const imageId = await ec2.createImage(
          checked.config,
          checked.instanceId,
          checked.generation,
          captureId
        );
        await accepted(captureId, imageId);
        return 'accepted';
      } catch (error) {
        if (awsEc2RequestRejected(error)) {
          if (!awsEc2RetryableRejection(error)) throw error;
          // AWS definitively rejected CreateImage without creating an image, and a retry may
          // succeed. Clear the reservation so the next capture pass can issue CreateImage again.
          // A permanent rejection keeps the reservation so the next pass reconciles by tag and
          // fails after settlement instead of reissuing CreateImage every tick until the build
          // deadline.
          await deps.storage.delete(captureId).catch(writeError => {
            logger
              .withFields({
                logTag: 'aws_ec2_snapshot_reservation_clear_failed',
                provider: 'aws-ec2',
                captureId,
                errorName: writeError instanceof Error ? writeError.name : 'unknown',
              })
              .warn('AWS EC2 snapshot reservation clear failed');
          });
          throw error;
        }
        if (
          !(error instanceof AwsRequestError) ||
          error.status === 0 ||
          error.status === 408 ||
          error.status >= 500
        )
          return 'uncertain';
        throw error;
      }
    },
    async poll(captureId: string): Promise<SnapshotCaptureResult> {
      const operation = await read(captureId);
      if (!operation) return { status: 'failed', reason: 'abandoned' };
      const { found } = await find(captureId, operation);
      if (found) {
        if (!operation.imageId) await accepted(captureId, found.id);
        return result(operation, found);
      }
      return now() - operation.requestedAt >= CAPTURE_SETTLE_MS
        ? { status: 'failed', reason: 'uncertain' }
        : { status: 'in_progress' };
    },
    /** Deregisters the image with its snapshot. A pending image cannot be deregistered yet. */
    async discard(captureId: string): Promise<'done' | 'pending'> {
      const operation = await read(captureId);
      if (!operation) return 'done';
      const { ec2, found } = await find(captureId, operation);
      if (!found || found.state === 'deregistered') {
        if (!found && now() - operation.requestedAt < CAPTURE_SETTLE_MS) return 'pending';
        await deps.storage.delete(captureId);
        return 'done';
      }
      if (found.state === 'pending' || found.state === 'transient') return 'pending';
      await ec2.deregisterImage(found.id);
      return 'pending';
    },
  };
}
