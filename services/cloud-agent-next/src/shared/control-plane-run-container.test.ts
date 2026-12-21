import { RUNTIME_HARNESSES as CANONICAL_RUNTIME_HARNESSES } from '@kilocode/session-ingest-contracts';
import { CloudAgentRunContainerSchema } from '@kilocode/worker-utils/cloud-agent-queue-report';
import { describe, expect, it } from 'vitest';
import * as z from 'zod';
import {
  CONTROL_PLANE_RUN_CONTAINER_PROVIDERS,
  controlPlaneRunContainerSchema,
} from './control-plane-protocol.js';
import { RUNTIME_HARNESSES } from './control-plane-runtime-contract.js';

/** The run-container fields the Session DO accepted before sandbox size tiers. */
const previousRunContainerSchema = z
  .object({
    provider: z.enum(CONTROL_PLANE_RUN_CONTAINER_PROVIDERS),
    sandboxId: z.string().min(1).max(128),
    allocationId: z.string().min(1).max(128).optional(),
    instanceId: z.string().min(1).max(128).optional(),
    instanceType: z.string().min(1).max(128).optional(),
    region: z.string().min(1).max(128).optional(),
    imageRef: z.string().min(1).max(1024).optional(),
    snapshotId: z.string().min(1).max(128).optional(),
    runtimeBuildId: z.string().min(1).max(128).optional(),
    startSource: z.enum(['image', 'snapshot']).optional(),
    runtimeHarness: z.enum(RUNTIME_HARNESSES).optional(),
  })
  .strict();

const validContainer = {
  provider: 'vercel',
  sandboxId: 'sb_123',
  allocationId: 'alloc_1',
  imageRef: 'vercel/sandbox:1',
  startSource: 'image',
};

const invalidContainers = [
  ['missing sandboxId', { ...validContainer, sandboxId: undefined }],
  ['empty sandboxId', { ...validContainer, sandboxId: '' }],
  ['oversized sandboxId', { ...validContainer, sandboxId: 'x'.repeat(129) }],
  ['oversized imageRef', { ...validContainer, imageRef: 'x'.repeat(1025) }],
  ['unknown provider', { ...validContainer, provider: 'unsupported-provider' }],
  ['unknown startSource', { ...validContainer, startSource: 'clone' }],
  ['extra property', { ...validContainer, unknownFact: true }],
] as const;

describe('controlPlaneRunContainerSchema', () => {
  it('mirrors the worker-utils provider set', () => {
    expect(CONTROL_PLANE_RUN_CONTAINER_PROVIDERS).toEqual(
      CloudAgentRunContainerSchema.shape.provider.options
    );
  });

  it('mirrors the canonical runtime harness set', () => {
    expect(RUNTIME_HARNESSES).toEqual(CANONICAL_RUNTIME_HARNESSES);
    for (const runtimeHarness of RUNTIME_HARNESSES) {
      expect(
        CloudAgentRunContainerSchema.safeParse({ ...validContainer, runtimeHarness }).success
      ).toBe(true);
    }
    expect(
      CloudAgentRunContainerSchema.safeParse({ ...validContainer, runtimeHarness: 'unknown' })
        .success
    ).toBe(false);
  });

  it('accepts a container that worker-utils accepts', () => {
    expect(CloudAgentRunContainerSchema.safeParse(validContainer).success).toBe(true);
    expect(controlPlaneRunContainerSchema.safeParse(validContainer).success).toBe(true);
  });

  it('keeps the previous wire contract for an AWS size container', () => {
    const container = {
      provider: 'aws',
      sandboxId: 'sb_123',
      allocationId: 'alloc_1',
      instanceType: 'c7i.large',
      region: 'us-east-1',
    };
    expect(controlPlaneRunContainerSchema.parse(container)).toEqual(container);
    expect(CloudAgentRunContainerSchema.parse(container)).toEqual(container);
    expect(previousRunContainerSchema.safeParse(container).success).toBe(true);
  });

  for (const [name, container] of invalidContainers) {
    it(`rejects ${name} like worker-utils`, () => {
      expect(CloudAgentRunContainerSchema.safeParse(container).success).toBe(false);
      expect(controlPlaneRunContainerSchema.safeParse(container).success).toBe(false);
    });
  }
});
